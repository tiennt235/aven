package telegram

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
)

// dest is where a message goes: a chat, a forum topic in it (0: General
// or not a forum) and, when the chat is not the project's own topic, the
// project's name to put first.
type dest struct {
	chat, thread int64
	project      string // id; "" for machine-wide
	prefix       string // project name, shown first; "" in the project's topic
}

// projectDest finds where messages about a project go: its topic in the
// bound group (made on first need), else General with the project's name
// first, else the private chat. ok false: nowhere (nobody paired).
func (s *Service) projectDest(ctx context.Context, api *API, projectID, projectName string) (dest, bool) {
	c, _ := s.snapshot()
	switch {
	case c.groupID != 0:
		d := dest{chat: c.groupID, project: projectID, prefix: projectName}
		if projectID == "" || !c.groupForum {
			return d, true
		}
		if th, err := s.topic(ctx, api, c.groupID, projectID, projectName, false); err == nil {
			d.thread, d.prefix = th, ""
		} else {
			s.log.Warn("telegram: no topic for project; using General", "project", projectID, "err", err)
		}
		return d, true
	case c.privateChat != 0:
		return dest{chat: c.privateChat, project: projectID, prefix: projectName}, true
	}
	return dest{}, false
}

// topic returns the project's topic in the group, making one when there
// is none (or fresh, when the stored one is gone).
func (s *Service) topic(ctx context.Context, api *API, chat int64, projectID, name string, fresh bool) (int64, error) {
	if !fresh {
		var th int64
		err := s.db.QueryRowContext(ctx, `SELECT thread_id FROM telegram_topics WHERE project_id = ? AND chat_id = ?`, projectID, chat).Scan(&th)
		if err == nil {
			return th, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return 0, err
		}
	}
	if name == "" {
		name = projectID
	}
	t, err := api.CreateForumTopic(ctx, chat, clip(name, 128))
	if err != nil {
		return 0, err
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO telegram_topics(project_id, chat_id, thread_id, name) VALUES(?, ?, ?, ?)
		ON CONFLICT(project_id) DO UPDATE SET chat_id = excluded.chat_id, thread_id = excluded.thread_id, name = excluded.name`,
		projectID, chat, t.MessageThreadID, name)
	s.log.Info("telegram topic created", "project", projectID, "thread", t.MessageThreadID)
	go s.publish()
	return t.MessageThreadID, err
}

// topicProject is the project whose topic thread is, or "".
func (s *Service) topicProject(ctx context.Context, chat, thread int64) string {
	if thread == 0 {
		return ""
	}
	var id string
	_ = s.db.QueryRowContext(ctx, `SELECT project_id FROM telegram_topics WHERE chat_id = ? AND thread_id = ?`, chat, thread).Scan(&id)
	return id
}

// topicGone: Telegram's answer when a message goes to a deleted topic.
func topicGone(err error) bool {
	return isAPIError(err, http.StatusBadRequest, "thread not found") || isAPIError(err, http.StatusBadRequest, "TOPIC_DELETED")
}

// badURLButton: Telegram refused a URL button (an address it will not
// link, such as a bare IP).
func badURLButton(err error) bool {
	return isAPIError(err, http.StatusBadRequest, "BUTTON_URL_INVALID") || isAPIError(err, http.StatusBadRequest, "wrong http url")
}

func withoutURLButtons(kb *Keyboard) *Keyboard {
	if kb == nil {
		return nil
	}
	out := &Keyboard{}
	for _, row := range kb.InlineKeyboard {
		var r []Button
		for _, b := range row {
			if b.URL == "" {
				r = append(r, b)
			}
		}
		if len(r) > 0 {
			out.InlineKeyboard = append(out.InlineKeyboard, r)
		}
	}
	return out
}

// send posts an HTML message to d (with the project's name first when d
// says so). A deleted project topic is made again and the message sent
// once more; a refused URL button is dropped.
func (s *Service) send(ctx context.Context, api *API, d dest, body string, kb *Keyboard) (*Message, error) {
	text := body
	if d.prefix != "" {
		text = "<b>" + esc(d.prefix) + "</b>\n" + body
	}
	m, err := api.SendMessage(ctx, htmlMessage(d.chat, d.thread, text, kb))
	if err != nil && topicGone(err) && d.project != "" && d.thread != 0 {
		var name string
		_ = s.db.QueryRowContext(ctx, `SELECT name FROM telegram_topics WHERE project_id = ?`, d.project).Scan(&name)
		_, _ = s.db.ExecContext(ctx, `DELETE FROM telegram_topics WHERE project_id = ?`, d.project)
		th, terr := s.topic(ctx, api, d.chat, d.project, name, true)
		if terr != nil {
			return nil, terr
		}
		m, err = api.SendMessage(ctx, htmlMessage(d.chat, th, text, kb))
	}
	if err != nil && badURLButton(err) {
		m, err = api.SendMessage(ctx, htmlMessage(d.chat, d.thread, text, withoutURLButtons(kb)))
	}
	if err == nil && kb != nil {
		s.rememberBody(ctx, m, text)
	}
	return m, err
}

// reply answers a message in its own chat and topic.
func (s *Service) reply(ctx context.Context, api *API, to *Message, body string, kb *Keyboard) (*Message, error) {
	out := htmlMessage(to.Chat.ID, topicOf(to), body, kb)
	out.ReplyParameters = &replyParameters{MessageID: to.MessageID, AllowSendingWithoutReply: true}
	m, err := api.SendMessage(ctx, out)
	if err != nil && badURLButton(err) {
		out.ReplyMarkup = withoutURLButtons(kb)
		m, err = api.SendMessage(ctx, out)
	}
	if err != nil {
		s.log.Debug("telegram reply failed", "err", err)
	} else if kb != nil {
		s.rememberBody(ctx, m, body)
	}
	return m, err
}

// topicOf is the forum topic a message was sent in (0: General or none).
func topicOf(m *Message) int64 {
	if m.IsTopicMessage {
		return m.MessageThreadID
	}
	return 0
}

// ---- buttons

// callback stores what a button does and returns its callback_data.
func (s *Service) callback(ctx context.Context, chat int64, kind string, payload any) string {
	b := make([]byte, 9)
	_, _ = rand.Read(b)
	tok := base64.RawURLEncoding.EncodeToString(b)
	p, _ := json.Marshal(payload)
	_, err := s.db.ExecContext(ctx, `INSERT INTO telegram_callbacks(token, kind, payload, chat_id, created) VALUES(?, ?, ?, ?, ?)`,
		tok, kind, string(p), chat, s.now().UnixMilli())
	if err != nil {
		s.log.Warn("telegram: store button", "err", err)
	}
	return "a:" + tok
}

type storedCallback struct {
	kind    string
	payload []byte
	chat    int64
}

func (s *Service) lookupCallback(ctx context.Context, data string) (*storedCallback, error) {
	if len(data) < 3 || data[:2] != "a:" {
		return nil, nil
	}
	c := &storedCallback{}
	var p string
	err := s.db.QueryRowContext(ctx, `SELECT kind, payload, chat_id FROM telegram_callbacks WHERE token = ?`, data[2:]).Scan(&c.kind, &p, &c.chat)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	c.payload = []byte(p)
	return c, err
}

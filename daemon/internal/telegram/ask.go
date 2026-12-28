package telegram

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Ask Aven: plain text from the paired user is a turn of the assistant on
// this daemon, one assistant thread per chat and topic. This file is the
// only place that talks to the assistant.

func (s *Service) assistantThread(ctx context.Context, chat, thread int64) string {
	var id string
	_ = s.db.QueryRowContext(ctx, `SELECT assistant_thread_id FROM telegram_threads WHERE chat_id = ? AND thread_id = ?`, chat, thread).Scan(&id)
	return id
}

func (s *Service) setAssistantThread(ctx context.Context, chat, thread int64, id string) {
	_, _ = s.db.ExecContext(ctx, `INSERT INTO telegram_threads(chat_id, thread_id, assistant_thread_id) VALUES(?, ?, ?)
		ON CONFLICT(chat_id, thread_id) DO UPDATE SET assistant_thread_id = excluded.assistant_thread_id`, chat, thread, id)
}

// askContext: the topic's project, and the agent and worktree of a
// replied-to agent message.
func (s *Service) askContext(ctx context.Context, m *Message) *avenv1.AssistantContext {
	ac := &avenv1.AssistantContext{ProjectId: s.topicProject(ctx, m.Chat.ID, topicOf(m)), Page: "telegram"}
	if r := m.ReplyToMessage; r != nil {
		if am, _ := s.messageAgent(ctx, m.Chat.ID, r.MessageID); am != nil {
			ac.AgentId, ac.WorktreeId = am.agentID, am.worktreeID
		}
	}
	return ac
}

func (s *Service) ask(ctx context.Context, api *API, m *Message) {
	if s.opts.Assistant == nil {
		_, _ = s.reply(ctx, api, m, "The assistant is not available on this daemon.", nil)
		return
	}
	thread := topicOf(m)
	tid := s.assistantThread(ctx, m.Chat.ID, thread)
	first, err := s.reply(ctx, api, m, "…", nil)
	if err != nil {
		return
	}
	st := &stream{s: s, api: api, chat: m.Chat.ID, thread: thread, msgs: []int64{first.MessageID}, sent: []string{"…"}}
	req := &avenv1.AssistantSendRequest{ThreadId: tid, Text: m.Text, Context: s.askContext(ctx, m), References: mentions(m.Text)}
	s.audit(m.From.ID, "asked the assistant", "chars", len(m.Text), "thread", tid)
	err = s.opts.Assistant.Send(ctx, req, st.event)
	var re *rpc.Error
	if errors.As(err, &re) && re.Code == avenv1.ErrorCode_ERROR_CODE_NOT_FOUND && tid != "" {
		// The thread was deleted in Aven: start a new one.
		req = &avenv1.AssistantSendRequest{Text: req.GetText(), Context: req.GetContext(), References: req.GetReferences()}
		err = s.opts.Assistant.Send(ctx, req, st.event)
	}
	if errors.As(err, &re) && re.Code == avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS {
		st.finish(ctx, "", "Still answering your last message here. Wait for it, or /clear to start a new conversation.")
		return
	}
	if err != nil {
		st.finish(ctx, "", "The assistant failed: "+err.Error())
		return
	}
	st.finish(ctx, "", "")
}

// mentionRE matches "@agent <shortid>", "@pr <n>", "@worktree <name>" and
// "@file <path>" at the start of the text or after a space.
var mentionRE = regexp.MustCompile(`(?:^|\s)@(agent|pr|worktree|file)\s+(\S+)`)

// mentions turns the @ mentions of a message into references; the
// assistant resolves them as it does the app's (agent by the end of its
// id, pr by number, worktree by branch or directory, file relative to the
// replied-to agent's worktree or the topic project's main worktree).
func mentions(text string) []*avenv1.AssistantReference {
	var out []*avenv1.AssistantReference
	seen := map[string]bool{}
	for _, m := range mentionRE.FindAllStringSubmatch(text, maxMentions) {
		kind, arg := m[1], strings.TrimRight(m[2], ".,;:!?)")
		if arg == "" || seen[kind+" "+arg] {
			continue
		}
		seen[kind+" "+arg] = true
		r := &avenv1.AssistantReference{Kind: kind, Id: arg, Label: arg}
		switch kind {
		case "pr":
			r.Id = "#" + strings.TrimPrefix(arg, "#")
			r.Label = r.Id
		case "file":
			r.Id, r.Path = "", arg
		}
		out = append(out, r)
	}
	return out
}

// maxMentions is the most items one Telegram message attaches.
const maxMentions = 10

// refNotes is the line the bridge adds when attached items were trimmed or
// could not be read.
func refNotes(refs []*avenv1.AssistantReference) string {
	var notes []string
	for _, r := range refs {
		if r.GetNote() != "" {
			notes = append(notes, "@"+r.GetKind()+" "+r.GetLabel()+": "+r.GetNote())
		}
	}
	return strings.Join(notes, "; ")
}

// stream edits the answer in place as text arrives: at most once per
// EditEvery, continuing in new messages past the length limit.
type stream struct {
	s      *Service
	api    *API
	chat   int64
	thread int64

	mu       sync.Mutex
	text     string
	note     string   // the bridge's own line at the end, in italics
	refNote  string   // what became of attached items that were trimmed or failed
	msgs     []int64  // the answer's messages
	sent     []string // what each shows
	lastEdit time.Time
	ended    bool
}

func (st *stream) event(e *avenv1.AssistantEvent) error {
	ctx := context.Background()
	switch k := e.GetKind().(type) {
	case *avenv1.AssistantEvent_Started:
		if id := k.Started.GetThread().GetId(); id != "" {
			st.s.setAssistantThread(ctx, st.chat, st.thread, id)
		}
		st.mu.Lock()
		st.refNote = refNotes(k.Started.GetUserMessage().GetReferences())
		st.mu.Unlock()
	case *avenv1.AssistantEvent_TextDelta:
		st.mu.Lock()
		st.text += k.TextDelta
		due := st.s.now().Sub(st.lastEdit) >= st.s.opts.EditEvery
		st.mu.Unlock()
		if due {
			st.flush(ctx, false)
		}
	case *avenv1.AssistantEvent_Action:
		st.flush(ctx, true)
		st.s.sendActionCard(ctx, st.api, st.chat, st.thread, k.Action)
	case *avenv1.AssistantEvent_Done:
		st.finish(ctx, k.Done.GetText(), "")
	case *avenv1.AssistantEvent_Stopped:
		st.finish(ctx, k.Stopped.GetText(), "Stopped.")
	case *avenv1.AssistantEvent_Error:
		st.finish(ctx, "", "The assistant failed: "+k.Error)
	}
	return nil
}

// finish shows the final text (final, when set, replaces what streamed)
// and a note in italics.
func (st *stream) finish(ctx context.Context, final, note string) {
	st.mu.Lock()
	if st.ended {
		st.mu.Unlock()
		return
	}
	st.ended = true
	if final != "" {
		st.text = final
	}
	st.note = note
	if st.refNote != "" {
		st.note = strings.TrimSpace("Attached: " + st.refNote + ". " + note)
	}
	st.mu.Unlock()
	st.flush(ctx, true)
}

// flush shows the text so far: edits the messages that changed and sends
// new ones past the limit. Not forced: only when EditEvery passed.
func (st *stream) flush(ctx context.Context, force bool) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if !force && st.s.now().Sub(st.lastEdit) < st.s.opts.EditEvery {
		return
	}
	var chunks []string
	if strings.TrimSpace(st.text) != "" {
		chunks = markdownChunks(st.text, chunkLimit)
	}
	switch {
	case !st.ended && len(chunks) == 0:
		return
	case !st.ended:
		chunks[len(chunks)-1] += " …"
	case st.note != "":
		n := "<i>" + esc(st.note) + "</i>"
		if len(chunks) > 0 && len([]rune(chunks[len(chunks)-1]))+len([]rune(n)) < chunkLimit {
			chunks[len(chunks)-1] += "\n\n" + n
		} else {
			chunks = append(chunks, n)
		}
	case len(chunks) == 0:
		chunks = []string{"<i>No answer.</i>"}
	}
	for i, c := range chunks {
		if i < len(st.msgs) {
			if st.sent[i] == c {
				continue
			}
			if err := st.api.EditMessageText(ctx, &outMessage{ChatID: st.chat, MessageID: st.msgs[i], Text: c, ParseMode: "HTML"}); err != nil {
				st.s.log.Debug("telegram: edit answer", "err", err)
				continue
			}
			st.sent[i] = c
			continue
		}
		m, err := st.api.SendMessage(ctx, htmlMessage(st.chat, st.thread, c, nil))
		if err != nil {
			st.s.log.Debug("telegram: send answer", "err", err)
			break
		}
		st.msgs = append(st.msgs, m.MessageID)
		st.sent = append(st.sent, c)
	}
	st.lastEdit = st.s.now()
}

// themeTools need a window: Telegram shows them without buttons.
var themeTools = map[string]bool{"apply_theme": true, "create_theme": true}

// sendActionCard shows a proposed action with every parameter, and Run /
// Dismiss unless notifications only.
func (s *Service) sendActionCard(ctx context.Context, api *API, chat, thread int64, a *avenv1.AssistantAction) {
	if a.GetTool() == "web_fetch" {
		s.sendFetchCard(ctx, api, chat, thread, a)
		return
	}
	c, _ := s.snapshot()
	machine := a.GetMachineName()
	if machine == "" {
		machine = s.opts.Hostname
	}
	var b strings.Builder
	b.WriteString("<b>Proposed:</b> " + esc(a.GetTitle()))
	b.WriteString("\non " + esc(machine) + " · <code>" + esc(a.GetTool()) + "</code>")
	var params map[string]any
	_ = json.Unmarshal([]byte(a.GetParamsJson()), &params)
	keys := make([]string, 0, len(params))
	for k := range params {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		v := params[k]
		str, ok := v.(string)
		if !ok {
			raw, _ := json.Marshal(v)
			str = string(raw)
		}
		if strings.Contains(str, "\n") || len(str) > 80 {
			b.WriteString("\n" + esc(k) + ":\n" + pre(str, 1500))
		} else {
			b.WriteString("\n" + esc(k) + ": <code>" + esc(str) + "</code>")
		}
	}
	var kb *Keyboard
	switch {
	case themeTools[a.GetTool()]:
		b.WriteString("\n<i>Themes belong to a device: open Aven to apply this one.</i>")
	case a.GetTool() == "run_command" && hidesCommand(params):
		b.WriteString("\n<i>The command is too long to show in full here: run it from Aven.</i>")
	case c.notifOnly:
		b.WriteString("\n<i>Notifications only: run it from Aven.</i>")
	default:
		kb = &Keyboard{InlineKeyboard: [][]Button{{
			{Text: "Run", CallbackData: s.callback(ctx, chat, "run", a.GetId())},
			{Text: "Dismiss", CallbackData: s.callback(ctx, chat, "dismiss_action", a.GetId())},
		}}}
	}
	text := clip(b.String(), maxMessage-100)
	m, err := api.SendMessage(ctx, htmlMessage(chat, thread, text, kb))
	if err != nil {
		s.log.Warn("telegram: send action card", "err", err)
		return
	}
	if kb != nil {
		s.rememberBody(ctx, m, text)
	}
}

// hidesCommand: the card would cut the command, so nobody can approve it
// from what they see.
func hidesCommand(params map[string]any) bool {
	c, _ := params["command"].(string)
	d, _ := params["cwd"].(string)
	return utf8.RuneCountInString(esc(c)) > 1500 || utf8.RuneCountInString(esc(d)) > 500
}

// sendFetchCard asks whether the assistant may open a web page: the host
// and path, the full URL, why the model wants it, and Allow, Always allow
// <host>, Dismiss. A blocked fetch (status failed) says why, with no
// buttons.
func (s *Service) sendFetchCard(ctx context.Context, api *API, chat, thread int64, a *avenv1.AssistantAction) {
	c, _ := s.snapshot()
	var p struct {
		URL    string `json:"url"`
		Host   string `json:"host"`
		Reason string `json:"reason"`
	}
	_ = json.Unmarshal([]byte(a.GetParamsJson()), &p)
	var b strings.Builder
	b.WriteString("<b>" + esc(a.GetTitle()) + "</b>")
	b.WriteString("\n" + pre(p.URL, 1500))
	if p.Reason != "" {
		b.WriteString("\nWhy: " + esc(clip(p.Reason, 500)))
	}
	var kb *Keyboard
	switch {
	case a.GetStatus() == avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_FAILED:
		b.WriteString("\n<i>" + esc(a.GetError()) + "</i>")
	case c.notifOnly:
		b.WriteString("\n<i>Notifications only: answer it in Aven.</i>")
	default:
		b.WriteString("\n<i>Ask Aven wants to open this page. Nothing opens until you allow it.</i>")
		row := []Button{{Text: "Allow", CallbackData: s.callback(ctx, chat, "allow_fetch", a.GetId())}}
		if p.Host != "" {
			row = append(row, Button{Text: "Always allow " + clip(p.Host, 40), CallbackData: s.callback(ctx, chat, "always_fetch", a.GetId())})
		}
		row = append(row, Button{Text: "Dismiss", CallbackData: s.callback(ctx, chat, "dismiss_action", a.GetId())})
		kb = &Keyboard{InlineKeyboard: [][]Button{row}}
	}
	text := clip(b.String(), maxMessage-100)
	m, err := api.SendMessage(ctx, htmlMessage(chat, thread, text, kb))
	if err != nil {
		s.log.Warn("telegram: send fetch card", "err", err)
		return
	}
	if kb != nil {
		s.rememberBody(ctx, m, text)
	}
}

// resolveAction runs or dismisses a card as the Telegram origin; on a
// web_fetch card, allows (once or always) or denies the page.
func (s *Service) resolveAction(ctx context.Context, api *API, q *CallbackQuery, cb *storedCallback) {
	var id string
	_ = json.Unmarshal(cb.payload, &id)
	run := cb.kind == "run" || cb.kind == "allow_fetch" || cb.kind == "always_fetch"
	always := cb.kind == "always_fetch"
	fetch := cb.kind == "allow_fetch" || cb.kind == "always_fetch"
	_ = api.AnswerCallbackQuery(ctx, q.ID, "")
	verb := map[bool]string{true: "ran assistant action", false: "dismissed assistant action"}[run]
	if fetch {
		verb = map[bool]string{true: "always allowed a web page host", false: "allowed a web page"}[always]
	}
	s.audit(q.From.ID, verb, "action", id)
	if run && !fetch {
		s.settle(ctx, api, q.Message, "<i>Running…</i>")
	}
	started := s.now()
	go func() {
		ctx := context.WithoutCancel(ctx)
		f, err := s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ResolveAssistantAction{ResolveAssistantAction: &avenv1.ResolveAssistantActionRequest{ActionId: id, Run: run, AlwaysAllow: always}}})
		if err != nil {
			s.settle(ctx, api, q.Message, "Failed: "+esc(err.Error()))
			return
		}
		a := f.GetAssistantAction()
		if a.GetTool() == "web_fetch" {
			s.settle(ctx, api, q.Message, fetchOutcome(a))
			return
		}
		var res string
		switch a.GetStatus() {
		case avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE:
			res = "Done."
			var r struct {
				URL string `json:"url"`
			}
			if json.Unmarshal([]byte(a.GetResultJson()), &r) == nil && strings.HasPrefix(r.URL, "https://") {
				res += ` <a href="` + esc(r.URL) + `">Open</a>`
			}
			if a.GetTool() == "run_command" {
				var c struct{ Summary, Output string }
				_ = json.Unmarshal([]byte(a.GetResultJson()), &c)
				res = esc(c.Summary) + "."
				if strings.TrimSpace(c.Output) != "" {
					// The end of it, within what the settled card has room for.
					res += "\n" + pre(strings.TrimRight(c.Output, "\n"), 1500)
				}
			}
			// Typed into an agent of this machine: its reply comes here.
			if a.GetTool() == "send_agent_input" && a.GetMachineId() == "" {
				if agentID, sessionID := inputTarget(a); s.watchReply(agentID, sessionID, q.Message, started) {
					res += " <i>The agent's reply will follow here.</i>"
				}
			}
		case avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_FAILED:
			res = "Failed: " + esc(a.GetError())
		case avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DISMISSED:
			res = "Dismissed."
		default:
			res = "Running…"
		}
		s.settle(ctx, api, q.Message, res)
	}()
}

// fetchOutcome is a settled web_fetch card's last line.
func fetchOutcome(a *avenv1.AssistantAction) string {
	switch a.GetStatus() {
	case avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE:
		var r struct {
			Summary string `json:"summary"`
		}
		if json.Unmarshal([]byte(a.GetResultJson()), &r) == nil && r.Summary != "" {
			return esc(r.Summary) + "."
		}
		return "Allowed."
	case avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DISMISSED:
		if a.GetError() != "" {
			return "Not opened: " + esc(a.GetError())
		}
		return "Dismissed. The page was not opened."
	case avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_FAILED:
		return esc(a.GetError())
	}
	return "Waiting…"
}

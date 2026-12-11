package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// DefaultAPIBase is the Bot API server.
const DefaultAPIBase = "https://api.telegram.org"

// API is a Bot API client for one token: JSON over HTTPS, nothing else.
// The token is part of every URL, so errors are scrubbed of it before they
// leave this file.
type API struct {
	base  string
	token string
	hc    *http.Client
	// maxRetryWait bounds how long a 429 is waited out before giving up.
	maxRetryWait time.Duration
}

func newAPI(base, token string, hc *http.Client) *API {
	if base == "" {
		base = DefaultAPIBase
	}
	if hc == nil {
		hc = &http.Client{Timeout: 60 * time.Second}
	}
	return &API{base: strings.TrimRight(base, "/"), token: token, hc: hc, maxRetryWait: 60 * time.Second}
}

// APIError is an answer with ok false.
type APIError struct {
	Method      string
	Code        int
	Description string
	// RetryAfter: seconds to wait (429).
	RetryAfter int
}

func (e *APIError) Error() string {
	return fmt.Sprintf("telegram %s: %d %s", e.Method, e.Code, e.Description)
}

// isAPIError reports whether err is an APIError with code and, when
// substr is set, a description containing it (case ignored).
func isAPIError(err error, code int, substr string) bool {
	var e *APIError
	if !errors.As(err, &e) || e.Code != code {
		return false
	}
	return substr == "" || strings.Contains(strings.ToLower(e.Description), strings.ToLower(substr))
}

type envelope struct {
	OK          bool            `json:"ok"`
	Result      json.RawMessage `json:"result"`
	ErrorCode   int             `json:"error_code"`
	Description string          `json:"description"`
	Parameters  struct {
		RetryAfter int `json:"retry_after"`
	} `json:"parameters"`
}

// scrub removes the token from s.
func (a *API) scrub(s string) string {
	if a.token == "" {
		return s
	}
	return strings.ReplaceAll(s, a.token, "<token>")
}

// call posts params as JSON to method and decodes the result into out.
// A 429 is waited out (retry_after, at most maxRetryWait in all) and sent
// again.
func (a *API) call(ctx context.Context, method string, params, out any) error {
	body, err := json.Marshal(params)
	if err != nil {
		return err
	}
	waited := time.Duration(0)
	for {
		err := a.once(ctx, method, body, out)
		var ae *APIError
		if errors.As(err, &ae) && ae.Code == http.StatusTooManyRequests {
			wait := time.Duration(max(ae.RetryAfter, 1)) * time.Second
			if waited+wait > a.maxRetryWait {
				return err
			}
			waited += wait
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(wait):
			}
			continue
		}
		return err
	}
}

func (a *API) once(ctx context.Context, method string, body []byte, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, a.base+"/bot"+a.token+"/"+method, bytes.NewReader(body))
	if err != nil {
		return errors.New(a.scrub(err.Error()))
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := a.hc.Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return errors.New(a.scrub(err.Error()))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return errors.New(a.scrub(err.Error()))
	}
	var env envelope
	if err := json.Unmarshal(data, &env); err != nil {
		return fmt.Errorf("telegram %s: HTTP %d, not a Bot API answer", method, resp.StatusCode)
	}
	if !env.OK {
		code := env.ErrorCode
		if code == 0 {
			code = resp.StatusCode
		}
		return &APIError{Method: method, Code: code, Description: a.scrub(env.Description), RetryAfter: env.Parameters.RetryAfter}
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(env.Result, out); err != nil {
		return fmt.Errorf("telegram %s: %w", method, err)
	}
	return nil
}

// ---- types (the fields Aven uses)

type User struct {
	ID        int64  `json:"id"`
	IsBot     bool   `json:"is_bot"`
	FirstName string `json:"first_name"`
	LastName  string `json:"last_name,omitempty"`
	Username  string `json:"username,omitempty"`
}

// Name is the user's first and last name.
func (u *User) Name() string {
	return strings.TrimSpace(u.FirstName + " " + u.LastName)
}

type Chat struct {
	ID int64 `json:"id"`
	// private, group, supergroup or channel.
	Type    string `json:"type"`
	Title   string `json:"title,omitempty"`
	IsForum bool   `json:"is_forum,omitempty"`
}

type Message struct {
	MessageID       int64    `json:"message_id"`
	MessageThreadID int64    `json:"message_thread_id,omitempty"`
	IsTopicMessage  bool     `json:"is_topic_message,omitempty"`
	From            *User    `json:"from,omitempty"`
	Chat            Chat     `json:"chat"`
	Date            int64    `json:"date"`
	Text            string   `json:"text,omitempty"`
	ReplyToMessage  *Message `json:"reply_to_message,omitempty"`
}

type CallbackQuery struct {
	ID      string   `json:"id"`
	From    User     `json:"from"`
	Message *Message `json:"message,omitempty"`
	Data    string   `json:"data,omitempty"`
}

type Update struct {
	UpdateID      int64          `json:"update_id"`
	Message       *Message       `json:"message,omitempty"`
	CallbackQuery *CallbackQuery `json:"callback_query,omitempty"`
}

type Button struct {
	Text         string `json:"text"`
	CallbackData string `json:"callback_data,omitempty"`
	URL          string `json:"url,omitempty"`
}

type Keyboard struct {
	InlineKeyboard [][]Button `json:"inline_keyboard"`
}

type ForumTopic struct {
	MessageThreadID int64  `json:"message_thread_id"`
	Name            string `json:"name"`
}

// ---- methods

func (a *API) GetMe(ctx context.Context) (*User, error) {
	var u User
	if err := a.call(ctx, "getMe", struct{}{}, &u); err != nil {
		return nil, err
	}
	return &u, nil
}

// GetUpdates long-polls for updates from offset, waiting up to timeout.
func (a *API) GetUpdates(ctx context.Context, offset int64, timeout time.Duration) ([]Update, error) {
	var ups []Update
	err := a.call(ctx, "getUpdates", map[string]any{
		"offset":          offset,
		"timeout":         int(timeout / time.Second),
		"allowed_updates": []string{"message", "callback_query"},
	}, &ups)
	return ups, err
}

// outMessage is a sendMessage or editMessageText request.
type outMessage struct {
	ChatID          int64     `json:"chat_id"`
	MessageThreadID int64     `json:"message_thread_id,omitempty"`
	MessageID       int64     `json:"message_id,omitempty"`
	Text            string    `json:"text"`
	ParseMode       string    `json:"parse_mode,omitempty"`
	ReplyMarkup     *Keyboard `json:"reply_markup,omitempty"`
	LinkPreview     *struct {
		IsDisabled bool `json:"is_disabled"`
	} `json:"link_preview_options,omitempty"`
	ReplyParameters *replyParameters `json:"reply_parameters,omitempty"`
}

type replyParameters struct {
	MessageID                int64 `json:"message_id"`
	AllowSendingWithoutReply bool  `json:"allow_sending_without_reply"`
}

func htmlMessage(chat, thread int64, text string, kb *Keyboard) *outMessage {
	m := &outMessage{ChatID: chat, MessageThreadID: thread, Text: text, ParseMode: "HTML", ReplyMarkup: kb}
	m.LinkPreview = &struct {
		IsDisabled bool `json:"is_disabled"`
	}{true}
	return m
}

func (a *API) SendMessage(ctx context.Context, m *outMessage) (*Message, error) {
	var out Message
	if err := a.call(ctx, "sendMessage", m, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// EditMessageText replaces a message's text and buttons. "message is not
// modified" counts as success.
func (a *API) EditMessageText(ctx context.Context, m *outMessage) error {
	if m.ReplyMarkup == nil {
		// Without reply_markup Telegram removes the buttons; say so.
		m.ReplyMarkup = &Keyboard{InlineKeyboard: [][]Button{}}
	}
	m.MessageThreadID = 0
	err := a.call(ctx, "editMessageText", m, nil)
	if isAPIError(err, http.StatusBadRequest, "message is not modified") {
		return nil
	}
	return err
}

func (a *API) CreateForumTopic(ctx context.Context, chat int64, name string) (*ForumTopic, error) {
	var t ForumTopic
	if err := a.call(ctx, "createForumTopic", map[string]any{"chat_id": chat, "name": name}, &t); err != nil {
		return nil, err
	}
	return &t, nil
}

func (a *API) AnswerCallbackQuery(ctx context.Context, id, text string) error {
	p := map[string]any{"callback_query_id": id}
	if text != "" {
		p["text"] = text
	}
	return a.call(ctx, "answerCallbackQuery", p, nil)
}

// Package telegram is the Telegram bridge (docs/specs/telegram.md): a bot
// the user pairs with this daemon. It long-polls the Bot API (no inbound
// port, no webhook), sends agent notifications to a topic per project,
// types replies into agents' terminals, runs a few commands and passes
// plain text to the Aven assistant.
//
// Telegram is a client with a paired phone's restrictions or stricter: it
// reaches Aven only through the daemon's own handlers with a remote origin
// (rpc.Server.CallAs), and only through the calls this package names. Its
// settings calls are local only.
package telegram

import (
	"context"
	"crypto/rand"
	"database/sql"
	"errors"
	"fmt"
	"github.com/tiennt235/aven/daemon/internal/interactions"
	"log/slog"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// Origin is how the bridge's calls reach Aven's handlers: as a paired
// device, so every handler that refuses one refuses Telegram too.
var Origin = rpc.Origin{Remote: true, DeviceID: "telegram", Address: "telegram"}

// Caller runs a unary call in-process (*rpc.Server).
type Caller interface {
	CallAs(ctx context.Context, o rpc.Origin, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error)
}

// Events is the daemon's event bus (*events.Bus).
type Events interface {
	Publish(e *avenv1.Event)
	Subscribe(ctx context.Context) <-chan *avenv1.Event
}

// Assistant is the part of *assistant.Service Ask Aven uses.
type Assistant interface {
	Send(ctx context.Context, req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error
}

// Options configures the service. Zero durations take the defaults.
type Options struct {
	// DataDir holds the token file when there is no keychain.
	DataDir string
	// APIBase replaces https://api.telegram.org (tests).
	APIBase    string
	HTTPClient *http.Client
	// Tokens replaces the keychain/file store (tests).
	Tokens    TokenStore
	Events    Events
	Assistant Assistant
	// Interactions records what the bridge does to agents (typed a reply,
	// stopped, started, read the screen) for the project graph; nil
	// records nothing.
	Interactions *interactions.Recorder
	// OpenURL returns the URL a phone opens Aven at (remote access), or "".
	OpenURL func() string
	// Hostname names this machine in messages.
	Hostname string
	Log      *slog.Logger
	Now      func() time.Time

	PairingTTL  time.Duration // 5 minutes
	PollTimeout time.Duration // getUpdates long-poll, 25 s
	// Settle: how long a new agent state must hold before it is sent.
	Settle time.Duration // 1.5 s
	// EditWindow: a change this soon after an agent's last message edits it.
	EditWindow time.Duration // 1 minute
	// EditEvery: the most often a streaming answer is edited.
	EditEvery time.Duration // 1 s
	// ReplyTimeout: how long the bridge waits for an agent's reply to
	// input typed from Telegram.
	ReplyTimeout time.Duration // 30 minutes
	// ReplyQuick: without working seen, a change this soon after the input
	// counts as the reply (an agent that answers too fast to show working).
	ReplyQuick time.Duration // 5 s
	// InboundPerMinute limits the paired user's updates.
	InboundPerMinute int // 30
	// BackoffMax bounds the wait between failed polls.
	BackoffMax time.Duration // 60 s
}

// config is what telegram_settings holds.
type config struct {
	enabled, notifOnly bool
	// notifOff: agent notices are not sent (the bot still answers).
	notifOff bool
	// repliesOff: an agent typed into from Telegram does not get its
	// reply posted back (independent of notifOff).
	repliesOff             bool
	botID                  int64
	botUsername, botName   string
	userID                 int64
	userName, userUsername string
	pairedAt               int64
	privateChat            int64
	groupID                int64
	groupTitle             string
	groupForum             bool
	offset                 int64
	tokenStorage           string
}

var schema = []string{
	`CREATE TABLE telegram_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`,
	`CREATE TABLE telegram_topics (
		project_id TEXT PRIMARY KEY,
		chat_id INTEGER NOT NULL,
		thread_id INTEGER NOT NULL,
		name TEXT NOT NULL
	)`,
	// Which agent a message the bot sent is about: a reply to it types
	// into that agent.
	`CREATE TABLE telegram_messages (
		chat_id INTEGER NOT NULL,
		message_id INTEGER NOT NULL,
		agent_id TEXT NOT NULL,
		session_id TEXT NOT NULL,
		worktree_id TEXT NOT NULL,
		kind TEXT NOT NULL,
		created INTEGER NOT NULL,
		PRIMARY KEY (chat_id, message_id)
	)`,
	`CREATE TABLE telegram_threads (
		chat_id INTEGER NOT NULL,
		thread_id INTEGER NOT NULL,
		assistant_thread_id TEXT NOT NULL,
		PRIMARY KEY (chat_id, thread_id)
	)`,
	// Buttons carry a short token; what it does is kept here.
	`CREATE TABLE telegram_callbacks (
		token TEXT PRIMARY KEY,
		kind TEXT NOT NULL,
		payload TEXT NOT NULL,
		chat_id INTEGER NOT NULL,
		message_id INTEGER NOT NULL DEFAULT 0,
		created INTEGER NOT NULL
	)`,
	// The HTML of messages with buttons, so a pressed card keeps its
	// formatting when its buttons give way to the result.
	`CREATE TABLE telegram_bodies (
		chat_id INTEGER NOT NULL,
		message_id INTEGER NOT NULL,
		html TEXT NOT NULL,
		created INTEGER NOT NULL,
		PRIMARY KEY (chat_id, message_id)
	)`,
}

// Service is safe for concurrent use.
type Service struct {
	db     *store.DB
	opts   Options
	log    *slog.Logger
	tokens TokenStore
	call   Caller

	mu       sync.Mutex
	cfg      config
	token    string
	api      *API
	state    avenv1.TelegramState
	errText  string
	pairings map[string]time.Time
	// poller: cancel and done of the running poll loop.
	pollStop context.CancelFunc
	pollDone chan struct{}
	ctx      context.Context // Run's; nil before
	closed   bool

	inbound   []time.Time // the paired user's recent updates
	strangers []time.Time // pairing attempts from anyone
	limited   bool        // told the user about the limit this minute

	notes *notifier
}

// New migrates the schema and loads the settings and the token.
func New(ctx context.Context, db *store.DB, opts Options) (*Service, error) {
	if err := db.Migrate(ctx, "telegram", schema); err != nil {
		return nil, err
	}
	if opts.Log == nil {
		opts.Log = slog.New(slog.DiscardHandler)
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	def := func(d *time.Duration, v time.Duration) {
		if *d == 0 {
			*d = v
		}
	}
	def(&opts.PairingTTL, 5*time.Minute)
	def(&opts.PollTimeout, 25*time.Second)
	def(&opts.Settle, 1500*time.Millisecond)
	def(&opts.EditWindow, time.Minute)
	def(&opts.EditEvery, time.Second)
	def(&opts.BackoffMax, 60*time.Second)
	def(&opts.ReplyTimeout, 30*time.Minute)
	def(&opts.ReplyQuick, 5*time.Second)
	if opts.InboundPerMinute == 0 {
		opts.InboundPerMinute = 30
	}
	if opts.Hostname == "" {
		opts.Hostname = "this machine"
	}
	tokens := opts.Tokens
	if tokens == nil {
		tokens = defaultTokenStore(opts.DataDir)
	}
	s := &Service{db: db, opts: opts, log: opts.Log.With("component", "telegram"), tokens: tokens,
		pairings: map[string]time.Time{}, state: avenv1.TelegramState_TELEGRAM_STATE_OFF}
	s.notes = newNotifier(s)
	if err := s.load(ctx); err != nil {
		return nil, err
	}
	tok, err := tokens.Load()
	if err != nil {
		s.log.Warn("telegram token unreadable", "err", err)
	}
	s.token = tok
	if tok != "" {
		s.api = s.newAPI(tok)
	}
	// Old button and message mappings go after 30 days.
	cutoff := opts.Now().Add(-30 * 24 * time.Hour).UnixMilli()
	_, _ = db.ExecContext(ctx, `DELETE FROM telegram_callbacks WHERE created < ?`, cutoff)
	_, _ = db.ExecContext(ctx, `DELETE FROM telegram_messages WHERE created < ?`, cutoff)
	_, _ = db.ExecContext(ctx, `DELETE FROM telegram_bodies WHERE created < ?`, cutoff)
	return s, nil
}

func (s *Service) newAPI(token string) *API {
	return newAPI(s.opts.APIBase, token, s.opts.HTTPClient)
}

func (s *Service) now() time.Time { return s.opts.Now() }

// ---- settings storage

func (s *Service) load(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, `SELECT key, value FROM telegram_settings`)
	if err != nil {
		return err
	}
	defer rows.Close()
	c := &s.cfg
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return err
		}
		n, _ := strconv.ParseInt(v, 10, 64)
		switch k {
		case "enabled":
			c.enabled = v == "1"
		case "notifications_only":
			c.notifOnly = v == "1"
		case "notifications_off":
			c.notifOff = v == "1"
		case "replies_off":
			c.repliesOff = v == "1"
		case "bot_id":
			c.botID = n
		case "bot_username":
			c.botUsername = v
		case "bot_name":
			c.botName = v
		case "user_id":
			c.userID = n
		case "user_name":
			c.userName = v
		case "user_username":
			c.userUsername = v
		case "paired_at":
			c.pairedAt = n
		case "private_chat":
			c.privateChat = n
		case "group_id":
			c.groupID = n
		case "group_title":
			c.groupTitle = v
		case "group_forum":
			c.groupForum = v == "1"
		case "offset":
			c.offset = n
		case "token_storage":
			c.tokenStorage = v
		}
	}
	return rows.Err()
}

func b01(b bool) string {
	if b {
		return "1"
	}
	return "0"
}

func i64(n int64) string { return strconv.FormatInt(n, 10) }

// saveLocked stores s.cfg; s.mu is held.
func (s *Service) saveLocked() error {
	c := s.cfg
	kv := map[string]string{
		"enabled": b01(c.enabled), "notifications_only": b01(c.notifOnly),
		"notifications_off": b01(c.notifOff), "replies_off": b01(c.repliesOff),
		"bot_id": i64(c.botID), "bot_username": c.botUsername, "bot_name": c.botName,
		"user_id": i64(c.userID), "user_name": c.userName, "user_username": c.userUsername,
		"paired_at": i64(c.pairedAt), "private_chat": i64(c.privateChat),
		"group_id": i64(c.groupID), "group_title": c.groupTitle, "group_forum": b01(c.groupForum),
		"offset": i64(c.offset), "token_storage": c.tokenStorage,
	}
	ctx := context.Background()
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for k, v := range kv {
		if _, err := tx.ExecContext(ctx, `INSERT INTO telegram_settings(key, value) VALUES(?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value`, k, v); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// update changes the config under the lock, stores it and publishes the
// new status.
func (s *Service) update(fn func(c *config)) error {
	s.mu.Lock()
	fn(&s.cfg)
	err := s.saveLocked()
	s.mu.Unlock()
	s.publish()
	return err
}

func (s *Service) snapshot() (config, *API) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cfg, s.api
}

// ---- status

// Status is what get_telegram answers.
func (s *Service) Status(ctx context.Context) *avenv1.TelegramStatus {
	s.mu.Lock()
	c := s.cfg
	st := &avenv1.TelegramStatus{
		TokenSet: s.token != "", BotUsername: c.botUsername, BotName: c.botName,
		Enabled: c.enabled, NotificationsOnly: c.notifOnly, NotificationsOff: c.notifOff, RepliesOff: c.repliesOff, State: s.state, Error: s.errText,
		PrivateChat: c.privateChat != 0, TokenStorage: c.tokenStorage,
	}
	s.mu.Unlock()
	if c.userID != 0 {
		st.User = &avenv1.TelegramUser{Id: c.userID, Name: c.userName, Username: c.userUsername, PairedAtUnixMs: c.pairedAt}
	}
	if c.groupID != 0 {
		var n uint32
		_ = s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM telegram_topics WHERE chat_id = ?`, c.groupID).Scan(&n)
		st.Group = &avenv1.TelegramGroup{Id: c.groupID, Title: c.groupTitle, Forum: c.groupForum, Topics: n}
	}
	return st
}

func (s *Service) publish() {
	if s.opts.Events == nil {
		return
	}
	s.opts.Events.Publish(&avenv1.Event{Kind: &avenv1.Event_TelegramUpdated{TelegramUpdated: s.Status(context.Background())}})
}

func (s *Service) setState(st avenv1.TelegramState, errText string) {
	s.mu.Lock()
	changed := s.state != st || s.errText != errText
	s.state, s.errText = st, errText
	s.mu.Unlock()
	if changed {
		s.publish()
	}
}

// ---- RPC

// Register serves the settings calls, local socket only, and keeps srv
// for the bridge's own calls into Aven.
func (s *Service) Register(srv *rpc.Server) {
	s.call = srv
	srv.UnaryLocal("get_telegram", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return statusFrame(s.Status(ctx)), nil
	})
	srv.UnaryLocal("set_telegram_token", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetSetTelegramToken()
		st, err := s.SetToken(ctx, req.GetToken())
		s.logAction("telegram token", req.GetActor(), err, "removed", strings.TrimSpace(req.GetToken()) == "")
		if err != nil {
			return nil, err
		}
		return statusFrame(st), nil
	})
	srv.UnaryLocal("set_telegram_settings", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetSetTelegramSettings()
		var off *bool
		if req.NotificationsOff != nil {
			v := req.GetNotificationsOff()
			off = &v
		}
		var repliesOff *bool
		if req.RepliesOff != nil {
			v := req.GetRepliesOff()
			repliesOff = &v
		}
		st, err := s.SetSettings(ctx, req.GetEnabled(), req.GetNotificationsOnly(), off, repliesOff)
		attrs := []any{"enabled", req.GetEnabled(), "notifications_only", req.GetNotificationsOnly()}
		if off != nil {
			attrs = append(attrs, "notifications_off", *off)
		}
		if repliesOff != nil {
			attrs = append(attrs, "replies_off", *repliesOff)
		}
		s.logAction("telegram settings", req.GetActor(), err, attrs...)
		if err != nil {
			return nil, err
		}
		return statusFrame(st), nil
	})
	srv.UnaryLocal("create_telegram_pairing", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		p, err := s.CreatePairing()
		s.logAction("telegram pairing offer created", f.GetCreateTelegramPairing().GetActor(), err)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_TelegramPairing{TelegramPairing: p}}, nil
	})
	srv.UnaryLocal("cancel_telegram_pairing", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		s.CancelPairing(f.GetCancelTelegramPairing().GetCode())
		return nil, nil
	})
	srv.UnaryLocal("unpair_telegram", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetUnpairTelegram()
		err := s.Unpair(ctx, req.GetUserId())
		s.logAction("telegram user unpaired", req.GetActor(), err, "user", req.GetUserId())
		return nil, err
	})
}

func statusFrame(st *avenv1.TelegramStatus) *avenv1.ServerFrame {
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_TelegramStatus{TelegramStatus: st}}
}

// logAction records who changed the bridge: the app, or `aven telegram`
// with the terminal it ran in.
func (s *Service) logAction(what string, a *avenv1.AccessActor, err error, attrs ...any) {
	via := a.GetVia()
	if via == "" {
		via = "app"
	}
	attrs = append(attrs, "via", via)
	if a != nil {
		attrs = append(attrs, "session", a.GetSessionId(), "agent", a.GetAgentId(), "tty", a.GetTty(), "pid", a.GetPid())
	}
	if err != nil {
		s.log.Warn(what+" refused", append(attrs, "err", err)...)
		return
	}
	s.log.Info(what, attrs...)
}

// SetToken checks token with getMe, stores it and turns the bridge on. An
// empty token removes the bot and forgets the pairing and the group.
func (s *Service) SetToken(ctx context.Context, token string) (*avenv1.TelegramStatus, error) {
	token = strings.TrimSpace(token)
	if token == "" {
		s.stopPoll()
		if err := s.tokens.Delete(); err != nil {
			return nil, err
		}
		s.mu.Lock()
		s.token, s.api = "", nil
		s.cfg = config{}
		s.pairings = map[string]time.Time{}
		err := s.saveLocked()
		s.mu.Unlock()
		if err != nil {
			return nil, err
		}
		s.forgetChats(ctx)
		s.setState(avenv1.TelegramState_TELEGRAM_STATE_OFF, "")
		s.publish()
		return s.Status(ctx), nil
	}
	if !tokenRE.MatchString(token) {
		return nil, rpc.InvalidArgument("that is not a bot token: @BotFather gives one like 123456789:AAH… (digits, a colon, then 35 letters, digits, - and _)")
	}
	api := s.newAPI(token)
	cctx, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	me, err := api.GetMe(cctx)
	if isAPIError(err, http.StatusUnauthorized, "") || isAPIError(err, http.StatusNotFound, "") {
		return nil, rpc.InvalidArgument("Telegram does not know this token; copy it again from @BotFather (/mybots › API Token)")
	}
	if err != nil {
		return nil, rpc.FailedPrecondition("could not reach Telegram to check the token: %v", err)
	}
	if !me.IsBot {
		return nil, rpc.InvalidArgument("this token is not a bot's")
	}
	s.stopPoll()
	if err := s.tokens.Save(token); err != nil {
		return nil, fmt.Errorf("store the token: %w", err)
	}
	s.mu.Lock()
	other := s.cfg.botID != 0 && s.cfg.botID != me.ID
	if other {
		// Another bot: its chats and pairing do not carry over.
		s.cfg = config{}
	}
	s.cfg.botID, s.cfg.botUsername, s.cfg.botName = me.ID, me.Username, me.Name()
	s.cfg.enabled = true
	s.cfg.tokenStorage = s.tokens.Kind()
	s.token, s.api = token, api
	err = s.saveLocked()
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if other {
		s.forgetChats(ctx)
	}
	s.startPoll()
	return s.Status(ctx), nil
}

// forgetChats drops topics and assistant threads of the old group/chats.
func (s *Service) forgetChats(ctx context.Context) {
	for _, q := range []string{`DELETE FROM telegram_topics`, `DELETE FROM telegram_threads`, `DELETE FROM telegram_messages`, `DELETE FROM telegram_callbacks`, `DELETE FROM telegram_bodies`} {
		_, _ = s.db.ExecContext(ctx, q)
	}
}

// SetSettings turns the bridge on or off, sets notifications only and,
// when notifOff / repliesOff are not nil, whether agent notices and
// agent replies are sent. Turning it on again also clears a 409
// conflict; a change to notices or replies alone leaves the poll loop as
// it is.
func (s *Service) SetSettings(ctx context.Context, enabled, notifOnly bool, notifOff, repliesOff *bool) (*avenv1.TelegramStatus, error) {
	s.mu.Lock()
	hasToken := s.token != ""
	same := s.cfg.enabled == enabled && s.cfg.notifOnly == notifOnly
	s.mu.Unlock()
	if enabled && !hasToken {
		return nil, rpc.FailedPrecondition("no bot token yet: paste the token from @BotFather first")
	}
	keep := func(c *config) {
		if notifOff != nil {
			c.notifOff = *notifOff
		}
		if repliesOff != nil {
			c.repliesOff = *repliesOff
		}
	}
	if repliesOff != nil && *repliesOff {
		// Off: what waits for a reply goes too.
		defer s.notes.dropWatches()
	}
	if same && (notifOff != nil || repliesOff != nil) {
		if err := s.update(keep); err != nil {
			return nil, err
		}
		return s.Status(ctx), nil
	}
	s.stopPoll()
	if err := s.update(func(c *config) {
		c.enabled, c.notifOnly = enabled, notifOnly
		keep(c)
	}); err != nil {
		return nil, err
	}
	if enabled {
		s.startPoll()
	} else {
		s.setState(avenv1.TelegramState_TELEGRAM_STATE_OFF, "")
	}
	return s.Status(ctx), nil
}

const codeAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"

func newCode() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	for i := range b {
		b[i] = codeAlphabet[int(b[i])%len(codeAlphabet)]
	}
	return string(b)
}

// CreatePairing makes a one-time code the user sends as /start <code>.
func (s *Service) CreatePairing() (*avenv1.TelegramPairing, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.token == "" || s.cfg.botUsername == "" {
		return nil, rpc.FailedPrecondition("no bot token yet: paste the token from @BotFather first")
	}
	if !s.cfg.enabled {
		return nil, rpc.FailedPrecondition("the Telegram bridge is off; turn it on first")
	}
	now := s.now()
	for c, exp := range s.pairings {
		if now.After(exp) {
			delete(s.pairings, c)
		}
	}
	code := newCode()
	exp := now.Add(s.opts.PairingTTL)
	s.pairings[code] = exp
	return &avenv1.TelegramPairing{
		Code: code, Link: "https://t.me/" + s.cfg.botUsername + "?start=" + code,
		ExpiresAtUnixMs: exp.UnixMilli(), BotUsername: s.cfg.botUsername,
	}, nil
}

// CancelPairing withdraws an offer.
func (s *Service) CancelPairing(code string) {
	s.mu.Lock()
	delete(s.pairings, strings.ToUpper(strings.TrimSpace(code)))
	s.mu.Unlock()
}

// takePairing uses up code when it is a live offer.
func (s *Service) takePairing(code string) bool {
	code = strings.ToUpper(strings.TrimSpace(code))
	s.mu.Lock()
	defer s.mu.Unlock()
	exp, ok := s.pairings[code]
	if !ok {
		return false
	}
	delete(s.pairings, code)
	return !s.now().After(exp)
}

// Unpair forgets the paired user, their private chat and the group.
func (s *Service) Unpair(ctx context.Context, userID int64) error {
	s.mu.Lock()
	cur := s.cfg.userID
	s.mu.Unlock()
	if cur == 0 {
		return rpc.NotFound("no Telegram user is paired")
	}
	if userID != cur {
		return rpc.NotFound("Telegram user %d is not the paired user", userID)
	}
	err := s.update(func(c *config) {
		c.userID, c.userName, c.userUsername, c.pairedAt = 0, "", "", 0
		c.privateChat, c.groupID, c.groupTitle, c.groupForum = 0, 0, "", false
	})
	s.forgetChats(ctx)
	return err
}

// ---- lifecycle

// Run starts the bridge and the notifier; it returns when ctx is done.
func (s *Service) Run(ctx context.Context) {
	s.mu.Lock()
	s.ctx = ctx
	s.mu.Unlock()
	s.startPoll()
	s.notes.run(ctx)
	s.stopPoll()
}

// Close stops polling.
func (s *Service) Close() {
	s.mu.Lock()
	s.closed = true
	s.mu.Unlock()
	s.stopPoll()
}

func (s *Service) startPoll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctx == nil || s.closed || s.pollStop != nil || !s.cfg.enabled || s.api == nil {
		return
	}
	ctx, cancel := context.WithCancel(s.ctx)
	done := make(chan struct{})
	s.pollStop, s.pollDone = cancel, done
	s.state, s.errText = avenv1.TelegramState_TELEGRAM_STATE_RUNNING, ""
	api := s.api
	go func() {
		defer close(done)
		s.poll(ctx, api)
	}()
	go s.publish()
}

func (s *Service) stopPoll() {
	s.mu.Lock()
	stop, done := s.pollStop, s.pollDone
	s.pollStop, s.pollDone = nil, nil
	s.mu.Unlock()
	if stop != nil {
		stop()
		<-done
	}
}

// poll long-polls getUpdates until ctx ends, a 409 or the token is refused.
func (s *Service) poll(ctx context.Context, api *API) {
	backoff := time.Second
	for ctx.Err() == nil {
		s.mu.Lock()
		offset := s.cfg.offset
		s.mu.Unlock()
		pctx, cancel := context.WithTimeout(ctx, s.opts.PollTimeout+20*time.Second)
		ups, err := api.GetUpdates(pctx, offset, s.opts.PollTimeout)
		cancel()
		if ctx.Err() != nil {
			return
		}
		if err != nil {
			switch {
			case isAPIError(err, http.StatusConflict, ""):
				var ae *APIError
				errors.As(err, &ae)
				s.log.Warn("telegram bot is polled elsewhere; stopped", "err", err)
				s.setState(avenv1.TelegramState_TELEGRAM_STATE_CONFLICT,
					"This bot is polled elsewhere (another Aven daemon or program uses the same token, or a webhook is set). Use one bot per machine. Telegram said: "+ae.Description)
				s.clearPoller()
				return
			case isAPIError(err, http.StatusUnauthorized, ""), isAPIError(err, http.StatusNotFound, ""):
				s.log.Warn("telegram refused the token; stopped", "err", err)
				s.setState(avenv1.TelegramState_TELEGRAM_STATE_ERROR, "Telegram refused the bot token (it was revoked?). Paste a new one from @BotFather.")
				s.clearPoller()
				return
			}
			s.log.Debug("telegram poll failed", "err", err)
			s.setState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING, "Can't reach Telegram, retrying: "+err.Error())
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			backoff = min(backoff*2, s.opts.BackoffMax)
			continue
		}
		backoff = time.Second
		s.setState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING, "")
		if len(ups) == 0 {
			continue
		}
		for _, u := range ups {
			s.handle(ctx, api, u)
			offset = u.UpdateID + 1
		}
		s.mu.Lock()
		s.cfg.offset = offset
		_ = s.saveLocked()
		s.mu.Unlock()
	}
}

// clearPoller forgets the poll loop that is ending by itself.
func (s *Service) clearPoller() {
	s.mu.Lock()
	s.pollStop, s.pollDone = nil, nil
	s.mu.Unlock()
}

// allowInbound counts one update from the paired user against the limit.
// The first refusal in a minute says so once.
func (s *Service) allowInbound() (ok, tell bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	keep := s.inbound[:0]
	for _, t := range s.inbound {
		if now.Sub(t) < time.Minute {
			keep = append(keep, t)
		}
	}
	s.inbound = keep
	if len(s.inbound) >= s.opts.InboundPerMinute {
		tell = !s.limited
		s.limited = true
		return false, tell
	}
	s.limited = false
	s.inbound = append(s.inbound, now)
	return true, false
}

// allowPairAttempt limits /start <code> tries from anyone: 10 a minute.
func (s *Service) allowPairAttempt() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	keep := s.strangers[:0]
	for _, t := range s.strangers {
		if now.Sub(t) < time.Minute {
			keep = append(keep, t)
		}
	}
	s.strangers = keep
	if len(s.strangers) >= 10 {
		return false
	}
	s.strangers = append(s.strangers, now)
	return true
}

// audit logs an action a Telegram user took.
func (s *Service) audit(user int64, what string, attrs ...any) {
	s.log.Info("telegram action", append([]any{"user", user, "what", what}, attrs...)...)
}

// ---- small DB helpers

func (s *Service) rememberMessage(ctx context.Context, chat, msg int64, agentID, sessionID, worktreeID, kind string) {
	_, err := s.db.ExecContext(ctx, `INSERT INTO telegram_messages(chat_id, message_id, agent_id, session_id, worktree_id, kind, created)
		VALUES(?, ?, ?, ?, ?, ?, ?) ON CONFLICT(chat_id, message_id) DO UPDATE SET agent_id = excluded.agent_id,
		session_id = excluded.session_id, worktree_id = excluded.worktree_id, kind = excluded.kind`,
		chat, msg, agentID, sessionID, worktreeID, kind, s.now().UnixMilli())
	if err != nil {
		s.log.Warn("telegram: remember message", "err", err)
	}
}

type agentMessage struct {
	agentID, sessionID, worktreeID, kind string
}

func (s *Service) messageAgent(ctx context.Context, chat, msg int64) (*agentMessage, error) {
	m := &agentMessage{}
	err := s.db.QueryRowContext(ctx, `SELECT agent_id, session_id, worktree_id, kind FROM telegram_messages WHERE chat_id = ? AND message_id = ?`, chat, msg).
		Scan(&m.agentID, &m.sessionID, &m.worktreeID, &m.kind)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	return m, err
}

// rememberBody keeps a card's HTML for settle.
func (s *Service) rememberBody(ctx context.Context, m *Message, html string) {
	if m == nil {
		return
	}
	_, _ = s.db.ExecContext(ctx, `INSERT INTO telegram_bodies(chat_id, message_id, html, created) VALUES(?, ?, ?, ?)
		ON CONFLICT(chat_id, message_id) DO UPDATE SET html = excluded.html`, m.Chat.ID, m.MessageID, html, s.now().UnixMilli())
}

// body is a card's HTML, or its plain text escaped when unknown.
func (s *Service) body(ctx context.Context, m *Message) string {
	var h string
	if err := s.db.QueryRowContext(ctx, `SELECT html FROM telegram_bodies WHERE chat_id = ? AND message_id = ?`, m.Chat.ID, m.MessageID).Scan(&h); err == nil {
		return h
	}
	return esc(m.Text)
}

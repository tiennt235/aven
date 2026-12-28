package chat

import (
	"context"
	"log/slog"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/files"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// Agents is the part of the agents service chat reads.
type Agents interface {
	Get(ctx context.Context, id string) (*avenv1.Agent, error)
}

// Terminals is the part of the sessions manager chat reads.
type Terminals interface {
	Screen(id string, scrollback int) (sessions.Screen, error)
	UserInput(id string) (at time.Time, draft bool, err error)
	// Input from the chat: a command typed and entered, a key, image paths
	// pasted before a message.
	SubmitUser(id string, text []byte) error
	WriteUser(id string, data []byte) error
	SubmitPastes(id string, pastes []string, text []byte) error
	// The input line holds a message Claude Code put back, or was cleared
	// of it (takeback.go).
	MarkDraft(id string)
	ClearDraft(id string)
}

// Options tune the service; zero values take the defaults.
type Options struct {
	// Poll is how often a watch checks its transcript's size (a stat) and
	// the terminal's draft. Default 300ms.
	Poll time.Duration
	// ScreenEvery is how often the screen is read for a prompt's options
	// while the agent needs input. Default 1s.
	ScreenEvery time.Duration
	// CodexRoot is Codex's sessions folder. Default $CODEX_HOME/sessions,
	// else ~/.codex/sessions.
	CodexRoot string
	// AttachDir holds images attached from the chat, a folder per session.
	// Default ~/.aven/attachments (AVEN_HOME/attachments).
	AttachDir string
	// ModeStep is the pause between keys when the model, effort or
	// permission mode is set, before the screen is read. Default 400ms.
	ModeStep time.Duration
	// Home is the user's home folder, for custom commands and skills
	// (list_chat_commands) and Claude Code's model catalog (models.go).
	// Default os.UserHomeDir.
	Home string
	// ContextWindow gives the context window Claude Code's statusLine
	// reported for one of its sessions (by session id), 0 when none did.
	ContextWindow func(claudeSession string) uint64
	// ReaderIdle is how long a transcript stays read after its last use.
	// Default 2h.
	ReaderIdle time.Duration
}

const (
	defaultLimit = 200
	maxLimit     = 2000
	// locateEvery bounds how often a Codex agent's rollout is looked for
	// while it is not found.
	locateEvery = 2 * time.Second
)

// Service serves watch_agent_chat and read_agent_chat. Watches of one
// transcript share one Reader, so a phone and the Mac read it once; it is
// kept for a while after the last one (readerIdle).
type Service struct {
	agents Agents
	terms  Terminals
	bus    *events.Bus
	opts   Options

	mu        sync.Mutex
	readers   map[string]*shared
	overrides map[string]override
	aliases   map[string]string // setmodel.go: "<CLI version> <alias>" → the model it picked
	// Panels copied from agents' terminals (panels.go), by agent.
	panels    map[string][]*avenv1.ChatPanel
	panelRev  map[string]uint64
	panelBusy map[string]bool

	modelCache modelCache
}

type shared struct {
	r    *Reader
	refs int
	idle time.Time // when the last user released it
}

const (
	// readerIdle is how long a transcript's reader is kept once nothing
	// uses it, and maxIdleReaders how many: a chat shown again then reads
	// what was added, not the whole file. A reader holds about 20 MB for a
	// transcript of hundreds of MB.
	readerIdle     = 2 * time.Hour
	maxIdleReaders = 16
)

// New returns the service; bus gives agent changes.
func New(ags Agents, terms Terminals, bus *events.Bus, opts Options) *Service {
	if opts.Poll <= 0 {
		opts.Poll = 300 * time.Millisecond
	}
	if opts.ScreenEvery <= 0 {
		opts.ScreenEvery = time.Second
	}
	if opts.CodexRoot == "" {
		opts.CodexRoot = codexSessions()
	}
	if opts.AttachDir == "" {
		if d, err := paths.DataDir(); err == nil {
			opts.AttachDir = filepath.Join(d, "attachments")
		}
	}
	if opts.ModeStep <= 0 {
		opts.ModeStep = 400 * time.Millisecond
	}
	if opts.ReaderIdle <= 0 {
		opts.ReaderIdle = readerIdle
	}
	return &Service{agents: ags, terms: terms, bus: bus, opts: opts, readers: map[string]*shared{}, overrides: map[string]override{}, aliases: map[string]string{},
		panels: map[string][]*avenv1.ChatPanel{}, panelRev: map[string]uint64{}, panelBusy: map[string]bool{}}
}

// RunCleanup deletes attachment folders untouched for AttachMaxAge, now
// and then daily, until ctx ends.
func (s *Service) RunCleanup(ctx context.Context, log *slog.Logger) {
	clean := func() {
		if n, err := files.CleanPasteDir(s.opts.AttachDir, AttachMaxAge, time.Now()); err != nil {
			log.Warn("chat attachments cleanup", "dir", s.opts.AttachDir, "err", err)
		} else if n > 0 {
			log.Info("chat attachments cleanup", "dir", s.opts.AttachDir, "removed", n)
		}
	}
	clean()
	t := time.NewTicker(24 * time.Hour)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			clean()
		}
	}
}

// Register serves the chat calls on srv. Paired devices may use them: they
// read an agent's output and lead to input, as a paired device's terminal
// does.
func (s *Service) Register(srv *rpc.Server) {
	srv.Stream("watch_agent_chat", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		req := f.GetWatchAgentChat()
		return s.Watch(ctx, req.GetAgentId(), int(req.GetLimit()), func(c *avenv1.AgentChat) error {
			return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentChat{AgentChat: c}})
		})
	})
	srv.Unary("read_agent_chat", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetReadAgentChat()
		c, err := s.Read(ctx, req.GetAgentId(), int(req.GetBeforeIndex()), int(req.GetLimit()))
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentChat{AgentChat: c}}, nil
	})
	srv.Unary("read_chat_image", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetReadChatImage()
		img, err := s.ReadImage(ctx, req.GetAgentId(), int(req.GetIndex()), int(req.GetPart()))
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ChatImageData{ChatImageData: img}}, nil
	})
	srv.Unary("attach_chat_image", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetAttachChatImage()
		at, err := s.Attach(ctx, req.GetAgentId(), req.GetData())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ChatAttachment{ChatAttachment: at}}, nil
	})
	srv.Unary("send_agent_chat", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetSendAgentChat()
		return nil, s.Send(ctx, req.GetAgentId(), req.GetText(), req.GetAttachments())
	})
	srv.Unary("set_agent_chat_mode", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetSetAgentChatMode()
		return nil, s.SetMode(ctx, req.GetAgentId(), req.GetModel(), req.GetEffort(), req.GetPermissionMode())
	})
	s.registerCommands(srv)
	s.registerPanels(srv)
	s.registerTakeBack(srv)
}

// Supported reports whether kind's transcripts can be shown as a chat.
func Supported(kind string) bool { return kind == kindClaude || kind == kindCodex }

func (s *Service) agent(ctx context.Context, id string) (*avenv1.Agent, error) {
	if id == "" {
		return nil, rpc.InvalidArgument("agent_id is required")
	}
	a, err := s.agents.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	if !Supported(a.GetKind()) {
		return nil, rpc.FailedPrecondition("%s agents have no chat view; use the terminal", a.GetKind())
	}
	return a, nil
}

// acquire returns the shared reader of path, released with release.
func (s *Service) acquire(kind, path string) *Reader {
	s.mu.Lock()
	defer s.mu.Unlock()
	sh := s.readers[path]
	if sh == nil {
		sh = &shared{r: NewReader(kind, path)}
		s.readers[path] = sh
	}
	sh.refs++
	return sh.r
}

func (s *Service) release(path string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if sh := s.readers[path]; sh != nil {
		if sh.refs--; sh.refs <= 0 {
			sh.refs, sh.idle = 0, time.Now()
			s.dropIdleLocked()
			time.AfterFunc(s.opts.ReaderIdle+time.Second, func() {
				s.mu.Lock()
				defer s.mu.Unlock()
				s.dropIdleLocked()
			})
		}
	}
}

// dropIdleLocked forgets the readers unused for ReaderIdle, and the longest
// unused over maxIdleReaders.
func (s *Service) dropIdleLocked() {
	var idle []string
	for p, sh := range s.readers {
		if sh.refs > 0 {
			continue
		}
		if time.Since(sh.idle) >= s.opts.ReaderIdle {
			delete(s.readers, p)
			continue
		}
		idle = append(idle, p)
	}
	if len(idle) <= maxIdleReaders {
		return
	}
	slices.SortFunc(idle, func(a, b string) int { return s.readers[a].idle.Compare(s.readers[b].idle) })
	for _, p := range idle[:len(idle)-maxIdleReaders] {
		delete(s.readers, p)
	}
}

// Read answers read_agent_chat: messages before beforeIndex.
func (s *Service) Read(ctx context.Context, agentID string, beforeIndex, limit int) (*avenv1.AgentChat, error) {
	a, err := s.agent(ctx, agentID)
	if err != nil {
		return nil, err
	}
	if limit <= 0 {
		limit = defaultLimit
	}
	limit = min(limit, maxLimit)
	path := s.transcript(a, "")
	if path == "" {
		return &avenv1.AgentChat{}, nil
	}
	r := s.acquire(a.GetKind(), path)
	defer s.release(path)
	if _, err := r.Update(); err != nil {
		return nil, rpc.NotFound("transcript of agent %s cannot be read: %v", agentID, err)
	}
	return &avenv1.AgentChat{Messages: r.Before(beforeIndex, limit), Total: uint32(r.Len())}, nil
}

// transcript is the agent's transcript path: Claude Code names it in its
// hooks; a Codex rollout is looked for (known: the one found before).
func (s *Service) transcript(a *avenv1.Agent, known string) string {
	if a.GetKind() == kindCodex {
		if known != "" {
			return known
		}
		return locateCodex(s.opts.CodexRoot, a)
	}
	if p := a.GetTranscriptPath(); p != "" {
		return filepath.Clean(p)
	}
	return ""
}

// watch is one watch_agent_chat stream.
type watch struct {
	s     *Service
	a     *avenv1.Agent
	limit int
	send  func(*avenv1.AgentChat) error

	path     string
	r        *Reader
	rev, gen uint64
	located  time.Time // last Codex lookup
	started  int64     // a.StartedAtUnixMs the path was found for
	panelRev uint64    // revision of the panels last sent

	state      *avenv1.AgentChatState
	options    []*avenv1.ChatOption
	screenAt   time.Time
	optionsFor string // status detail the options were read for
	taken      takenBack
	emptyAt    time.Time // when the screen was last read for an empty input line
	empties    int       // reads in a row that showed one
}

// Watch streams agentID's chat to send until ctx is done or the agent is
// removed.
func (s *Service) Watch(ctx context.Context, agentID string, limit int, send func(*avenv1.AgentChat) error) error {
	// Subscribed before the agent is read: a change between the two (a new
	// transcript after /clear) would otherwise be missed for good.
	evs := s.bus.Subscribe(ctx)
	a, err := s.agent(ctx, agentID)
	if err != nil {
		return err
	}
	if limit <= 0 {
		limit = defaultLimit
	}
	w := &watch{s: s, a: a, limit: min(limit, maxLimit), send: send}
	defer w.close()
	if err := w.step(true); err != nil {
		return err
	}
	tick := time.NewTicker(s.opts.Poll)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case e, ok := <-evs:
			if !ok {
				// Fell behind the bus: subscribe again, then read the agent.
				if ctx.Err() != nil {
					return ctx.Err()
				}
				evs = s.bus.Subscribe(ctx)
				a, err := s.agents.Get(ctx, agentID)
				if err != nil {
					return err
				}
				w.a = a
				break
			}
			switch k := e.GetKind().(type) {
			case *avenv1.Event_AgentUpserted:
				if k.AgentUpserted.GetId() != agentID {
					continue
				}
				w.a = k.AgentUpserted
			case *avenv1.Event_AgentRemoved:
				if k.AgentRemoved == agentID {
					return nil
				}
				continue
			default:
				continue
			}
		case <-tick.C:
		}
		if err := w.step(false); err != nil {
			return err
		}
	}
}

func (w *watch) close() {
	if w.r != nil {
		w.s.release(w.path)
	}
}

// step sends what changed since the last frame (everything on the first).
func (w *watch) step(first bool) error {
	out := &avenv1.AgentChat{}
	if w.follow() {
		out.Replace = !first
	}
	if w.r != nil {
		if _, err := w.r.Update(); err == nil {
			msgs, rev, gen := w.r.Since(w.rev, w.limit)
			if gen != w.gen {
				// The gen comes with the messages: another watch of the
				// transcript may read it on at any time.
				out.Replace = out.Replace || !first
				msgs, rev, gen = w.r.Since(0, w.limit)
			}
			out.Messages, w.rev, w.gen = msgs, rev, gen
			out.Total = uint32(w.r.Len())
		}
	}
	panels, rev := w.s.panelsOf(w.a.GetId())
	if rev != w.panelRev || (first || out.Replace) && len(panels) > 0 {
		out.Panels, w.panelRev = panels, rev
	}
	st := w.stateNow()
	if first || !proto.Equal(st, w.state) {
		out.State = st
		w.state = st
	}
	if !first && !out.Replace && len(out.Messages) == 0 && out.State == nil && len(out.Panels) == 0 {
		return nil
	}
	if out.Replace {
		out.State = w.state
		if len(out.Panels) == 0 {
			out.Panels, w.panelRev = w.s.panelsOf(w.a.GetId())
		}
	}
	if out.Total == 0 && w.r != nil {
		out.Total = uint32(w.r.Len())
	}
	return w.send(out)
}

// follow points the watch at the agent's current transcript and reports
// whether it moved from one it had.
func (w *watch) follow() bool {
	known := w.path
	if w.a.GetStartedAtUnixMs() != w.started {
		known = "" // restarted: a Codex restart writes a new rollout
	}
	if w.a.GetKind() == kindCodex && known == "" {
		if time.Since(w.located) < locateEvery && w.path == "" {
			return false
		}
		w.located = time.Now()
	}
	p := w.s.transcript(w.a, known)
	if p == "" || p == w.path {
		if p != "" {
			w.started = w.a.GetStartedAtUnixMs()
		}
		return false
	}
	moved := w.r != nil
	if w.r != nil {
		w.s.release(w.path)
	}
	w.path, w.started = p, w.a.GetStartedAtUnixMs()
	w.r = w.s.acquire(w.a.GetKind(), p)
	w.rev, w.gen = 0, w.r.Gen()
	return moved
}

// stateNow is the agent's state as the chat shows it.
func (w *watch) stateNow() *avenv1.AgentChatState {
	a := w.a
	st := &avenv1.AgentChatState{
		AgentId: a.GetId(), Kind: a.GetKind(), Status: a.GetStatus(), StatusDetail: a.GetStatusDetail(),
		SessionId: a.GetSessionId(), TranscriptFound: w.r != nil, RunningSubagents: a.GetRunningSubagents(),
	}
	live := a.GetSessionId() != "" && a.GetStatus() != avenv1.AgentStatus_AGENT_STATUS_DONE && a.GetStatus() != avenv1.AgentStatus_AGENT_STATUS_ERROR
	if !live {
		st.SessionId = ""
	}
	if a.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_WORKING && w.r != nil {
		st.Step = w.r.Running()
	}
	if w.r != nil {
		m, e, p := w.r.Mode()
		st.Model, st.Effort, st.PermissionMode = w.s.mode(a.GetId(), m, e, p)
		st.ContextTokens, st.ContextWindow, st.AutocompactBuffer = w.s.context(w.r, w.path, st.Model)
	}
	st.Models = w.s.models(a.GetKind())
	st.SkipPermissionsUnavailable = a.GetKind() == kindClaude && !skipAvailable(a, st.PermissionMode)
	if live && w.s.terms != nil {
		if _, draft, err := w.s.terms.UserInput(a.GetSessionId()); err == nil {
			st.Draft = draft && !w.draftGone(a.GetSessionId())
		}
	}
	w.takenBack(st)
	if a.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT && live && w.s.terms != nil {
		// The prompt may draw after the hook: read the screen again for a
		// while, not on every tick (a render costs up to ~50ms).
		if a.GetStatusDetail() != w.optionsFor || time.Since(w.screenAt) >= w.s.opts.ScreenEvery {
			w.screenAt, w.optionsFor = time.Now(), a.GetStatusDetail()
			w.options = nil
			if sc, err := w.s.terms.Screen(a.GetSessionId(), 0); err == nil {
				for _, o := range ParseOptions(lastLines(sc.Text, 15)) {
					w.options = append(w.options, &avenv1.ChatOption{Number: uint32(o.Num), Label: o.Label, Keys: o.Keys})
				}
			}
		}
		st.Options = w.options
	} else {
		w.options, w.optionsFor = nil, ""
	}
	return st
}

// draftGone checks a pending draft against the screen: text deleted with
// Backspace, Esc or Ctrl-W leaves no trace in what was typed, and the chat
// would say for good that the terminal holds unsent text. Two reads of an
// empty input line, with nothing typed since, clear it.
func (w *watch) draftGone(session string) bool {
	if w.a.GetKind() != kindClaude || w.a.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT || time.Since(w.emptyAt) < w.s.opts.ScreenEvery {
		return false
	}
	w.emptyAt = time.Now()
	typed, _, err := w.s.terms.UserInput(session)
	if err != nil || time.Since(typed) < w.s.opts.ScreenEvery {
		w.empties = 0
		return false
	}
	sc, err := w.s.terms.Screen(session, 0)
	if err != nil || !agents.InputEmpty(sc.Text) {
		w.empties = 0
		return false
	}
	if w.empties++; w.empties < 2 {
		return false
	}
	w.empties = 0
	if at, _, err := w.s.terms.UserInput(session); err != nil || !at.Equal(typed) {
		return false
	}
	w.s.terms.ClearDraft(session)
	return true
}

const (
	// claudeAutoCompact is the window Claude Code 2.1.353 auto-compacts at
	// on a model with a larger one ("Auto-compact window: auto (400k
	// tokens)" for Opus 5.5, whose statusLine reports 1,000,000).
	claudeAutoCompact = 400_000
	// defaultWindow when nothing names one.
	defaultWindow = 200_000
	// defaultBuffer is the autocompact buffer /context showed (33k).
	defaultBuffer = 33_000
)

// context is the context in use, the size the agent compacts at and the
// buffer it keeps: Claude Code's own /context figures when the transcript
// has them, else the statusLine's window for the session, else a guess
// from the model ("[1m]" ids are the 1M window).
func (s *Service) context(r *Reader, path, model string) (used, window, buffer uint64) {
	used, window, buffer = r.Context()
	if used == 0 {
		return 0, 0, 0
	}
	if r.kind == kindCodex {
		return used, window, 0
	}
	if window == 0 && s.opts.ContextWindow != nil {
		session := strings.TrimSuffix(filepath.Base(path), filepath.Ext(path))
		window = min(s.opts.ContextWindow(session), claudeAutoCompact)
	}
	if window == 0 {
		window = defaultWindow
		if strings.Contains(model, "[1m]") {
			window = claudeAutoCompact
		}
	}
	if buffer == 0 {
		buffer = defaultBuffer
	}
	return used, window, buffer
}

// Package sessions owns PTY terminal sessions. Sessions outlive client
// connections: output is kept in a scrollback buffer so clients can
// detach and re-attach. It serves list/create/attach/write/resize/
// kill_session and publishes session events.
package sessions

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/termlog"
	"github.com/tiennt235/aven/daemon/internal/vtscreen"
)

// ErrNotFound is returned for unknown session ids.
var ErrNotFound = errors.New("session not found")

// ErrExited is returned when writing to or resizing a session whose
// process has exited.
var ErrExited = errors.New("session has exited")

// ErrUnsupported is returned by Create on platforms without PTY support.
var ErrUnsupported = errors.New("terminal sessions are not supported on Windows yet")

const (
	// DefaultScrollback is how many bytes of output a session keeps.
	DefaultScrollback = 2 << 20
	defaultCols       = 80
	defaultRows       = 24
	// maxOutput caps how many buffered chunks one Output coalesces.
	maxOutput = 64 << 10
	// inputQueue is how many pending writes a session accepts before
	// Write fails; writes are applied in order by one goroutine so a child
	// that stops reading input never blocks the caller.
	inputQueue = 1024
	// drainTimeout bounds how long output is drained after the process
	// exits, in case a background child keeps writing to the terminal.
	drainTimeout = time.Second
	// eofTimeout bounds the wait for EOF where the output ends after exit
	// (ConPTY). conhost closes the pipe once it has painted its last frame,
	// so this is reached only on a stalled console.
	eofTimeout = 5 * time.Second
)

// errReadToEOF is what Pending returns where the output reaches EOF once
// the process has exited (ConPTY): run then reads until EOF, not until the
// PTY is empty.
var errReadToEOF = errors.New("output ends at EOF")

// Locator resolves a worktree id to its directory (projects.Service).
type Locator interface {
	WorktreePath(ctx context.Context, worktreeID string) (string, error)
}

// CreateOptions describes a new session.
type CreateOptions struct {
	WorktreeID string
	// Cwd overrides the worktree directory.
	Cwd string
	// Argv empty runs the user's login shell.
	Argv []string
	// Env entries (KEY=VALUE) added on top of the daemon's environment.
	Env        []string
	Cols, Rows uint16
	Title      string
	// AgentID marks the session as an agent's terminal.
	AgentID string
	// Instant marks a host session started without a project or worktree
	// (the instant-session button). It cannot have a WorktreeID.
	Instant bool
	// ParentSessionID: the terminal that opened this one through the
	// `aven` CLI. Kept only when it is a live session in the same
	// worktree; otherwise the new session has no parent.
	ParentSessionID string
	// AutoClose: the session closes by itself after a clean exit
	// (Session.auto_close). Kept only when the session has a parent.
	AutoClose bool
	// Log keeps the session's output as plain text in the manager's log
	// directory (SetLogDir; read_session_log): terminals an agent opens.
	Log bool
}

// Output is one chunk of session output. The last value on a Watch channel
// has Exited set.
type Output struct {
	Data []byte
	// Seq of the last buffered chunk included in Data.
	Seq      uint64
	Exited   bool
	ExitCode int
}

// Manager is safe for concurrent use.
type Manager struct {
	bus *events.Bus
	loc Locator

	// Tunables, set before the first Create (tests shorten them).
	scrollback int
	killGrace  time.Duration
	// closeDelay: how long an exited session that closes by itself stays,
	// so watchers (agents, `aven terminal wait`, clients) get its exit.
	closeDelay time.Duration
	// beforeExitPublish, when set, runs on exit just before the exited
	// upsert is published (tests use it to race Forget).
	beforeExitPublish func(id string)
	// beforeEnqueue, when set, runs in Write between its checks and
	// queueing the input (tests: a Freeze in that window).
	beforeEnqueue func()
	// afterFreezeMark, when set, runs in Freeze once every live session is
	// marked frozen, before it waits for them to park (tests: a writer that
	// parks in that window).
	afterFreezeMark func()
	// onActivity, when set, is told about output or input in a worktree's
	// session (projects.Service.TouchWorktree). It must not block.
	onActivity func(worktreeID string)
	// logDir: where sessions created with Log write their output (empty:
	// none do); logMax: the size at which a log rotates.
	logDir string
	logMax int64
	// enterDelay is the pause Submit puts between text of n bytes and its
	// Enter; after waits it. Tests shorten or fake them.
	enterDelay func(n int) time.Duration
	after      func(time.Duration) <-chan time.Time

	mu       sync.Mutex
	sessions map[string]*session
	// frozen: a hand-off holds every session (handoff.go); detached: the
	// sessions now belong to the daemon that took over. Guarded by mu.
	frozen, detached bool
	// handoffFDs are the duplicates Freeze made, closed by Thaw.
	handoffFDs []int
}

// New returns a manager. Call Close on shutdown to end all sessions.
func New(bus *events.Bus, loc Locator) *Manager {
	return &Manager{
		bus:        bus,
		loc:        loc,
		scrollback: DefaultScrollback,
		killGrace:  3 * time.Second,
		closeDelay: time.Second,
		enterDelay: EnterDelay,
		after:      time.After,
		sessions:   map[string]*session{},
	}
}

type chunk struct {
	seq  uint64
	data []byte
}

type session struct {
	m     *Manager
	proc  process
	input chan []byte
	// done is closed once the process has exited and its output is drained.
	done chan struct{}
	// readDone and writeDone are closed when the reader and writeLoop end.
	readDone, writeDone chan struct{}
	// parkedR and parkedW: the reader and the writer report being parked
	// for a hand-off. wake gets an idle writeLoop to park.
	parkedR, parkedW, wake chan struct{}

	mu       sync.Mutex
	info     *avenv1.Session
	chunks   []chunk
	size     int
	lastSeq  uint64
	exited   bool
	watchers map[*watcher]struct{}
	// changed is closed (and replaced) whenever output or state changes,
	// waking watchers.
	changed chan struct{}
	// userAt: when a client (the user) last typed into the session;
	// draft: it typed text after its last Enter, so the input line may
	// hold a half-typed command (UserInput).
	userAt time.Time
	draft  bool
	// closing: CloseWhenExited asked for the session to be forgotten
	// once it has exited, whatever its exit code.
	closing bool
	// kept: KeepWhenExited asked for it to stay instead.
	kept bool

	// Hand-off (handoff.go). frozen: the reader and writer are parked and
	// run holds an exit it sees; thawed is closed when Thaw or Detach ends
	// that; detached: the session went to the daemon that took over, and
	// this copy's goroutines end without touching it.
	frozen, detached bool
	thawed           chan struct{}
	// ending: run has seen the exit and drains; such a session is not
	// frozen but waited for.
	ending bool
	// exitKnown: the process exited while frozen (or before an adopted
	// session was taken over), with exitCode; run does not wait again.
	exitKnown bool
	exitCode  int
	// held is input taken from the queue but not yet written, in order.
	// A nil entry (as in input) is Submit's pause before an Enter.
	held [][]byte

	// bracketed: the program turned bracketed paste on (DECSET 2004) and
	// has not turned it off; modeTail is the end of the last output chunk,
	// for a mode sequence split across reads.
	bracketed bool
	modeTail  []byte

	// logged: the session keeps a log (CreateOptions.Log); log writes it
	// until the session exits or is handed off.
	logged bool
	log    *termlog.Writer

	// token is AVEN_SESSION_TOKEN in the session's environment (Authenticate).
	// Empty for a session handed over from a daemon that issued none: its
	// environment cannot change, so it stays a legacy session until it ends.
	// Never logged, published or sent to a client.
	token string
}

func newSession(m *Manager, p process, info *avenv1.Session) *session {
	return &session{
		m:         m,
		proc:      p,
		input:     make(chan []byte, inputQueue),
		done:      make(chan struct{}),
		readDone:  make(chan struct{}),
		writeDone: make(chan struct{}),
		parkedR:   make(chan struct{}, 1),
		parkedW:   make(chan struct{}, 1),
		wake:      make(chan struct{}, 1),
		info:      info,
		watchers:  map[*watcher]struct{}{},
		changed:   make(chan struct{}),
	}
}

// watcher pulls output from the session buffer at its own pace, so a slow
// client never blocks the PTY reader or other clients.
type watcher struct {
	next uint64        // seq of the next chunk to deliver; guarded by session.mu
	stop chan struct{} // closed when the watcher is dropped
}

// OnActivity sets the hook told about output or input in a worktree's
// session. Call before the first Create; f must not block.
func (m *Manager) OnActivity(f func(worktreeID string)) { m.onActivity = f }

// Create starts a session.
func (m *Manager) Create(ctx context.Context, opts CreateOptions) (*avenv1.Session, error) {
	if opts.Instant && opts.WorktreeID != "" {
		return nil, rpc.InvalidArgument("an instant session cannot have a worktree")
	}
	if err := m.checkOpen(); err != nil {
		return nil, err
	}
	cwd, err := m.cwd(ctx, opts)
	if err != nil {
		return nil, err
	}
	argv := opts.Argv
	if len(argv) == 0 {
		argv = loginShell()
	}
	cols, rows := opts.Cols, opts.Rows
	if cols == 0 {
		cols = defaultCols
	}
	if rows == 0 {
		rows = defaultRows
	}
	title := opts.Title
	if title == "" {
		title = filepath.Base(argv[0])
	}
	id := ids.New("ses")
	token, err := newToken()
	if err != nil {
		return nil, err
	}
	env := sessionEnv(os.Environ(), id, token, opts.Env)

	p, err := startProcess(argv, cwd, env, cols, rows)
	if err != nil {
		if errors.Is(err, ErrUnsupported) {
			return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, "%v", err)
		}
		return nil, rpc.InvalidArgument("start %s: %v", argv[0], err)
	}

	parent := m.liveParent(opts.ParentSessionID, opts.WorktreeID)
	var lw *termlog.Writer
	if opts.Log {
		lw = m.openLog(id, nil, false)
	}
	s := newSession(m, p, &avenv1.Session{
		Id:              id,
		WorktreeId:      opts.WorktreeID,
		Cwd:             cwd,
		Argv:            slices.Clone(argv),
		Title:           title,
		Pid:             uint32(p.Pid()),
		State:           avenv1.SessionState_SESSION_STATE_RUNNING,
		Cols:            uint32(cols),
		Rows:            uint32(rows),
		CreatedAtUnixMs: time.Now().UnixMilli(),
		AgentId:         opts.AgentID,
		Instant:         opts.Instant,
		ParentSessionId: parent,
		AutoClose:       opts.AutoClose && parent != "",
	})
	s.log, s.logged = lw, lw != nil
	s.token = token
	snap := s.snapshot()
	// Insert and publish under m.mu, so a Forget of this id publishes its
	// session_removed after this upsert.
	m.mu.Lock()
	if m.frozen {
		// A hand-off began while the process started: it would not be
		// carried over.
		m.mu.Unlock()
		if lw != nil {
			_ = lw.Close()
		}
		_ = p.Signal(true)
		go func() {
			p.Wait()
			if f, ok := p.(interface{ ForgetWait() }); ok {
				f.ForgetWait()
			}
			p.Close()
		}()
		return nil, errUpgrading
	}
	m.sessions[id] = s
	m.publishUpsert(snap)
	m.mu.Unlock()

	go s.writeLoop()
	go s.run()
	return snap, nil
}

// liveParent returns id when it names a running session of worktreeID
// (not an instant one), else "".
func (m *Manager) liveParent(id, worktreeID string) string {
	if id == "" || worktreeID == "" {
		return ""
	}
	p, err := m.get(id)
	if err != nil {
		return ""
	}
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.exited || p.info.GetWorktreeId() != worktreeID {
		return ""
	}
	return id
}

// cwd picks the working directory: opts.Cwd, else the worktree, else home.
func (m *Manager) cwd(ctx context.Context, opts CreateOptions) (string, error) {
	dir := opts.Cwd
	switch {
	case dir != "":
	case opts.WorktreeID != "":
		if m.loc == nil {
			return "", rpc.NotFound("worktree %s not found", opts.WorktreeID)
		}
		p, err := m.loc.WorktreePath(ctx, opts.WorktreeID)
		if err != nil {
			var re *rpc.Error
			if errors.As(err, &re) {
				return "", re
			}
			return "", rpc.NotFound("worktree %s: %v", opts.WorktreeID, err)
		}
		dir = p
	default:
		home, err := os.UserHomeDir()
		if err != nil {
			return "", fmt.Errorf("home directory: %w", err)
		}
		dir = home
	}
	if st, err := os.Stat(dir); err != nil || !st.IsDir() {
		return "", rpc.InvalidArgument("working directory %q is not a directory", dir)
	}
	return dir, nil
}

// run reads output until the process has exited and the PTY is drained,
// then records the exit.
func (s *session) run() {
	go s.readLoop()
	readDone := s.readDone

	s.mu.Lock()
	known, code := s.exitKnown, s.exitCode
	s.mu.Unlock()
	if !known {
		code = s.proc.Wait()
	}
	// A hand-off holds the exit until it ends: the process is carried over
	// as exited (exitKnown), or Thaw lets this run go on.
	for {
		s.mu.Lock()
		if s.detached {
			s.mu.Unlock()
			return
		}
		if !s.frozen {
			s.ending = true
			s.mu.Unlock()
			break
		}
		s.exitKnown, s.exitCode = true, code
		th := s.thawed
		s.mu.Unlock()
		<-th
	}
	if f, ok := s.proc.(interface{ ForgetWait() }); ok {
		f.ForgetWait()
	}
	// On Unix the daemon holds the PTY slave open, so the reader never sees
	// EOF: drain what the process wrote, then close. A background child
	// that keeps writing is cut off after drainTimeout. ConPTY output does
	// end (Wait closed the console): read it to EOF.
	s.drain(drainTimeout, readDone)
	s.proc.Close()
	// Close wakes the reader where the PTY is pollable; elsewhere it may
	// linger, and appendOutput discards what it reads after exit.
	select {
	case <-readDone:
	case <-time.After(time.Second):
	}

	s.mu.Lock()
	s.exited = true
	s.closeLogLocked()
	s.info.State = avenv1.SessionState_SESSION_STATE_EXITED
	s.info.ExitCode = int32(code)
	s.info.EndedBy = avenv1.SessionEndReason_SESSION_END_REASON_EXITED
	if s.closing {
		s.info.EndedBy = avenv1.SessionEndReason_SESSION_END_REASON_CLOSED
	}
	s.notifyLocked()
	if s.m.beforeExitPublish != nil {
		s.m.beforeExitPublish(s.info.Id)
	}
	// Published under s.mu: a client that sees the exit (Get, Watch) can
	// count on the event already being out.
	s.m.publishUpsertIfLive(s, proto.Clone(s.info).(*avenv1.Session))
	closes := !s.kept && (s.closing || s.info.AutoClose && code == 0)
	s.mu.Unlock()
	close(s.done)
	if closes {
		s.m.forgetLater(s)
	}
}

// CloseWhenExited makes the session close by itself once it has exited,
// whatever its exit code, recorded as ended_by CLOSED: someone closes or
// stops it on purpose (the `aven` CLI, the app's Stop). It does not end
// the process; Kill does, after this. An exited session is forgotten after
// the usual delay.
func (m *Manager) CloseWhenExited(id string) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	s.closing, s.kept = true, false
	exited := s.exited
	s.mu.Unlock()
	if exited {
		m.forgetLater(s)
	}
	return nil
}

// KeepWhenExited marks the session as closed on purpose (ended_by CLOSED)
// but keeps it once it has exited, whatever its exit code and auto_close:
// another agent stopped the agent in it, and its tab stays for the user.
// A CloseWhenExited, before or after, wins.
func (m *Manager) KeepWhenExited(id string) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if !s.closing && !s.exited {
		s.closing, s.kept = true, true
	}
	return nil
}

// forgetLater forgets s after closeDelay, unless it was forgotten (or
// replaced) meanwhile. A hand-off in progress delays it.
func (m *Manager) forgetLater(s *session) {
	id := s.info.GetId()
	var try func(n int)
	try = func(n int) {
		time.AfterFunc(m.closeDelay, func() {
			m.mu.Lock()
			same := m.sessions[id] == s
			m.mu.Unlock()
			if !same {
				return
			}
			if err := m.Forget(id); errors.Is(err, errUpgrading) && n < 10 {
				try(n + 1)
			}
		})
	}
	try(0)
}

// drain waits until the PTY has no unread output, twice in a row so the
// reader has caught up, or until max has passed. Where the output ends at
// EOF, it waits for the reader to finish (readDone) instead.
func (s *session) drain(max time.Duration, readDone <-chan struct{}) {
	deadline := time.Now().Add(max)
	for empty := 0; empty < 2 && time.Now().Before(deadline); {
		n, err := s.proc.Pending()
		if errors.Is(err, errReadToEOF) {
			select {
			case <-readDone:
			case <-time.After(eofTimeout):
			}
			return
		}
		if err != nil {
			// No FIONREAD: give the reader a short grace period instead.
			time.Sleep(100 * time.Millisecond)
			return
		}
		if n == 0 {
			empty++
		} else {
			empty = 0
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func (s *session) appendOutput(data []byte) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.exited {
		return
	}
	if s.m.onActivity != nil && s.info.WorktreeId != "" {
		s.m.onActivity(s.info.WorktreeId)
	}
	if s.log != nil {
		s.log.Write(data)
	}
	s.trackModesLocked(data)
	s.lastSeq++
	s.chunks = append(s.chunks, chunk{seq: s.lastSeq, data: data})
	s.size += len(data)
	// Trim the oldest chunks, keeping at least the newest one.
	drop := 0
	for s.size > s.m.scrollback && drop < len(s.chunks)-1 {
		s.size -= len(s.chunks[drop].data)
		drop++
	}
	if drop > 0 {
		firstKept := s.chunks[drop].seq
		s.chunks = slices.Delete(s.chunks, 0, drop)
		// A watcher that has not yet taken a trimmed chunk fell behind:
		// drop it so its client re-attaches from its last seq.
		for w := range s.watchers {
			if w.next < firstKept {
				delete(s.watchers, w)
				close(w.stop)
			}
		}
	}
	s.notifyLocked()
}

func (s *session) notifyLocked() {
	close(s.changed)
	s.changed = make(chan struct{})
}

// readLoop appends PTY output to the buffer until the PTY fails or is
// closed. A hand-off interrupts it with a deadline and parks it.
func (s *session) readLoop() {
	defer close(s.readDone)
	for {
		buf := make([]byte, 32<<10)
		n, err := s.proc.Read(buf)
		if n > 0 {
			s.appendOutput(buf[:n:n])
		}
		if err == nil {
			continue
		}
		if errors.Is(err, os.ErrDeadlineExceeded) && s.park(s.parkedR) {
			continue
		}
		return
	}
}

// writeLoop applies input in order until the session ends. A hand-off
// parks it between writes (or interrupts a write the child does not read,
// keeping the rest in held).
func (s *session) writeLoop() {
	defer close(s.writeDone)
	last := 0 // bytes in the last write, for Submit's pause
	for {
		if !s.park(s.parkedW) {
			return
		}
		var b []byte
		got := false
		s.mu.Lock()
		if len(s.held) > 0 {
			b, s.held, got = s.held[0], s.held[1:], true
		}
		s.mu.Unlock()
		if !got {
			select {
			case b = <-s.input:
			case <-s.wake:
				continue
			case <-s.done:
				return
			}
			s.mu.Lock()
			frozen := s.frozen
			if frozen {
				s.held = append(s.held, b)
			}
			s.mu.Unlock()
			if frozen {
				continue
			}
		}
		if b == nil {
			// Submit's pause: the Enter that follows arrives on its own,
			// after the program has taken the text in. A hand-off cuts it
			// short (the Enter then follows the adopted text at once).
			select {
			case <-s.m.after(s.m.enterDelay(last)):
			case <-s.wake:
			case <-s.done:
				return
			}
			continue
		}
		last = len(b)
		if n, err := s.proc.Write(b); err != nil {
			if !errors.Is(err, os.ErrDeadlineExceeded) {
				return
			}
			s.mu.Lock()
			s.held = append([][]byte{b[n:]}, s.held...)
			s.mu.Unlock()
		}
	}
}

func (s *session) snapshot() *avenv1.Session {
	s.mu.Lock()
	defer s.mu.Unlock()
	return proto.Clone(s.info).(*avenv1.Session)
}

func (m *Manager) get(id string) (*session, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	s, ok := m.sessions[id]
	if !ok {
		return nil, ErrNotFound
	}
	return s, nil
}

func (m *Manager) publishUpsert(snap *avenv1.Session) {
	m.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_SessionUpserted{SessionUpserted: snap}})
}

// publishUpsertIfLive publishes snap unless s was forgotten. The check and
// the publish share m.mu with Forget's delete, so no upsert for an id can
// follow its session_removed (a client would re-add the forgotten row).
// Callers hold s.mu, so upserts of one session go out in the order they
// were taken. Lock order: s.mu, then m.mu, then the bus's own lock; Publish
// never blocks and never takes m.mu.
func (m *Manager) publishUpsertIfLive(s *session, snap *avenv1.Session) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.sessions[snap.Id] == s {
		m.publishUpsert(snap)
	}
}

// Get returns a snapshot of a session.
func (m *Manager) Get(id string) (*avenv1.Session, error) {
	s, err := m.get(id)
	if err != nil {
		return nil, err
	}
	return s.snapshot(), nil
}

// List returns sessions, all of them when worktreeID is empty, oldest first.
func (m *Manager) List(worktreeID string) []*avenv1.Session {
	return m.ListFiltered(worktreeID, false)
}

// ListFiltered is List, keeping only instant sessions when instantOnly is set.
func (m *Manager) ListFiltered(worktreeID string, instantOnly bool) []*avenv1.Session {
	m.mu.Lock()
	all := make([]*session, 0, len(m.sessions))
	for _, s := range m.sessions {
		all = append(all, s)
	}
	m.mu.Unlock()
	out := make([]*avenv1.Session, 0, len(all))
	for _, s := range all {
		snap := s.snapshot()
		if (worktreeID == "" || snap.WorktreeId == worktreeID) && (!instantOnly || snap.Instant) {
			out = append(out, snap)
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].CreatedAtUnixMs != out[j].CreatedAtUnixMs {
			return out[i].CreatedAtUnixMs < out[j].CreatedAtUnixMs
		}
		return out[i].Id < out[j].Id
	})
	return out
}

// Write queues input for the session's PTY. Writes are applied in call
// order; Write fails if the process exited or too much input is pending.
func (m *Manager) Write(id string, data []byte) error {
	if len(data) == 0 {
		// Checked as any write, nothing queued: nil is Submit's pause.
		return m.enqueue(id)
	}
	return m.enqueue(id, slices.Clone(data))
}

// Submit types text into the session and presses Enter: the text is one
// write, then, after a pause (EnterDelay), "\r" is a write of its own.
// Agent TUIs (Claude Code, Codex, Gemini CLI) take a burst of input that
// is long or spans lines as a paste and fold a CR arriving with it into
// the paste; the message then sits in the prompt unsent. When the program
// turned bracketed paste on and the text holds no escape, the text goes
// inside paste markers, so its newlines are text and the paste's end is
// unambiguous. Later input waits behind the Enter. Empty text: Enter alone.
func (m *Manager) Submit(id string, text []byte) error {
	if len(text) == 0 {
		return m.enqueue(id, []byte("\r"))
	}
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	wrap := s.bracketed && !bytes.ContainsRune(text, 0x1b)
	s.mu.Unlock()
	b := slices.Clone(text)
	if wrap {
		b = slices.Concat([]byte(pasteStart), text, []byte(pasteEnd))
	}
	// nil is the writeLoop's pause.
	return m.enqueue(id, b, nil, []byte("\r"))
}

// SubmitPastes pastes each of pastes (image paths) into the program, each
// as its own bracketed paste followed by Submit's pause, then submits text
// as Submit does (with no text, Enter alone after the last pause). The
// paths are always bracketed: Claude Code and Codex take a pasted path to
// an image file as an image ("[Image #1]") only from a paste.
func (m *Manager) SubmitPastes(id string, pastes []string, text []byte) error {
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	wrap := s.bracketed && !bytes.ContainsRune(text, 0x1b)
	s.mu.Unlock()
	if err := m.enqueue(id, pasteItems(pastes, text, wrap)...); err != nil {
		return err
	}
	m.noteUser(id, append(slices.Clone(text), '\r'))
	return nil
}

// pasteItems are SubmitPastes' writes; nil is the writeLoop's pause.
func pasteItems(pastes []string, text []byte, wrapText bool) [][]byte {
	var items [][]byte
	for _, p := range pastes {
		items = append(items, []byte(pasteStart+p+pasteEnd), nil)
	}
	if len(text) > 0 {
		b := slices.Clone(text)
		if wrapText {
			b = slices.Concat([]byte(pasteStart), text, []byte(pasteEnd))
		}
		items = append(items, b, nil)
	}
	return append(items, []byte("\r"))
}

// Bracketed-paste markers (xterm), and the private modes that turn it on
// and off.
const (
	pasteStart = "\x1b[200~"
	pasteEnd   = "\x1b[201~"
	pasteOn    = "\x1b[?2004h"
	pasteOff   = "\x1b[?2004l"
)

// EnterDelay is the pause Submit puts between n bytes of text and Enter.
// Claude Code gathers input that looks like a paste (bracketed, or a read
// longer than a typed key) and keeps adding what arrives within ~100 ms
// of the last chunk; Codex's paste-burst detection and Gemini CLI wait
// less. 250 ms leaves margin over that, plus time for the program to read
// a long text (Linux PTYs pass 4 KiB per read): 50 ms per further KiB, at
// most 1 s.
func EnterDelay(n int) time.Duration {
	d := 250*time.Millisecond + time.Duration(n/1024)*50*time.Millisecond
	return min(d, time.Second)
}

// enqueue queues items in order, all or none.
func (m *Manager) enqueue(id string, items ...[]byte) error {
	if err := m.checkOpen(); err != nil {
		return err
	}
	s, err := m.get(id)
	if err != nil {
		return err
	}
	// Check the flag watchers read, so a client that saw the exit frame
	// always gets ErrExited. Freeze drains s.input under s.mu once it set
	// s.frozen: checking and queueing under the same lock means input is
	// either drained into the hand-off or refused, never left behind.
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.exited {
		return ErrExited
	}
	if s.frozen {
		return errUpgrading
	}
	if m.beforeEnqueue != nil {
		m.beforeEnqueue()
	}
	// Input in a worktree's session is activity there (a leaf lock).
	if m.onActivity != nil && s.info.WorktreeId != "" {
		m.onActivity(s.info.WorktreeId)
	}
	// Only enqueue sends on s.input, under s.mu: the room checked is
	// there when the items go in.
	if cap(s.input)-len(s.input) < len(items) {
		return errors.New("session input queue is full")
	}
	for _, b := range items {
		s.input <- b
	}
	return nil
}

// trackModesLocked follows the program turning bracketed paste on and
// off; the last sequence in the output wins.
func (s *session) trackModesLocked(data []byte) {
	buf := data
	if len(s.modeTail) > 0 {
		buf = slices.Concat(s.modeTail, data)
	}
	on, off := bytes.LastIndex(buf, []byte(pasteOn)), bytes.LastIndex(buf, []byte(pasteOff))
	if on >= 0 || off >= 0 {
		s.bracketed = on > off
	}
	keep := min(len(buf), len(pasteOn)-1)
	s.modeTail = append(s.modeTail[:0], buf[len(buf)-keep:]...)
}

// Resize changes the PTY size.
func (m *Manager) Resize(id string, cols, rows uint16) error {
	if cols == 0 || rows == 0 {
		return rpc.InvalidArgument("terminal size must be at least 1x1")
	}
	if err := m.checkOpen(); err != nil {
		return err
	}
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.mu.Lock()
	if s.exited {
		s.mu.Unlock()
		return ErrExited
	}
	if err := s.proc.Resize(cols, rows); err != nil {
		s.mu.Unlock()
		return err
	}
	s.info.Cols, s.info.Rows = uint32(cols), uint32(rows)
	m.publishUpsertIfLive(s, proto.Clone(s.info).(*avenv1.Session))
	s.mu.Unlock()
	return nil
}

// Kill signals the session's process group (SIGHUP, then SIGKILL after a
// grace period). Killing an exited session does nothing.
func (m *Manager) Kill(id string) error {
	if err := m.checkOpen(); err != nil {
		return err
	}
	s, err := m.get(id)
	if err != nil {
		return err
	}
	s.kill(m.killGrace)
	return nil
}

func (s *session) kill(grace time.Duration) {
	select {
	case <-s.done:
		return
	default:
	}
	_ = s.proc.Signal(false)
	go func() {
		select {
		case <-s.done:
		case <-time.After(grace):
			_ = s.proc.Signal(true)
		}
	}()
}

// Forget removes a session and its scrollback, killing it first if it is
// still running, and publishes session_removed. Watchers are dropped.
func (m *Manager) Forget(id string) error {
	m.mu.Lock()
	if m.frozen {
		m.mu.Unlock()
		return errUpgrading
	}
	s, ok := m.sessions[id]
	delete(m.sessions, id)
	m.mu.Unlock()
	if !ok {
		return ErrNotFound
	}
	s.kill(m.killGrace)
	s.mu.Lock()
	for w := range s.watchers {
		delete(s.watchers, w)
		close(w.stop)
	}
	s.mu.Unlock()
	// Last event for this id: every upsert checks liveness under m.mu, and
	// the delete above has made the session not live.
	m.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_SessionRemoved{SessionRemoved: id}})
	return nil
}

// Wait blocks until the session's process has exited and its output is
// drained, then returns its exit code. A session forgotten first is not
// found.
func (m *Manager) Wait(ctx context.Context, id string) (int, error) {
	s, err := m.get(id)
	if err != nil {
		return 0, err
	}
	select {
	case <-s.done:
	case <-ctx.Done():
		return 0, ctx.Err()
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return int(s.info.ExitCode), nil
}

// Watch streams output after afterSeq (0 = whole scrollback, then live)
// until the session exits or ctx is done; the channel is then closed. If
// afterSeq is older than the buffer, replay starts at the oldest kept
// chunk. A watcher that falls behind the buffer is dropped: its channel
// closes without an Exited value, and the caller should watch again from
// the last Seq it received.
func (m *Manager) Watch(ctx context.Context, id string, afterSeq uint64) (<-chan Output, error) {
	s, err := m.get(id)
	if err != nil {
		return nil, err
	}
	w := &watcher{stop: make(chan struct{})}
	s.mu.Lock()
	w.next = afterSeq + 1
	if len(s.chunks) > 0 && w.next < s.chunks[0].seq {
		w.next = s.chunks[0].seq
	}
	s.watchers[w] = struct{}{}
	s.mu.Unlock()

	// Little buffering: the watcher pulls from the scrollback on demand, so a
	// client that stops reading holds back at most two Outputs.
	out := make(chan Output, 1)
	go s.serveWatcher(ctx, w, out)
	return out, nil
}

func (s *session) serveWatcher(ctx context.Context, w *watcher, out chan<- Output) {
	defer close(out)
	defer func() {
		s.mu.Lock()
		delete(s.watchers, w)
		s.mu.Unlock()
	}()
	send := func(o Output) bool {
		select {
		case out <- o:
			return true
		case <-ctx.Done():
		case <-w.stop:
		}
		return false
	}
	for {
		s.mu.Lock()
		select {
		case <-w.stop:
			s.mu.Unlock()
			return
		default:
		}
		o := s.collectLocked(w)
		exited, code, wake := s.exited, int(s.info.ExitCode), s.changed
		s.mu.Unlock()

		switch {
		case len(o.Data) > 0:
			if !send(o) {
				return
			}
		case exited:
			send(Output{Seq: o.Seq, Exited: true, ExitCode: code})
			return
		default:
			select {
			case <-wake:
			case <-ctx.Done():
				return
			case <-w.stop:
				return
			}
		}
	}
}

// collectLocked takes the buffered chunks from w.next on, up to maxOutput
// bytes, and advances w.next. Seq is the session's last seq when nothing
// is pending.
func (s *session) collectLocked(w *watcher) Output {
	i := sort.Search(len(s.chunks), func(i int) bool { return s.chunks[i].seq >= w.next })
	if i == len(s.chunks) {
		return Output{Seq: s.lastSeq}
	}
	first := s.chunks[i]
	if len(first.data) >= maxOutput || i == len(s.chunks)-1 {
		w.next = first.seq + 1
		return Output{Data: first.data, Seq: first.seq}
	}
	var data []byte
	var last uint64
	for ; i < len(s.chunks) && len(data)+len(s.chunks[i].data) <= maxOutput; i++ {
		data = append(data, s.chunks[i].data...)
		last = s.chunks[i].seq
	}
	w.next = last + 1
	return Output{Data: data, Seq: last}
}

// MaxTail caps Tail's maxBytes.
const MaxTail = 256 << 10

// Tail returns the newest buffered output, at most maxBytes (0 or more
// than MaxTail means MaxTail), with the session's last seq and exit state.
// It may start in the middle of a UTF-8 sequence or escape sequence.
func (m *Manager) Tail(id string, maxBytes int) (Output, error) {
	s, err := m.get(id)
	if err != nil {
		return Output{}, err
	}
	if maxBytes <= 0 || maxBytes > MaxTail {
		maxBytes = MaxTail
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	i, n := len(s.chunks), 0
	for i > 0 && n < maxBytes {
		i--
		n += len(s.chunks[i].data)
	}
	data := make([]byte, 0, n)
	for _, c := range s.chunks[i:] {
		data = append(data, c.data...)
	}
	if len(data) > maxBytes {
		data = data[len(data)-maxBytes:]
	}
	return Output{Data: data, Seq: s.lastSeq, Exited: s.exited, ExitCode: int(s.info.ExitCode)}, nil
}

// ScreenReplay caps the buffered output Screen replays: the newest bytes,
// enough for any program's last full redraw (a replay of 1 MiB of
// escape-heavy TUI output takes about 50ms).
const ScreenReplay = 1 << 20

// Screen is the session's output as a user sees it: its buffered output
// replayed through a terminal emulator of the session's current size (see
// vtscreen.Render), with up to scrollback lines above the screen.
func (m *Manager) Screen(id string, scrollback int) (Screen, error) {
	s, err := m.get(id)
	if err != nil {
		return Screen{}, err
	}
	s.mu.Lock()
	i, n := len(s.chunks), 0
	for i > 0 && n < ScreenReplay {
		i--
		n += len(s.chunks[i].data)
	}
	data := make([]byte, 0, n)
	for _, c := range s.chunks[i:] {
		data = append(data, c.data...)
	}
	// From the start: no output yet, or none trimmed from the buffer
	// (seqs start at 1) and none cut here.
	fromStart := len(s.chunks) == 0 || i == 0 && s.chunks[0].seq == 1 && n <= ScreenReplay
	if n > ScreenReplay {
		data = data[n-ScreenReplay:]
	}
	cols, rows := int(s.info.Cols), int(s.info.Rows)
	out := Screen{Seq: s.lastSeq, Exited: s.exited, ExitCode: int(s.info.ExitCode)}
	s.mu.Unlock()

	r := vtscreen.Render(data, cols, rows, scrollback, fromStart)
	out.Text, out.AltScreen = r.Text, r.AltScreen
	return out, nil
}

// Screen is Manager.Screen's answer.
type Screen struct {
	Text      string
	AltScreen bool
	Seq       uint64
	Exited    bool
	ExitCode  int
}

// Close kills every session and waits briefly for them to exit. After a
// hand-off (or during one) it does nothing: the sessions live on.
func (m *Manager) Close() {
	m.mu.Lock()
	if m.frozen {
		m.mu.Unlock()
		return
	}
	all := make([]*session, 0, len(m.sessions))
	for _, s := range m.sessions {
		all = append(all, s)
	}
	m.mu.Unlock()
	// Shutdown should be quick: SIGKILL follows SIGHUP after one second.
	for _, s := range all {
		s.kill(time.Second)
	}
	deadline := time.After(2 * time.Second)
	for _, s := range all {
		select {
		case <-s.done:
		case <-deadline:
			return
		}
	}
}

// process is a child running on a PTY (pty_unix.go).
type process interface {
	Read(p []byte) (int, error)
	Write(p []byte) (int, error)
	Resize(cols, rows uint16) error
	// Signal sends SIGHUP (or SIGKILL when kill is set) to the process group.
	Signal(kill bool) error
	// Wait returns the exit code; signal deaths give 128+signal.
	Wait() int
	// Pending returns how many output bytes wait to be read, or
	// errReadToEOF where the output ends at EOF after exit.
	Pending() (int, error)
	Pid() int
	Close() error
}

// UserInput reports when the user last typed into the session (zero if
// never) and whether a draft may be pending: text typed after the last
// Enter, Ctrl-C or Ctrl-U. Typing for the user (orchestration notices)
// waits while either says the user is at the prompt.
func (m *Manager) UserInput(id string) (at time.Time, draft bool, err error) {
	s, err := m.get(id)
	if err != nil {
		return time.Time{}, false, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.userAt, s.draft, nil
}

// MarkDraft records that the session's input line holds text Aven did not
// see typed: a message Claude Code put back there (UserInput).
func (m *Manager) MarkDraft(id string) {
	s, err := m.get(id)
	if err != nil {
		return
	}
	s.mu.Lock()
	s.draft = true
	s.mu.Unlock()
}

// ClearDraft records that the session's input line is empty again, cleared
// with keys that do not say so (Claude Code's Esc Esc).
func (m *Manager) ClearDraft(id string) {
	s, err := m.get(id)
	if err != nil {
		return
	}
	s.mu.Lock()
	s.draft = false
	s.mu.Unlock()
}

// WriteUser is Write for input a client typed: it also records it for
// UserInput. Escape sequences alone (focus reports, arrows, mouse) do not
// count as typing.
func (m *Manager) WriteUser(id string, data []byte) error {
	if err := m.Write(id, data); err != nil {
		return err
	}
	m.noteUser(id, data)
	return nil
}

// SubmitUser is Submit for text a client sent: it also records it for
// UserInput.
func (m *Manager) SubmitUser(id string, text []byte) error {
	if err := m.Submit(id, text); err != nil {
		return err
	}
	m.noteUser(id, append(slices.Clone(text), '\r'))
	return nil
}

func (m *Manager) noteUser(id string, data []byte) {
	text := escapeRE.ReplaceAll(data, nil)
	if len(text) == 0 {
		return
	}
	s, err := m.get(id)
	if err != nil {
		return
	}
	s.mu.Lock()
	s.userAt = time.Now()
	s.draft = draftAfter(s.draft, text)
	s.mu.Unlock()
}

// escapeRE matches what a terminal sends that is not typing: CSI and SS3
// keys, OSC replies, and DCS, APC, PM and SOS strings, such as xterm.js's
// answer to Claude Code's version query (ESC [>0q gets ESC P >|xterm.js(…)
// ESC \), whose body would otherwise count as typed text.
var escapeRE = regexp.MustCompile(`\x1b(\[[0-9;?<=>!]*[ -/]*[@-~]|O.|\][^\x07\x1b]*(\x07|\x1b\\)|[P_^X][^\x1b]*(\x1b\\)?|.)?`)

// draftAfter: whether the input line holds text after text was typed on
// top of a line that did (was).
func draftAfter(was bool, text []byte) bool {
	for _, b := range text {
		switch {
		case b == '\r' || b == '\n' || b == 0x03 || b == 0x15: // Enter, Ctrl-C, Ctrl-U
			was = false
		case b >= 0x20 && b != 0x7f:
			was = true
		}
	}
	return was
}

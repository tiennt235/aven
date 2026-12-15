package sessions

import (
	"errors"
	"fmt"
	"slices"
	"sort"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// A hand-off (upgrade_daemon) moves every session to a newer avend that
// replaces this process by exec, without stopping the children:
//
//  1. Freeze parks each live session's reader and writer (a past deadline
//     on the PTY master interrupts a pending read or write), holds an exit
//     its run sees, and snapshots buffers, sequence numbers and queued
//     input, with duplicates of the PTY descriptors (close-on-exec until
//     the exec itself).
//  2. Thaw undoes that if the hand-off fails before exec: the session
//     goes on as if nothing happened.
//  3. Detach commits: this copy's goroutines end and its own descriptors
//     close; the duplicates now belong to the state handed over.
//  4. Adopt, in the new image, rebuilds the sessions from the state.

// errUpgrading refuses changes while a hand-off holds the sessions.
var errUpgrading = rpc.FailedPrecondition("the background service is being upgraded; try again in a moment")

// HandoffSession is one session in a hand-off state.
type HandoffSession struct {
	// Info is the avenv1.Session, protobuf-encoded.
	Info    []byte         `json:"info"`
	Chunks  []HandoffChunk `json:"chunks,omitempty"`
	LastSeq uint64         `json:"last_seq"`
	// Exited: the session ended and was recorded; no process, no fds.
	Exited bool `json:"exited,omitempty"`
	// ExitKnown: the process exited during the hand-off, with ExitCode;
	// its output is still to be drained.
	ExitKnown bool `json:"exit_known,omitempty"`
	ExitCode  int  `json:"exit_code,omitempty"`
	Pid       int  `json:"pid,omitempty"`
	// PTY master and the daemon's slave copy; -1 when none.
	PTYMaster int `json:"pty_master"`
	PTYSlave  int `json:"pty_slave"`
	// Input queued but not yet written, in order. A null entry is a
	// Submit's pause before its Enter.
	Input [][]byte `json:"input,omitempty"`
	// Bracketed: the program turned bracketed paste on (Submit wraps text
	// in paste markers then).
	Bracketed bool `json:"bracketed,omitempty"`
	// When the user last typed and whether a draft may be pending
	// (UserInput), so notices still wait for a half-typed line.
	UserAtUnixMs int64 `json:"user_at_unix_ms,omitempty"`
	Draft        bool  `json:"draft,omitempty"`
	// Logged: the session keeps a log (sessions.CreateOptions.Log). A
	// running one goes on appending to it, starting with LogLine, the line
	// the old daemon held unwritten, and LogCR (a carriage return will
	// start that line over).
	Logged  bool   `json:"logged,omitempty"`
	LogLine []byte `json:"log_line,omitempty"`
	LogCR   bool   `json:"log_cr,omitempty"`
	// Token is the session's AVEN_SESSION_TOKEN (Authenticate); empty for a
	// session that has none (a daemon before tokens handed it over). The
	// state file is 0600 and read once, like the scrollback it holds.
	Token string `json:"token,omitempty"`
}

// HandoffChunk is one buffered output chunk.
type HandoffChunk struct {
	Seq  uint64 `json:"seq"`
	Data []byte `json:"data"`
}

// handoffProcess is a process whose PTY can be handed over (Unix).
type handoffProcess interface {
	SetDeadline(t time.Time) error
	DupFDs() (ptmx, tty int, err error)
}

// FDs lists the descriptors a hand-off state keeps open.
func FDs(list []HandoffSession) []int {
	var fds []int
	for _, h := range list {
		for _, fd := range []int{h.PTYMaster, h.PTYSlave} {
			if fd >= 0 {
				fds = append(fds, fd)
			}
		}
	}
	return fds
}

func (m *Manager) checkOpen() error {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.frozen {
		return errUpgrading
	}
	return nil
}

// Live counts sessions whose process still runs.
func (m *Manager) Live() int {
	n := 0
	for _, s := range m.List("") {
		if s.State == avenv1.SessionState_SESSION_STATE_RUNNING {
			n++
		}
	}
	return n
}

// Freeze holds every session for a hand-off and returns their state; the
// manager refuses changes (create, input, resize, kill) until Thaw. It
// fails, thawed again, when a session does not park within timeout or a
// descriptor cannot be duplicated.
func (m *Manager) Freeze(timeout time.Duration) ([]HandoffSession, error) {
	m.mu.Lock()
	if m.frozen {
		m.mu.Unlock()
		return nil, errors.New("a hand-off is already in progress")
	}
	m.frozen = true
	all := make([]*session, 0, len(m.sessions))
	for _, s := range m.sessions {
		all = append(all, s)
	}
	m.mu.Unlock()
	deadline := time.After(timeout)

	var live, ending []*session
	var unsupported error
	for _, s := range all {
		s.mu.Lock()
		switch {
		case s.exited:
		case s.ending:
			ending = append(ending, s)
		default:
			if _, ok := s.proc.(handoffProcess); !ok {
				unsupported = ErrUnsupported
				break
			}
			// A park left over from an earlier, failed hand-off is drained
			// in the same lock that marks the session: park reports under
			// s.mu, so whatever is on parkedR and parkedW after this is a
			// park for this hand-off, and Freeze must not throw it away.
			for _, c := range []chan struct{}{s.parkedR, s.parkedW} {
				select {
				case <-c:
				default:
				}
			}
			s.frozen, s.thawed = true, make(chan struct{})
			live = append(live, s)
		}
		s.mu.Unlock()
	}
	if unsupported != nil {
		m.Thaw()
		return nil, unsupported
	}
	// A session whose process just exited finishes recording that first.
	for _, s := range ending {
		select {
		case <-s.done:
		case <-deadline:
			m.Thaw()
			return nil, fmt.Errorf("terminal %s did not finish exiting", s.info.Id)
		}
	}
	if m.afterFreezeMark != nil {
		m.afterFreezeMark()
	}
	for _, s := range live {
		_ = s.proc.(handoffProcess).SetDeadline(time.Unix(1, 0))
		select {
		case s.wake <- struct{}{}:
		default:
		}
	}
	for _, s := range live {
		for _, w := range [][2]chan struct{}{{s.parkedR, s.readDone}, {s.parkedW, s.writeDone}} {
			select {
			case <-w[0]:
			case <-w[1]:
			case <-deadline:
				m.Thaw()
				return nil, fmt.Errorf("terminal %s did not pause", s.info.Id)
			}
		}
	}

	out := make([]HandoffSession, 0, len(all))
	var fds []int
	fail := func(err error) ([]HandoffSession, error) {
		m.mu.Lock()
		m.handoffFDs = append(m.handoffFDs, fds...)
		m.mu.Unlock()
		m.Thaw()
		return nil, err
	}
	for _, s := range all {
		s.mu.Lock()
		h := HandoffSession{LastSeq: s.lastSeq, PTYMaster: -1, PTYSlave: -1, Exited: s.exited, Draft: s.draft, Logged: s.logged, Bracketed: s.bracketed, Token: s.token}
		if s.log != nil {
			h.LogLine, h.LogCR = s.log.Pending()
		}
		if !s.userAt.IsZero() {
			h.UserAtUnixMs = s.userAt.UnixMilli()
		}
		info, err := proto.Marshal(s.info)
		if err != nil {
			s.mu.Unlock()
			return fail(err)
		}
		h.Info = info
		h.Chunks = make([]HandoffChunk, len(s.chunks))
		for i, c := range s.chunks {
			h.Chunks[i] = HandoffChunk{Seq: c.seq, Data: c.data}
		}
		if s.frozen {
		queued:
			for {
				select {
				case b := <-s.input:
					s.held = append(s.held, b)
				default:
					break queued
				}
			}
			h.Input = slices.Clone(s.held)
			h.ExitKnown, h.ExitCode = s.exitKnown, s.exitCode
			h.Pid = s.proc.Pid()
			ptmx, tty, err := s.proc.(handoffProcess).DupFDs()
			if err != nil {
				s.mu.Unlock()
				return fail(fmt.Errorf("terminal %s: %w", s.info.Id, err))
			}
			fds = append(fds, ptmx, tty)
			h.PTYMaster, h.PTYSlave = ptmx, tty
		}
		s.mu.Unlock()
		out = append(out, h)
	}
	m.mu.Lock()
	m.handoffFDs = fds
	m.mu.Unlock()
	return out, nil
}

// Thaw ends a hand-off that did not happen: the duplicates close, and the
// sessions read, write and exit again.
func (m *Manager) Thaw() {
	m.mu.Lock()
	if !m.frozen || m.detached {
		m.mu.Unlock()
		return
	}
	m.frozen = false
	fds := m.handoffFDs
	m.handoffFDs = nil
	all := make([]*session, 0, len(m.sessions))
	for _, s := range m.sessions {
		all = append(all, s)
	}
	m.mu.Unlock()
	for _, fd := range fds {
		closeFD(fd)
	}
	for _, s := range all {
		s.mu.Lock()
		if s.frozen {
			_ = s.proc.(handoffProcess).SetDeadline(time.Time{})
			s.frozen = false
			close(s.thawed)
		}
		s.mu.Unlock()
	}
}

// Detach commits a hand-off: the frozen sessions' goroutines end and their
// descriptors here close (the duplicates in the state stay open). The
// manager stays frozen: Close does nothing.
func (m *Manager) Detach() {
	m.mu.Lock()
	if !m.frozen || m.detached {
		m.mu.Unlock()
		return
	}
	m.detached = true
	m.handoffFDs = nil
	all := make([]*session, 0, len(m.sessions))
	for _, s := range m.sessions {
		all = append(all, s)
	}
	m.mu.Unlock()
	for _, s := range all {
		s.mu.Lock()
		frozen := s.frozen
		if frozen {
			s.detached = true
			close(s.thawed)
			for w := range s.watchers {
				delete(s.watchers, w)
				close(w.stop)
			}
		}
		s.mu.Unlock()
		if frozen {
			<-s.readDone
			<-s.writeDone
			s.proc.Close()
			// The next daemon appends to the log, from the line it was given.
			s.mu.Lock()
			if s.log != nil {
				s.log.Abandon()
				s.log = nil
			}
			s.mu.Unlock()
		}
	}
}

// Adopt rebuilds sessions from a hand-off state, taking over their
// processes and descriptors. A session that cannot be taken over is kept
// as exited (its scrollback stays readable) and named in the returned
// list of what was lost. Call it before serving.
func (m *Manager) Adopt(list []HandoffSession) (lost []string) {
	for _, h := range list {
		info := &avenv1.Session{}
		if err := proto.Unmarshal(h.Info, info); err != nil || info.Id == "" {
			lost = append(lost, "a terminal whose state could not be read")
			closeFD(h.PTYMaster)
			closeFD(h.PTYSlave)
			continue
		}
		s := newSession(m, nil, info)
		if h.UserAtUnixMs != 0 {
			s.userAt = time.UnixMilli(h.UserAtUnixMs)
		}
		s.draft = h.Draft
		s.logged = h.Logged
		s.token = h.Token
		for _, c := range h.Chunks {
			s.chunks = append(s.chunks, chunk{seq: c.Seq, data: c.Data})
			s.size += len(c.Data)
		}
		sort.Slice(s.chunks, func(i, j int) bool { return s.chunks[i].seq < s.chunks[j].seq })
		s.lastSeq = h.LastSeq
		if n := len(s.chunks); n > 0 && s.chunks[n-1].seq > s.lastSeq {
			s.lastSeq = s.chunks[n-1].seq
		}
		var p process
		var err error
		if !h.Exited {
			p, err = adoptProcess(h.Pid, h.PTYMaster, h.PTYSlave)
			if err != nil {
				lost = append(lost, fmt.Sprintf("terminal %q: %v", info.Title, err))
				closeFD(h.PTYMaster)
				closeFD(h.PTYSlave)
				info.ExitCode = -1
			}
		}
		if p == nil {
			s.exited = true
			info.State = avenv1.SessionState_SESSION_STATE_EXITED
			close(s.done)
			close(s.readDone)
			close(s.writeDone)
		} else {
			s.proc = p
			if h.Logged {
				s.log = m.openLog(info.Id, h.LogLine, h.LogCR)
			}
			s.held = h.Input
			s.bracketed = h.Bracketed
			s.exitKnown, s.exitCode = h.ExitKnown, h.ExitCode
			info.State = avenv1.SessionState_SESSION_STATE_RUNNING
		}
		m.mu.Lock()
		m.sessions[info.Id] = s
		m.mu.Unlock()
		if p != nil {
			go s.writeLoop()
			go s.run()
		}
	}
	return lost
}

// park holds the reader or the writer while the session is frozen,
// reporting it on parked. It returns false once the session was handed
// off, and the caller ends.
func (s *session) park(parked chan struct{}) bool {
	s.mu.Lock()
	if !s.frozen {
		s.mu.Unlock()
		return true
	}
	th := s.thawed
	// Report under s.mu: Freeze drains stale reports in the lock that
	// marks the session frozen, so this one is never taken for stale.
	select {
	case parked <- struct{}{}:
	default:
	}
	s.mu.Unlock()
	<-th
	s.mu.Lock()
	defer s.mu.Unlock()
	return !s.detached
}

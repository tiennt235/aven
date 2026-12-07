// Package sessions owns PTY terminal sessions. Sessions outlive client
// connections: output is kept in a scrollback buffer so clients can
// detach and re-attach. It serves list/create/attach/write/resize/
// kill_session and publishes session events.
//
// STUB: the M1 sessions worker implements this package. The exported API
// below is the contract the agents package and cmd/avend rely on; keep it.
package sessions

import (
	"context"
	"errors"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// ErrNotFound is returned for unknown session ids.
var ErrNotFound = errors.New("session not found")

var errUnimplemented = errors.New("sessions: not implemented yet")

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
}

// Output is one chunk of session output. The last value on a Watch channel
// has Exited set.
type Output struct {
	Data     []byte
	Seq      uint64
	Exited   bool
	ExitCode int
}

// Manager is safe for concurrent use.
type Manager struct {
	bus *events.Bus
	loc Locator
}

// New returns a manager. Call Close on shutdown to end all sessions.
func New(bus *events.Bus, loc Locator) *Manager {
	return &Manager{bus: bus, loc: loc}
}

// Register serves the session calls on s.
func (m *Manager) Register(srv *rpc.Server) {}

// Create starts a session.
func (m *Manager) Create(ctx context.Context, opts CreateOptions) (*avenv1.Session, error) {
	return nil, errUnimplemented
}

// Get returns a snapshot of a session.
func (m *Manager) Get(id string) (*avenv1.Session, error) { return nil, ErrNotFound }

// List returns sessions, all of them when worktreeID is empty.
func (m *Manager) List(worktreeID string) []*avenv1.Session { return nil }

// Write sends input to the session's PTY.
func (m *Manager) Write(id string, data []byte) error { return ErrNotFound }

// Resize changes the PTY size.
func (m *Manager) Resize(id string, cols, rows uint16) error { return ErrNotFound }

// Kill signals the session's process group (SIGHUP, then SIGKILL after a
// grace period).
func (m *Manager) Kill(id string) error { return ErrNotFound }

// Watch streams output after afterSeq (0 = whole scrollback, then live)
// until the session exits or ctx is done; the channel is then closed.
func (m *Manager) Watch(ctx context.Context, id string, afterSeq uint64) (<-chan Output, error) {
	return nil, ErrNotFound
}

// Close kills every session.
func (m *Manager) Close() {}

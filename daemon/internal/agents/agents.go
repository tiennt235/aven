// Package agents runs coding-agent CLIs (Claude Code, Codex, Gemini, any
// shell command) in terminal sessions inside worktrees, and tracks their
// status. It serves list_agent_kinds, list/start/stop_agent and
// report_agent_hook, and publishes agent events.
//
// Aven never calls model APIs or handles model keys: it starts the CLI the
// user already logged in to.
//
// STUB: the M1 agents worker implements this package. The exported API
// below is the contract cmd/avend relies on; keep it.
package agents

import (
	"context"
	"errors"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// Terminals is the part of *sessions.Manager agents use. Tests pass a fake.
type Terminals interface {
	Create(ctx context.Context, opts sessions.CreateOptions) (*avenv1.Session, error)
	Write(id string, data []byte) error
	Kill(id string) error
	Watch(ctx context.Context, id string, afterSeq uint64) (<-chan sessions.Output, error)
}

// Options configures the service.
type Options struct {
	// AvendPath is the daemon's own executable, used in hook commands
	// (`<AvendPath> hook <Event>`).
	AvendPath string
	// SocketPath is passed to hooks so they reach this daemon.
	SocketPath string
}

// Service is safe for concurrent use.
type Service struct {
	db    *store.DB
	bus   *events.Bus
	terms Terminals
	opts  Options
}

// New migrates the agents schema and returns the service.
func New(ctx context.Context, db *store.DB, bus *events.Bus, terms Terminals, opts Options) (*Service, error) {
	return &Service{db: db, bus: bus, terms: terms, opts: opts}, nil
}

// Register serves the agent calls on s.
func (s *Service) Register(srv *rpc.Server) {}

// RunHook implements `avend hook <event>`: it reads the hook JSON on
// stdin and reports it to the daemon (report_agent_hook), using
// AVEN_AGENT_ID and AVEN_SOCKET from the environment. It must exit 0 and
// print nothing, so it never blocks or changes the agent's behaviour.
func RunHook(args []string) error {
	return errors.New("agents: hook not implemented yet")
}

// Package projects keeps the list of git repositories this daemon manages
// and their worktrees. It serves list/add/remove_project and
// list/create/remove_worktree, and publishes project/worktree events.
//
// STUB: the M1 projects worker implements this package. The exported API
// below is the contract other packages and cmd/avend rely on; keep it.
package projects

import (
	"context"
	"errors"

	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// ErrNotFound is returned for unknown project or worktree ids.
var ErrNotFound = errors.New("not found")

// Options configures the service.
type Options struct {
	// WorktreeRoot is where new worktrees go: <root>/<project name>/<worktree name>.
	WorktreeRoot string
}

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	bus  *events.Bus
	opts Options
}

// New migrates the projects schema and returns the service.
func New(ctx context.Context, db *store.DB, bus *events.Bus, opts Options) (*Service, error) {
	return &Service{db: db, bus: bus, opts: opts}, nil
}

// Register serves the project and worktree calls on s.
func (s *Service) Register(srv *rpc.Server) {}

// WorktreePath returns the checkout directory of a worktree id, or
// ErrNotFound. Sessions and agents use it to pick their working directory.
func (s *Service) WorktreePath(ctx context.Context, worktreeID string) (string, error) {
	return "", ErrNotFound
}

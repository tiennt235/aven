// Package github tracks the GitHub pull request of every worktree branch:
// state, checks, reviews and mergeability. It polls GitHub's GraphQL API,
// serves get_github_status, list/refresh/create_pull_request(s) and
// get_check_log, and publishes pull_request_upserted events.
//
// Tokens come from GITHUB_TOKEN or the gh CLI on every use; the daemon
// never stores them.
//
// STUB: the M2 github worker implements this package. The exported API
// below is the contract cmd/avend relies on; keep it.
package github

import (
	"context"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Worktrees is the part of *projects.Service this package uses.
type Worktrees interface {
	ListProjects(ctx context.Context) ([]*avenv1.Project, error)
	ListWorktrees(ctx context.Context, req *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error)
}

// Options configures the service.
type Options struct {
	// APIURL overrides https://api.github.com (tests point it at httptest).
	APIURL string
}

// Service is safe for concurrent use.
type Service struct {
	bus  *events.Bus
	wts  Worktrees
	opts Options
}

// New returns the service. Call Run to start polling.
func New(bus *events.Bus, wts Worktrees, opts Options) *Service {
	return &Service{bus: bus, wts: wts, opts: opts}
}

// Register serves the GitHub calls on s.
func (s *Service) Register(srv *rpc.Server) {}

// Run polls until ctx is done.
func (s *Service) Run(ctx context.Context) {}

// Package knowledge is the second brain: user-owned Obsidian vaults (each
// its own git repo, cloned by the host daemon), agent transcript reading
// (on every machine), distilling selections into notes by running the
// user's agent CLI headless (claude -p), and committing reviewed notes.
// It serves list/connect/update/remove/sync_vault, get_vault_index,
// list/get_transcript(s), distill and save_notes, and publishes vault
// events.
//
// STUB: the M8 knowledge worker implements this package. The exported API
// below is the contract cmd/avend relies on; keep it.
package knowledge

import (
	"context"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// Projects resolves project ids for note frontmatter (*projects.Service).
type Projects interface {
	ListProjects(ctx context.Context) ([]*avenv1.Project, error)
}

// Options configures the service.
type Options struct {
	// VaultRoot is where vault clones go (<DataDir>/vaults).
	VaultRoot string
}

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	bus  *events.Bus
	proj Projects
	opts Options
}

// New migrates the knowledge schema and returns the service.
func New(ctx context.Context, db *store.DB, bus *events.Bus, proj Projects, opts Options) (*Service, error) {
	return &Service{db: db, bus: bus, proj: proj, opts: opts}, nil
}

// Register serves the knowledge calls on s.
func (s *Service) Register(srv *rpc.Server) {}

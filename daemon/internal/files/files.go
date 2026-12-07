// Package files serves file access on this daemon's machine (list_dir,
// stat_path, read_file, write_file, make_dir, rename_path, delete_path,
// watch_path) and, on the host daemon, transfers between machines
// (start/list/cancel_transfer, transfer_upserted events).
//
// STUB: the M5 files worker implements this package. The exported API
// below is the contract cmd/avend relies on; keep it.
package files

import (
	"context"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Remote sends one unary call to another machine's daemon and returns its
// final frame. *machines.Service implements it on the host.
type Remote interface {
	Call(ctx context.Context, machineID string, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error)
}

// Options configures the service.
type Options struct {
	// Remote enables transfers to and from remote machines. Nil limits
	// transfers to this machine.
	Remote Remote
}

// Service is safe for concurrent use.
type Service struct {
	bus  *events.Bus
	opts Options
}

// New returns the service.
func New(bus *events.Bus, opts Options) *Service {
	return &Service{bus: bus, opts: opts}
}

// Register serves the file and transfer calls on s.
func (s *Service) Register(srv *rpc.Server) {}

// Close cancels running transfers.
func (s *Service) Close() {}

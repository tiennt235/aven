// Package machines manages remote computers (SSH hosts now, Coder
// workspaces in M4) from the host daemon. For each connected machine it
// uploads a matching avend, keeps it running there, holds one connection
// to it, and forwards client frames addressed to that machine (it is the
// rpc.Router). It serves list/add/remove/connect/disconnect_machine and
// list_ssh_config_hosts, and publishes machine events.
//
// STUB: the M3 remote worker implements this package. The exported API
// below is the contract cmd/avend relies on; keep it.
package machines

import (
	"context"
	"errors"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// Options configures the service.
type Options struct {
	// BinaryDir holds avend builds as <os>-<arch>/avend (linux/darwin ×
	// amd64/arm64), uploaded to remotes that lack this version.
	BinaryDir string
	// Version of this avend; remotes run the same version.
	Version string
}

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	bus  *events.Bus
	opts Options
}

var _ rpc.Router = (*Service)(nil)

// New migrates the machines schema and returns the service.
func New(ctx context.Context, db *store.DB, bus *events.Bus, opts Options) (*Service, error) {
	return &Service{db: db, bus: bus, opts: opts}, nil
}

// Register serves the machine calls on s.
func (s *Service) Register(srv *rpc.Server) {}

// Forward implements rpc.Router.
func (s *Service) Forward(p *rpc.Peer, f *avenv1.ClientFrame) {
	p.Send(&avenv1.ServerFrame{Id: f.Id, End: true, Body: &avenv1.ServerFrame_Error{Error: &avenv1.Error{
		Code: avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, Message: "remote machines are not implemented yet",
	}}})
}

// Close disconnects every machine (remote daemons keep running).
func (s *Service) Close() {}

// RunProxy implements `avend proxy`, which the host runs on a remote over
// SSH: it starts the remote's avend if none is running, then copies bytes
// between stdin/stdout and the daemon's unix socket until either side
// closes.
func RunProxy(args []string) error {
	return errors.New("machines: proxy not implemented yet")
}

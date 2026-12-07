// Package ports reports listening ports on this machine (list_ports,
// ports_changed events), forwards remote ports to the host (host only:
// list/start/stop_port_forward, set_auto_forward), relays URL-open
// requests from sessions (open_url → url_open_requested), and runs
// headless Chromium instances (list/start/stop_browser).
//
// STUB: the M6 ports worker implements this package. The exported API
// below is the contract cmd/avend relies on; keep it.
package ports

import (
	"context"
	"errors"
	"net"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Dialer opens a TCP connection as seen from a remote machine (through
// its SSH link). *machines.Service implements it on the host.
type Dialer interface {
	DialMachine(ctx context.Context, machineID, network, addr string) (net.Conn, error)
}

// Worktrees maps process directories to worktrees (*projects.Service).
type Worktrees interface {
	ListWorktrees(ctx context.Context, req *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error)
}

// Sessions maps process trees to sessions (*sessions.Manager).
type Sessions interface {
	List(worktreeID string) []*avenv1.Session
}

// Options configures the service.
type Options struct {
	// Dialer enables forwards (host only). Nil: forward calls fail.
	Dialer Dialer
}

// Service is safe for concurrent use.
type Service struct {
	bus  *events.Bus
	wts  Worktrees
	sess Sessions
	opts Options
}

// New returns the service. Call Run to start scanning.
func New(bus *events.Bus, wts Worktrees, sess Sessions, opts Options) *Service {
	return &Service{bus: bus, wts: wts, sess: sess, opts: opts}
}

// Register serves the port, forward, URL and browser calls on s.
func (s *Service) Register(srv *rpc.Server) {}

// Run scans ports and maintains forwards until ctx is done.
func (s *Service) Run(ctx context.Context) {}

// Close stops forwards and browsers.
func (s *Service) Close() {}

// InstallShims writes `xdg-open`, `open` and `aven-browser` scripts into
// dir that run `AVEN_SOCKET=<socket> <avendPath> open <url>` (the socket
// is baked in: sessions do not inherit AVEN_SOCKET). cmd/avend puts dir
// first on the daemon's PATH and sets BROWSER=<dir>/aven-browser, so
// every session inherits them.
func InstallShims(dir, avendPath, socket string) error {
	return errors.New("ports: shims not implemented yet")
}

// RunOpen implements `avend open <url>`: it sends open_url (with
// AVEN_SESSION_ID) to the daemon at AVEN_SOCKET, or the default socket.
func RunOpen(args []string) error {
	return errors.New("ports: open not implemented yet")
}

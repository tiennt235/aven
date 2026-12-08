// Package ports reports listening ports on this machine (list_ports,
// ports_changed events), forwards remote ports to the host (host only:
// list/start/stop_port_forward, set_auto_forward), relays URL-open
// requests from sessions (open_url → url_open_requested), and runs
// headless Chromium instances (list/start/stop_browser).
//
// User-started forwards and auto-forward flags are kept in the store
// (Options.DB) and restored on start; auto forwards are not stored.
package ports

import (
	"context"
	"net"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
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
	// Dialer enables forwards (host only). Nil: forward calls fail. When
	// it also implements Caller, auto-forward works too.
	Dialer Dialer
	// DB persists user-started forwards and auto-forward flags (module
	// "ports"). Nil keeps them in memory only.
	DB *store.DB
}

// scanInterval is how often Run rescans listening ports.
var scanInterval = 2 * time.Second

// Service is safe for concurrent use.
type Service struct {
	bus  *events.Bus
	wts  Worktrees
	sess Sessions
	opts Options

	ctx  context.Context
	stop context.CancelFunc
	wg   sync.WaitGroup

	// dbErr is set when the store could not be read at start; forward
	// calls then fail with it instead of silently not persisting.
	dbErr error

	mu           sync.Mutex
	closed       bool
	last         []*avenv1.ListeningPort
	forwards     map[string]*forward
	byKey        map[fwdKey]*forward
	autoMachines map[string]context.CancelFunc
	browsers     map[string]*browser
}

// New returns the service. Call Run to start scanning.
func New(bus *events.Bus, wts Worktrees, sess Sessions, opts Options) *Service {
	ctx, stop := context.WithCancel(context.Background())
	s := &Service{
		bus: bus, wts: wts, sess: sess, opts: opts,
		ctx: ctx, stop: stop,
		forwards:     map[string]*forward{},
		byKey:        map[fwdKey]*forward{},
		autoMachines: map[string]context.CancelFunc{},
		browsers:     map[string]*browser{},
	}
	if opts.DB != nil {
		s.dbErr = s.restore(ctx)
	}
	return s
}

// Register serves the port, forward, URL and browser calls on s.
func (s *Service) Register(srv *rpc.Server) {
	srv.Unary("list_ports", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		ps, err := s.scan(ctx, f.GetListPorts().GetAll())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_PortList{PortList: &avenv1.PortList{Ports: ps}}}, nil
	})
	srv.Unary("list_port_forwards", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_PortForwardList{PortForwardList: s.listForwards()}}, nil
	})
	srv.Unary("start_port_forward", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		pf, err := s.startForward(f.GetStartPortForward(), false)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_PortForward{PortForward: pf}}, nil
	})
	srv.Unary("stop_port_forward", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.stopForward(f.GetStopPortForward().GetForwardId())
	})
	srv.Unary("set_auto_forward", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetSetAutoForward()
		return nil, s.setAutoForward(req.GetMachineId(), req.GetEnabled())
	})
	srv.Unary("open_url", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.openURL(f.GetOpenUrl())
	})
	srv.Unary("list_browsers", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_BrowserList{BrowserList: s.listBrowsers()}}, nil
	})
	srv.Unary("start_browser", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		b, err := s.startBrowser(ctx, f.GetStartBrowser())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Browser{Browser: b}}, nil
	})
	srv.Unary("stop_browser", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.stopBrowser(f.GetStopBrowser().GetBrowserId())
	})
}

// Run scans ports every scanInterval until ctx is done and publishes
// ports_changed (the full list) when the set changes.
func (s *Service) Run(ctx context.Context) {
	t := time.NewTicker(scanInterval)
	defer t.Stop()
	for {
		s.rescan(ctx)
		select {
		case <-ctx.Done():
			return
		case <-s.ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (s *Service) rescan(ctx context.Context) {
	ps, err := s.scan(ctx, false)
	if err != nil {
		return
	}
	s.mu.Lock()
	changed := s.last == nil || !samePorts(s.last, ps)
	if ps == nil {
		ps = []*avenv1.ListeningPort{}
	}
	s.last = ps
	s.mu.Unlock()
	if changed {
		s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_PortsChanged{PortsChanged: &avenv1.PortList{Ports: ps}}})
	}
}

// Close stops forwards, auto-forward pollers and browsers.
func (s *Service) Close() {
	s.mu.Lock()
	s.closed = true
	var fwds, brws []string
	for id := range s.forwards {
		fwds = append(fwds, id)
	}
	for id := range s.browsers {
		brws = append(brws, id)
	}
	s.mu.Unlock()
	s.stop()
	s.wg.Wait()
	for _, id := range fwds {
		_ = s.closeForward(id, false)
	}
	for _, id := range brws {
		_ = s.stopBrowser(id)
	}
}

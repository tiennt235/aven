// Package machines manages remote computers (SSH hosts now, Coder
// workspaces in M4) from the host daemon. For each connected machine it
// uploads a matching avend, keeps it running there, holds one connection
// to it, and forwards client frames addressed to that machine (it is the
// rpc.Router). It serves list/add/remove/connect/disconnect_machine and
// list_ssh_config_hosts, and publishes machine events.
package machines

import (
	"context"
	"fmt"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sshx"
	"github.com/tiennt235/aven/daemon/internal/store"
	"golang.org/x/crypto/ssh"
)

// Options configures the service.
type Options struct {
	// BinaryDir holds avend builds as <os>-<arch>/avend (linux/darwin ×
	// amd64/arm64), uploaded to remotes that lack this version.
	BinaryDir string
	// Version of this avend; remotes run the same version.
	Version string
	// SSHDir holds the user's ssh config, known_hosts and default keys.
	// Default ~/.ssh.
	SSHDir string
	// WebDir holds the web client this daemon serves (access.Options.WebDir),
	// uploaded to remotes with avend. Empty or without index.html: none
	// is uploaded.
	WebDir string
	// Log gets what goes wrong without failing a connection (a web client
	// upload). Nil discards.
	Log *slog.Logger
}

const maxBackoff = 30 * time.Second

// Service is safe for concurrent use.
type Service struct {
	db     *store.DB
	bus    *events.Bus
	opts   Options
	sshDir string

	// Coder workspace start: how often to poll and how long to wait.
	coderPoll, coderStartTimeout time.Duration
	// How often a waiting remote daemon's sessions are counted (update.go).
	drainPoll time.Duration
	// Tests: replace the remote daemon stop, and run before the recount
	// that precedes an automatic restart.
	stopPid       func(ctx context.Context, c *ssh.Client, pid uint32) error
	beforeRestart func()

	// base is cancelled by Close; supervisors run under it.
	base     context.Context
	stopBase context.CancelFunc

	mu    sync.Mutex
	state map[string]*status // by machine id; runtime state only

	// Local avend builds by path, read and hashed once (remote.go).
	buildsMu sync.Mutex
	builds   map[string]*localBuild
	// The web client bundle, packed once per content (webclient.go);
	// webDelay: how long after a connect it is uploaded.
	webMu    sync.Mutex
	web      *webPack
	webDelay time.Duration
}

// status is a machine's runtime state.
type status struct {
	rec    *record
	state  avenv1.MachineState
	detail string
	info   *avenv1.GetInfoResponse // last remote get_info
	remote *remote                 // nil unless connected
	sup    *supervisor             // nil unless meant to be connected
	// update: how the remote daemon moves to this host's version (nil:
	// nothing to say); memo: what earlier connections learnt about it.
	update     *avenv1.RemoteDaemonUpdate
	memo       upgradeMemo
	restarting bool // restartDaemon runs
}

// supervisor keeps one machine connected, reconnecting with backoff.
type supervisor struct {
	cancel context.CancelFunc
	done   chan struct{} // closed when the loop exits
	first  chan struct{} // closed after the first attempt settles
}

var _ rpc.Router = (*Service)(nil)

// New migrates the machines schema and returns the service. Machines that
// were connected when the daemon last stopped reconnect in the background.
func New(ctx context.Context, db *store.DB, bus *events.Bus, opts Options) (*Service, error) {
	if err := db.Migrate(ctx, "machines", schema); err != nil {
		return nil, err
	}
	sshDir := opts.SSHDir
	if sshDir == "" {
		home, err := os.UserHomeDir()
		if err != nil {
			return nil, err
		}
		sshDir = filepath.Join(home, ".ssh")
	}
	base, stop := context.WithCancel(context.Background())
	s := &Service{db: db, bus: bus, opts: opts, sshDir: sshDir, base: base, stopBase: stop, state: map[string]*status{},
		coderPoll: 3 * time.Second, coderStartTimeout: 10 * time.Minute, drainPoll: defaultDrainPoll, webDelay: defaultWebDelay}
	if opts.WebDir != "" {
		// Packed now, while machines connect, not when the first one needs it.
		go s.webClientBundle() //nolint:errcheck // a failure shows when it is needed
	}
	recs, err := s.records(ctx)
	if err != nil {
		return nil, err
	}
	for _, r := range recs {
		if r.wantConnected {
			s.startLocked(s.statusLocked(r))
		}
	}
	return s, nil
}

// Register serves the machine calls on s.
func (s *Service) Register(srv *rpc.Server) {
	s.registerCoder(srv)
	srv.Unary("list_machines", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		ms, err := s.List(ctx)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_MachineList{MachineList: &avenv1.MachineList{Machines: ms}}}, nil
	})
	srv.Unary("add_machine", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		m, err := s.Add(ctx, f.GetAddMachine())
		return machineFrame(m), err
	})
	srv.Unary("remove_machine", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.Remove(ctx, f.GetRemoveMachine().GetMachineId())
	})
	srv.Unary("connect_machine", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		m, err := s.Connect(ctx, f.GetConnectMachine().GetMachineId())
		return machineFrame(m), err
	})
	srv.Unary("disconnect_machine", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetDisconnectMachine()
		m, err := s.Disconnect(ctx, req.GetMachineId(), req.GetStopRemoteDaemon())
		return machineFrame(m), err
	})
	srv.Unary("restart_machine_daemon", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		m, err := s.RestartDaemon(ctx, f.GetRestartMachineDaemon().GetMachineId())
		return machineFrame(m), err
	})
	srv.Unary("list_ssh_config_hosts", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		hosts, err := s.SSHConfigHosts()
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SshConfigHostList{SshConfigHostList: &avenv1.SshConfigHostList{Hosts: hosts}}}, nil
	})
}

func machineFrame(m *avenv1.Machine) *avenv1.ServerFrame {
	if m == nil {
		return nil
	}
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Machine{Machine: m}}
}

// List returns every machine with its live state.
func (s *Service) List(ctx context.Context) ([]*avenv1.Machine, error) {
	recs, err := s.records(ctx)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]*avenv1.Machine, 0, len(recs))
	for _, r := range recs {
		out = append(out, s.statusLocked(r).view())
	}
	return out, nil
}

// Add stores a machine and, when req.connect is set, connects it (see
// Connect).
func (s *Service) Add(ctx context.Context, req *avenv1.AddMachineRequest) (*avenv1.Machine, error) {
	r, err := s.insert(ctx, req)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	m := s.statusLocked(r).view()
	s.mu.Unlock()
	s.publish(m)
	if !req.GetConnect() {
		return m, nil
	}
	return s.Connect(ctx, r.id)
}

// Connect starts keeping the machine connected and waits for the first
// attempt to settle. Failures are reported in the machine's state, not as
// an error; the supervisor keeps retrying transient ones.
func (s *Service) Connect(ctx context.Context, id string) (*avenv1.Machine, error) {
	r, err := s.record(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.setWantConnected(ctx, id, true); err != nil {
		return nil, err
	}
	s.mu.Lock()
	st := s.statusLocked(r)
	if st.sup == nil {
		s.startLocked(st)
	}
	first := st.sup.first
	s.mu.Unlock()

	select {
	case <-first:
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return s.view(id), nil
}

// Disconnect stops keeping the machine connected and closes its
// connection, failing in-flight calls. The remote avend keeps running
// (with its terminals and agents) unless stopRemote is set.
func (s *Service) Disconnect(ctx context.Context, id string, stopRemote bool) (*avenv1.Machine, error) {
	r, err := s.record(ctx, id)
	if err != nil {
		return nil, err
	}
	if err := s.setWantConnected(ctx, id, false); err != nil {
		return nil, err
	}
	s.mu.Lock()
	st := s.statusLocked(r)
	s.mu.Unlock()
	stopErr := s.stop(ctx, st, stopRemote)
	m := s.setState(id, avenv1.MachineState_MACHINE_STATE_DISCONNECTED, "")
	if stopErr != nil {
		return nil, fmt.Errorf("disconnected, but stopping the remote daemon failed: %w", stopErr)
	}
	return m, nil
}

// stop ends st's supervisor and connection, first stopping the remote
// daemon if asked.
//
// Order matters: the supervisor is cancelled before the kill, so the
// link dropping (the daemon exiting) cannot trigger a reconnect that
// would start a new daemon; and the connection is held, so the
// supervisor's teardown does not close SSH before the kill command
// reports its exit status.
func (s *Service) stop(ctx context.Context, st *status, stopRemote bool) error {
	s.mu.Lock()
	sup, rem := st.sup, st.remote
	st.sup = nil
	var release func()
	closing := false
	if stopRemote && rem != nil {
		var ok bool
		release, ok = rem.hold()
		closing = !ok // the connection is going; nothing to send the kill over
	}
	s.mu.Unlock()
	if sup != nil {
		sup.cancel()
	}
	var err error
	if release != nil {
		err = rem.stopDaemon(ctx)
		release()
	} else if closing {
		err = errDisconnected
	}
	if sup != nil {
		<-sup.done
	}
	return err
}

// Remove disconnects the machine (remote daemon left running) and forgets it.
func (s *Service) Remove(ctx context.Context, id string) error {
	if _, err := s.Disconnect(ctx, id, false); err != nil {
		return err
	}
	if err := s.deleteRecord(ctx, id); err != nil {
		return err
	}
	s.mu.Lock()
	delete(s.state, id)
	s.mu.Unlock()
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_MachineRemoved{MachineRemoved: id}})
	return nil
}

// SSHConfigHosts lists concrete Host aliases from ~/.ssh/config.
func (s *Service) SSHConfigHosts() ([]*avenv1.SshConfigHost, error) {
	cfg, err := sshx.LoadConfig(s.sshDir)
	if err != nil {
		return nil, rpc.InvalidArgument("%v", err)
	}
	var out []*avenv1.SshConfigHost
	for _, h := range cfg.Hosts() {
		out = append(out, &avenv1.SshConfigHost{Alias: h.Alias, Hostname: h.HostName, User: h.User, Port: uint32(h.Port)})
	}
	return out, nil
}

// Forward implements rpc.Router.
func (s *Service) Forward(p *rpc.Peer, f *avenv1.ClientFrame) {
	l, why := s.linkFor(f.Machine)
	if l == nil {
		if f.GetCancel() == nil {
			sendError(p, f.Id, avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, why)
		}
		return
	}
	l.forward(p, f)
}

// Call sends one unary call to a machine and returns its final frame. An
// error reply comes back as a frame; Go errors mean the machine is
// unknown, not connected, or dropped during the call.
func (s *Service) Call(ctx context.Context, machineID string, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	l, why := s.linkFor(machineID)
	if l == nil {
		return nil, rpc.NotFound("%s", why)
	}
	return l.call(ctx, f)
}

// Stream sends one streaming call to a machine, passes the frames before
// the final one to each, and returns the final frame; errors as for Call.
// Cancelling ctx cancels the call on the machine.
func (s *Service) Stream(ctx context.Context, machineID string, f *avenv1.ClientFrame, each func(*avenv1.ServerFrame)) (*avenv1.ServerFrame, error) {
	l, why := s.linkFor(machineID)
	if l == nil {
		return nil, rpc.NotFound("%s", why)
	}
	return l.stream(ctx, f, each)
}

// DialMachine opens a connection to addr as seen from the machine,
// through its SSH connection (direct-tcpip). Only TCP is supported.
func (s *Service) DialMachine(ctx context.Context, machineID, network, addr string) (net.Conn, error) {
	switch network {
	case "tcp", "tcp4", "tcp6":
	default:
		return nil, rpc.InvalidArgument("cannot dial %s on a remote machine; only tcp", network)
	}
	s.mu.Lock()
	var rem *remote
	if st := s.state[machineID]; st != nil {
		rem = st.remote
	}
	s.mu.Unlock()
	if rem == nil || rem.link.isClosed() {
		return nil, rpc.NotFound("machine %q is not connected", machineID)
	}
	return rem.client.DialContext(ctx, network, addr)
}

func (s *Service) linkFor(id string) (*link, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	st := s.state[id]
	switch {
	case st == nil:
		return nil, fmt.Sprintf("unknown or disconnected machine %q", id)
	case st.remote == nil || st.remote.link.isClosed():
		return nil, fmt.Sprintf("machine %s is not connected", st.rec.name)
	}
	return st.remote.link, ""
}

// Close disconnects every machine. Remote daemons keep running, and
// machines that were connected reconnect when the daemon starts again.
func (s *Service) Close() {
	s.mu.Lock()
	var all []*status
	for _, st := range s.state {
		all = append(all, st)
	}
	s.mu.Unlock()
	for _, st := range all {
		_ = s.stop(context.Background(), st, false)
	}
	s.stopBase()
}

// statusLocked returns the runtime status for r, creating it.
func (s *Service) statusLocked(r *record) *status {
	st := s.state[r.id]
	if st == nil {
		st = &status{rec: r, state: avenv1.MachineState_MACHINE_STATE_DISCONNECTED}
		s.state[r.id] = st
	}
	return st
}

func (st *status) view() *avenv1.Machine {
	m := st.rec.machine()
	m.State, m.StateDetail = st.state, st.detail
	if st.info != nil {
		m.Os, m.Arch, m.DaemonVersion = st.info.GetOs(), st.info.GetArch(), st.info.GetVersion()
	}
	if st.update != nil {
		m.DaemonUpdate = proto.Clone(st.update).(*avenv1.RemoteDaemonUpdate)
	}
	return m
}

func (s *Service) view(id string) *avenv1.Machine {
	s.mu.Lock()
	defer s.mu.Unlock()
	if st := s.state[id]; st != nil {
		return st.view()
	}
	return nil
}

// setState records and publishes a state change.
func (s *Service) setState(id string, state avenv1.MachineState, detail string) *avenv1.Machine {
	s.mu.Lock()
	st := s.state[id]
	if st == nil {
		s.mu.Unlock()
		return nil
	}
	st.state, st.detail = state, detail
	m := st.view()
	s.mu.Unlock()
	s.publish(m)
	return m
}

func (s *Service) publish(m *avenv1.Machine) {
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_MachineUpserted{MachineUpserted: proto.Clone(m).(*avenv1.Machine)}})
}

// startLocked starts st's supervisor.
func (s *Service) startLocked(st *status) {
	ctx, cancel := context.WithCancel(s.base)
	sup := &supervisor{cancel: cancel, done: make(chan struct{}), first: make(chan struct{})}
	st.sup = sup
	go s.supervise(ctx, st, sup)
}

// connected runs while rem is st's connection, until it drops or ctx ends:
// it drains an old daemon that waits to update, and lets an in-place
// update's notice go after a while.
func (s *Service) connected(ctx context.Context, st *status, rem *remote) {
	var tick <-chan time.Time
	switch rem.update.GetState() {
	case avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_WAITING:
		t := time.NewTicker(s.drainPoll)
		defer t.Stop()
		tick = t.C
	case avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_UPGRADED:
		t := time.NewTimer(upgradedFor)
		defer t.Stop()
		tick = t.C
	}
	for {
		select {
		case <-ctx.Done():
			return
		case <-rem.link.done:
			return
		case <-tick:
		}
		if rem.update.GetState() == avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_UPGRADED {
			s.mu.Lock()
			if st.update == rem.update {
				st.update = nil
			}
			m := st.view()
			s.mu.Unlock()
			s.publish(m)
			tick = nil
			continue
		}
		s.drain(ctx, st, rem)
	}
}

// supervise connects st's machine and reconnects whenever the connection
// drops, until ctx is cancelled or a failure needs the user to act.
func (s *Service) supervise(ctx context.Context, st *status, sup *supervisor) {
	id := st.rec.id
	var firstOnce sync.Once
	settled := func() { firstOnce.Do(func() { close(sup.first) }) }
	defer func() {
		settled()
		s.mu.Lock()
		if st.sup == sup {
			st.sup = nil
		}
		s.mu.Unlock()
		close(sup.done)
	}()

	backoff := time.Second
	for ctx.Err() == nil {
		progress := func(d string) { s.setState(id, avenv1.MachineState_MACHINE_STATE_CONNECTING, d) }
		s.mu.Lock()
		memo := st.memo
		s.mu.Unlock()
		rem, err := s.dialRemote(ctx, st.rec, &memo, progress)
		s.mu.Lock()
		st.memo = memo
		s.mu.Unlock()
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			if isPermanent(err) {
				s.setState(id, avenv1.MachineState_MACHINE_STATE_ERROR, err.Error())
				return
			}
			s.setState(id, avenv1.MachineState_MACHINE_STATE_ERROR, fmt.Sprintf("%v; retrying in %s", err, backoff))
			settled()
			select {
			case <-ctx.Done():
				return
			case <-time.After(backoff):
			}
			backoff = min(2*backoff, maxBackoff)
			continue
		}

		backoff = time.Second
		s.mu.Lock()
		st.remote, st.info, st.update = rem, rem.info, rem.update
		s.mu.Unlock()
		s.setState(id, avenv1.MachineState_MACHINE_STATE_CONNECTED, "")
		settled()

		s.connected(ctx, st, rem)
		rem.close()
		s.mu.Lock()
		st.remote, st.update = nil, nil // the next connection says again
		restarting := st.memo.restarted
		s.mu.Unlock()
		if ctx.Err() != nil {
			return
		}
		detail := "connection lost; reconnecting"
		if restarting {
			detail = "restarting avend"
		}
		s.setState(id, avenv1.MachineState_MACHINE_STATE_CONNECTING, detail)
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
	}
}

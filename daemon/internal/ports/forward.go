package ports

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"sort"
	"strconv"
	"sync"
	"syscall"
	"time"

	"golang.org/x/crypto/ssh"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Caller sends one unary call to a machine's daemon. A Dialer that also
// implements it (machines.Service does) enables auto-forward.
type Caller interface {
	Call(ctx context.Context, machineID string, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error)
}

const dialTimeout = 10 * time.Second

// probeInterval is how often a WAITING forward checks whether the machine
// is back, and how often auto-forward lists remote ports.
var probeInterval = 2 * time.Second

// errorProbeInterval is how often a forward whose remote port is closed
// checks whether it opened.
var errorProbeInterval = 5 * time.Second

var errNoDialer = rpc.InvalidArgument("port forwarding is only available on the host daemon")

type fwdKey struct {
	machine string
	host    string
	port    uint32
}

type forward struct {
	key    fwdKey
	ln     net.Listener
	cancel context.CancelFunc
	done   chan struct{}

	// Guarded by Service.mu.
	pb    *avenv1.PortForward
	conns map[net.Conn]struct{}
}

func (f *forward) addr() string {
	return net.JoinHostPort(f.key.host, strconv.FormatUint(uint64(f.key.port), 10))
}

// startForward returns the forward for (machine, host, port), creating it
// when needed.
func (s *Service) startForward(req *avenv1.StartPortForwardRequest, auto bool) (*avenv1.PortForward, error) {
	if s.opts.Dialer == nil {
		return nil, errNoDialer
	}
	if s.dbErr != nil {
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "port forward store: %v", s.dbErr)
	}
	if req.GetMachineId() == "" {
		return nil, rpc.InvalidArgument("machine_id is required")
	}
	if req.GetRemotePort() == 0 || req.GetRemotePort() > 65535 || req.GetLocalPort() > 65535 {
		return nil, rpc.InvalidArgument("invalid port")
	}
	host := req.GetRemoteHost()
	if host == "" {
		host = "127.0.0.1"
	}
	key := fwdKey{req.GetMachineId(), host, req.GetRemotePort()}

	s.mu.Lock()
	defer s.mu.Unlock()
	if s.closed {
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "daemon is shutting down")
	}
	if f := s.byKey[key]; f != nil {
		return proto.Clone(f.pb).(*avenv1.PortForward), nil
	}
	ln, err := listenLocal(req.GetLocalPort(), req.GetRemotePort())
	if err != nil {
		return nil, rpc.InvalidArgument("cannot listen: %v", err)
	}
	f := s.addForwardLocked(ids.New("fwd"), key, ln, auto, avenv1.PortForwardState_PORT_FORWARD_STATE_ACTIVE)
	if !auto {
		if err := s.saveForward(f.pb); err != nil {
			s.removeForwardLocked(f)
			return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "save forward: %v", err)
		}
	}
	return proto.Clone(f.pb).(*avenv1.PortForward), nil
}

// addForwardLocked registers a forward listening on ln and starts serving.
func (s *Service) addForwardLocked(id string, key fwdKey, ln net.Listener, auto bool, st avenv1.PortForwardState) *forward {
	port := uint32(ln.Addr().(*net.TCPAddr).Port)
	ctx, cancel := context.WithCancel(s.ctx)
	f := &forward{key: key, ln: ln, cancel: cancel, done: make(chan struct{}), conns: map[net.Conn]struct{}{}, pb: &avenv1.PortForward{
		Id:         id,
		MachineId:  key.machine,
		RemoteHost: key.host,
		RemotePort: key.port,
		LocalPort:  port,
		State:      st,
		Auto:       auto,
		LocalUrl:   fmt.Sprintf("http://127.0.0.1:%d", port),
	}}
	if st == avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING {
		f.pb.Error = "waiting for machine " + key.machine
	}
	s.forwards[f.pb.Id] = f
	s.byKey[key] = f
	s.publishForwardLocked(f)
	go s.serveForward(ctx, f)
	return f
}

// removeForwardLocked forgets f and closes its listener and connections.
// Callers wait on f.done outside the lock.
func (s *Service) removeForwardLocked(f *forward) {
	delete(s.forwards, f.pb.Id)
	delete(s.byKey, f.key)
	f.cancel()
	f.ln.Close()
	for c := range f.conns {
		c.Close()
	}
}

// listenLocal listens on 127.0.0.1: the requested port, else the remote
// port when free, else any free port.
func listenLocal(local, remote uint32) (net.Listener, error) {
	if local != 0 {
		return net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", local))
	}
	if ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", remote)); err == nil {
		return ln, nil
	}
	return net.Listen("tcp", "127.0.0.1:0")
}

func (s *Service) publishForwardLocked(f *forward) {
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_PortForwardUpserted{PortForwardUpserted: proto.Clone(f.pb).(*avenv1.PortForward)}})
}

// setState records a state change and publishes it if anything changed.
func (s *Service) setState(f *forward, st avenv1.PortForwardState, msg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.forwards[f.pb.Id] != f || (f.pb.State == st && f.pb.Error == msg) {
		return
	}
	f.pb.State, f.pb.Error = st, msg
	s.publishForwardLocked(f)
}

func (s *Service) serveForward(ctx context.Context, f *forward) {
	defer close(f.done)
	var wg sync.WaitGroup
	defer wg.Wait()
	wg.Add(1)
	go func() {
		defer wg.Done()
		s.probe(ctx, f)
	}()
	for {
		c, err := f.ln.Accept()
		if err != nil {
			if ctx.Err() == nil && !errors.Is(err, net.ErrClosed) {
				s.setState(f, avenv1.PortForwardState_PORT_FORWARD_STATE_ERROR, err.Error())
				f.cancel() // the listener is gone: stop probing too
			}
			return
		}
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.relay(ctx, f, c)
		}()
	}
}

// relay tunnels one accepted connection. While the forward is WAITING,
// connections are closed at once until a probe sees the machine again.
// relay tunnels one accepted connection. While the forward is WAITING
// (machine disconnected), connections are closed at once until a probe
// sees the machine again; in ERROR (nothing listening) each connection
// still tries, so the forward recovers as soon as the port opens.
func (s *Service) relay(ctx context.Context, f *forward, c net.Conn) {
	defer c.Close()
	s.mu.Lock()
	waiting := f.pb.State == avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING
	s.mu.Unlock()
	if waiting {
		return
	}
	rc, err := s.dial(ctx, f)
	if err != nil {
		return
	}
	defer rc.Close()

	s.mu.Lock()
	f.conns[c] = struct{}{}
	f.pb.ActiveConnections++
	s.publishForwardLocked(f)
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(f.conns, c)
		f.pb.ActiveConnections--
		if s.forwards[f.pb.Id] == f {
			s.publishForwardLocked(f)
		}
		s.mu.Unlock()
	}()

	// Copy both ways; when either side ends, close both.
	done := make(chan struct{}, 2)
	go func() { io.Copy(rc, c); closeWrite(rc); done <- struct{}{} }()
	go func() { io.Copy(c, rc); closeWrite(c); done <- struct{}{} }()
	select {
	case <-done:
		// Let the other direction drain briefly (half-closed protocols).
		select {
		case <-done:
		case <-time.After(5 * time.Second):
		case <-ctx.Done():
		}
	case <-ctx.Done():
	}
}

// dial connects to the remote end and records what the result says about
// the forward: ACTIVE on success, otherwise WAITING or ERROR.
func (s *Service) dial(ctx context.Context, f *forward) (net.Conn, error) {
	dctx, cancel := context.WithTimeout(ctx, dialTimeout)
	c, err := s.opts.Dialer.DialMachine(dctx, f.key.machine, "tcp", f.addr())
	cancel()
	if ctx.Err() != nil {
		if c != nil {
			c.Close()
		}
		return nil, ctx.Err()
	}
	if err != nil {
		st, msg := dialFailure(err, f.addr())
		s.setState(f, st, msg)
		return nil, err
	}
	s.setState(f, avenv1.PortForwardState_PORT_FORWARD_STATE_ACTIVE, "")
	return c, nil
}

// dialFailure tells "nothing listening on the remote port" (the machine
// answered: connection refused; ERROR) from every other failure, which
// means the machine is not reachable right now (WAITING).
func dialFailure(err error, addr string) (avenv1.PortForwardState, string) {
	var oce *ssh.OpenChannelError
	if (errors.As(err, &oce) && oce.Reason == ssh.ConnectionFailed) || errors.Is(err, syscall.ECONNREFUSED) {
		return avenv1.PortForwardState_PORT_FORWARD_STATE_ERROR, "nothing listening on " + addr
	}
	return avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING, err.Error()
}
func closeWrite(c net.Conn) {
	if cw, ok := c.(interface{ CloseWrite() error }); ok {
		_ = cw.CloseWrite()
	}
}

// probeWhileWaiting dials the remote end every probeInterval while the
// forward is WAITING and turns it ACTIVE again when the dial works.
// probe redials the remote end while the forward is WAITING (every
// probeInterval) or in ERROR (every errorProbeInterval) and turns it ACTIVE
// when the dial works.
func (s *Service) probe(ctx context.Context, f *forward) {
	for {
		s.mu.Lock()
		st := f.pb.State
		s.mu.Unlock()
		wait := probeInterval
		if st == avenv1.PortForwardState_PORT_FORWARD_STATE_ERROR {
			wait = errorProbeInterval
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
		s.mu.Lock()
		st = f.pb.State
		s.mu.Unlock()
		if st == avenv1.PortForwardState_PORT_FORWARD_STATE_ACTIVE {
			continue
		}
		if c, err := s.dial(ctx, f); err == nil {
			c.Close()
		}
	}
}

// stopForward closes the listener and every connection, then forgets it.
func (s *Service) stopForward(id string) error { return s.closeForward(id, true) }

// closeForward stops a forward; forget also deletes its saved row (Close
// keeps rows so forwards come back on the next start).
func (s *Service) closeForward(id string, forget bool) error {
	s.mu.Lock()
	f := s.forwards[id]
	if f == nil {
		s.mu.Unlock()
		return rpc.NotFound("no port forward %q", id)
	}
	s.removeForwardLocked(f)
	s.mu.Unlock()
	<-f.done
	if forget && !f.pb.Auto {
		_ = s.deleteForward(id)
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_PortForwardRemoved{PortForwardRemoved: id}})
	return nil
}

func (s *Service) listForwards() *avenv1.PortForwardList {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := &avenv1.PortForwardList{}
	for _, f := range s.forwards {
		out.Forwards = append(out.Forwards, proto.Clone(f.pb).(*avenv1.PortForward))
	}
	sort.Slice(out.Forwards, func(i, j int) bool {
		a, b := out.Forwards[i], out.Forwards[j]
		if a.MachineId != b.MachineId {
			return a.MachineId < b.MachineId
		}
		return a.RemotePort < b.RemotePort
	})
	for m := range s.autoMachines {
		out.AutoForwardMachines = append(out.AutoForwardMachines, m)
	}
	sort.Strings(out.AutoForwardMachines)
	return out
}

// setAutoForward turns auto-forward for a machine on or off. Off stops
// the forwards it started.
func (s *Service) setAutoForward(machine string, on bool) error {
	caller, ok := s.opts.Dialer.(Caller)
	if s.opts.Dialer == nil || !ok {
		return errNoDialer
	}
	if s.dbErr != nil {
		return rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "port forward store: %v", s.dbErr)
	}
	if machine == "" {
		return rpc.InvalidArgument("machine_id is required")
	}
	if err := s.saveAuto(machine, on); err != nil {
		return rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "save auto-forward: %v", err)
	}
	s.mu.Lock()
	stop, running := s.autoMachines[machine]
	switch {
	case on && !running:
		s.startAutoLocked(caller, machine)
	case !on && running:
		stop()
		delete(s.autoMachines, machine)
	}
	s.mu.Unlock()
	if !on && running {
		s.stopAuto(machine, nil)
	}
	return nil
}

func (s *Service) startAutoLocked(caller Caller, machine string) {
	ctx, cancel := context.WithCancel(s.ctx)
	s.autoMachines[machine] = cancel
	s.wg.Add(1)
	go func() {
		defer s.wg.Done()
		s.autoForward(ctx, caller, machine)
	}()
}

// autoForward polls the machine's listening ports and keeps one auto
// forward per port that belongs to a worktree.
func (s *Service) autoForward(ctx context.Context, c Caller, machine string) {
	t := time.NewTicker(probeInterval)
	defer t.Stop()
	for {
		s.syncAuto(ctx, c, machine)
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

func (s *Service) syncAuto(ctx context.Context, c Caller, machine string) {
	cctx, cancel := context.WithTimeout(ctx, dialTimeout)
	resp, err := c.Call(cctx, machine, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListPorts{ListPorts: &avenv1.ListPortsRequest{}}})
	cancel()
	if err != nil || resp.GetError() != nil || ctx.Err() != nil {
		return // disconnected: forwards wait on their own
	}
	want := map[uint32]string{} // port → host to dial
	for _, p := range resp.GetPortList().GetPorts() {
		if p.WorktreeId == "" {
			continue
		}
		host := "127.0.0.1"
		if p.Address == "::1" {
			host = "::1"
		}
		if _, ok := want[p.Port]; !ok || host == "127.0.0.1" {
			want[p.Port] = host
		}
	}
	for port, host := range want {
		if ctx.Err() != nil {
			return // turned off meanwhile
		}
		_, _ = s.startForward(&avenv1.StartPortForwardRequest{MachineId: machine, RemotePort: port, RemoteHost: host}, true)
	}
	s.stopAuto(machine, want)
}

// stopAuto stops the machine's auto forwards whose port is not in keep.
func (s *Service) stopAuto(machine string, keep map[uint32]string) {
	s.mu.Lock()
	var ids []string
	for id, f := range s.forwards {
		if f.pb.Auto && f.key.machine == machine {
			if _, ok := keep[f.key.port]; !ok {
				ids = append(ids, id)
			}
		}
	}
	s.mu.Unlock()
	for _, id := range ids {
		_ = s.stopForward(id)
	}
}

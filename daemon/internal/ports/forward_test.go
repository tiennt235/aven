package ports

import (
	"bufio"
	"context"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// fakeDialer reaches "remote" addresses on this machine while connected.
type fakeDialer struct {
	mu        sync.Mutex
	connected bool
	dials     int
}

func (d *fakeDialer) setConnected(v bool) {
	d.mu.Lock()
	d.connected = v
	d.mu.Unlock()
}

func (d *fakeDialer) DialMachine(ctx context.Context, machineID, network, addr string) (net.Conn, error) {
	d.mu.Lock()
	ok := d.connected && machineID == "m1"
	d.dials++
	d.mu.Unlock()
	if !ok {
		return nil, errors.New("machine m1 is not connected")
	}
	return (&net.Dialer{}).DialContext(ctx, network, addr)
}

// fakeCaller adds Call: it serves list_ports from a settable list.
type fakeCaller struct {
	fakeDialer
	ports []*avenv1.ListeningPort
}

func (c *fakeCaller) setPorts(ps ...*avenv1.ListeningPort) {
	c.mu.Lock()
	c.ports = ps
	c.mu.Unlock()
}

func (c *fakeCaller) Call(_ context.Context, machineID string, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if !c.connected || machineID != "m1" {
		return nil, errors.New("not connected")
	}
	if f.GetListPorts() == nil {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Error{Error: &avenv1.Error{Code: avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED}}}, nil
	}
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_PortList{PortList: &avenv1.PortList{Ports: c.ports}}}, nil
}

// echoServer echoes lines back.
func echoServer(t *testing.T) int {
	ln := listen(t, "127.0.0.1:0")
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { io.Copy(c, c); c.Close() }()
		}
	}()
	return portOf(ln)
}

func fastProbe(t *testing.T) {
	old := probeInterval
	probeInterval = 50 * time.Millisecond
	t.Cleanup(func() { probeInterval = old })
}

func startFwd(c *rpc.TestClient, req *avenv1.StartPortForwardRequest) *avenv1.ServerFrame {
	return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartPortForward{StartPortForward: req}})
}

func listFwds(t *testing.T, c *rpc.TestClient) *avenv1.PortForwardList {
	t.Helper()
	return wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListPortForwards{ListPortForwards: &avenv1.ListPortForwardsRequest{}}})).GetPortForwardList()
}

func waitFwd(t *testing.T, c *rpc.TestClient, cond func(*avenv1.PortForwardList) bool) *avenv1.PortForwardList {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for {
		l := listFwds(t, c)
		if cond(l) {
			return l
		}
		if time.Now().After(deadline) {
			t.Fatalf("forwards stuck: %v", l)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func echo(t *testing.T, port uint32, msg string) {
	t.Helper()
	conn, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(int(port)), 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	conn.SetDeadline(time.Now().Add(5 * time.Second))
	conn.Write([]byte(msg + "\n"))
	line, err := bufio.NewReader(conn).ReadString('\n')
	if err != nil || line != msg+"\n" {
		t.Fatalf("echo through forward: %q, %v", line, err)
	}
}

// waitingAfterDial connects to a forward whose machine is gone: the
// connection is closed without data and the forward turns WAITING.
//
// On the macOS CI runner a connection made here was once closed at once
// without the forward seeing it (no dial, state still ACTIVE ten seconds
// later; never reproduced on Linux). The test then tries again, and logs
// each attempt that did not reach the forward: run with -v to see them.
func waitingAfterDial(t *testing.T, c *rpc.TestClient, d *fakeDialer, port uint32) *avenv1.PortForwardList {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for attempt := 1; ; attempt++ {
		d.mu.Lock()
		dialsBefore := d.dials
		d.mu.Unlock()
		start := time.Now()
		conn, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(int(port)), 5*time.Second)
		if err != nil {
			t.Fatalf("dial the forward: %v", err)
		}
		conn.SetReadDeadline(time.Now().Add(5 * time.Second))
		n, rerr := conn.Read(make([]byte, 1))
		local := conn.LocalAddr()
		conn.Close()
		if n != 0 {
			t.Fatal("read data while disconnected")
		}
		// The forward closes the connection after its dial failed, so the
		// state is already set; allow a moment anyway.
		for wait := time.Now().Add(time.Second); ; {
			l := listFwds(t, c)
			if l.Forwards[0].State == avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING {
				return l
			}
			if time.Now().After(wait) {
				break
			}
			time.Sleep(20 * time.Millisecond)
		}
		d.mu.Lock()
		dials := d.dials - dialsBefore
		d.mu.Unlock()
		l := listFwds(t, c)
		t.Logf("attempt %d from %v: closed after %v (read: %v), %d dials, forward %v", attempt, local, time.Since(start).Round(time.Millisecond), rerr, dials, l.Forwards[0])
		if time.Now().After(deadline) {
			t.Fatalf("forwards stuck: %v", l)
		}
	}
}

func TestForward(t *testing.T) {
	fastProbe(t)
	d := &fakeDialer{connected: true}
	c, bus, _ := start(t, nil, nil, Options{Dialer: d})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := bus.Subscribe(ctx)
	remote := echoServer(t)

	// remote_port is taken on this machine (the echo server), so any free
	// local port is used.
	f := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(remote)})).GetPortForward()
	if f.LocalPort == 0 || f.LocalPort == uint32(remote) || f.RemoteHost != "127.0.0.1" || f.State != avenv1.PortForwardState_PORT_FORWARD_STATE_ACTIVE || f.LocalUrl != "http://127.0.0.1:"+strconv.Itoa(int(f.LocalPort)) {
		t.Fatalf("forward = %v", f)
	}
	again := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(remote), RemoteHost: "127.0.0.1"})).GetPortForward()
	if again.Id != f.Id {
		t.Fatal("start is not idempotent")
	}
	echo(t, f.LocalPort, "hello")

	// active_connections follows open connections.
	conn, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(int(f.LocalPort)))
	if err != nil {
		t.Fatal(err)
	}
	waitFwd(t, c, func(l *avenv1.PortForwardList) bool { return l.Forwards[0].ActiveConnections == 1 })
	conn.Close()
	waitFwd(t, c, func(l *avenv1.PortForwardList) bool { return l.Forwards[0].ActiveConnections == 0 })

	// Machine gone: the next connection fails, the forward waits and
	// refuses connections while it keeps listening.
	d.setConnected(false)
	l := waitingAfterDial(t, c, d, f.LocalPort)
	if l.Forwards[0].Error == "" {
		t.Fatal("waiting forward has no error")
	}
	d.setConnected(true)
	waitFwd(t, c, func(l *avenv1.PortForwardList) bool {
		return l.Forwards[0].State == avenv1.PortForwardState_PORT_FORWARD_STATE_ACTIVE && l.Forwards[0].Error == ""
	})
	echo(t, f.LocalPort, "back again")

	wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopPortForward{StopPortForward: &avenv1.StopPortForwardRequest{ForwardId: f.Id}}}))
	if _, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(int(f.LocalPort)), time.Second); err == nil {
		t.Fatal("stopped forward still listening")
	}
	if l := listFwds(t, c); len(l.Forwards) != 0 {
		t.Fatalf("forwards after stop: %v", l)
	}
	sawUpsert, sawRemove := false, false
	for len(evs) > 0 {
		e := <-evs
		sawUpsert = sawUpsert || e.GetPortForwardUpserted().GetId() == f.Id
		sawRemove = sawRemove || e.GetPortForwardRemoved() == f.Id
	}
	if !sawUpsert || !sawRemove {
		t.Fatalf("events: upserted %v removed %v", sawUpsert, sawRemove)
	}
	wantErr(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopPortForward{StopPortForward: &avenv1.StopPortForwardRequest{ForwardId: f.Id}}}), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
}

func TestForwardLocalPort(t *testing.T) {
	d := &fakeDialer{connected: true}
	c, _, _ := start(t, nil, nil, Options{Dialer: d})
	remote := echoServer(t)

	// A free remote_port is used as the local port.
	free := listen(t, "127.0.0.1:0")
	freePort := portOf(free)
	free.Close()
	f := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(freePort)})).GetPortForward()
	if f.LocalPort != uint32(freePort) {
		t.Fatalf("local port %d, want remote port %d", f.LocalPort, freePort)
	}
	// An explicit busy local port is an error, never another port.
	busy := listen(t, "127.0.0.1:0")
	wantErr(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(remote), LocalPort: uint32(portOf(busy))}), avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS, fmt.Sprintf("local port %d is in use", portOf(busy)))
	if l := listFwds(t, c); len(l.Forwards) != 1 {
		t.Fatalf("a failed start left forwards: %v", l)
	}
	// A free explicit local port is used as given.
	pick := listen(t, "127.0.0.1:0")
	pickPort := portOf(pick)
	pick.Close()
	g := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(remote), LocalPort: uint32(pickPort)})).GetPortForward()
	if g.LocalPort != uint32(pickPort) {
		t.Fatalf("local port %d, want %d", g.LocalPort, pickPort)
	}
	echo(t, g.LocalPort, "picked")
	wantErr(t, startFwd(c, &avenv1.StartPortForwardRequest{RemotePort: 80}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "machine_id")
	wantErr(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1"}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "port")
}

// freePort returns a port nothing listens on right now.
func freePort(t *testing.T) uint32 {
	ln := listen(t, "127.0.0.1:0")
	p := portOf(ln)
	ln.Close()
	return uint32(p)
}

func TestForwardChangeLocalPort(t *testing.T) {
	d := &fakeDialer{connected: true}
	db := store.OpenTest(t)
	c, bus, _ := start(t, nil, nil, Options{Dialer: d, DB: db})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := bus.Subscribe(ctx)
	remote := uint32(echoServer(t))

	f := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: remote})).GetPortForward()
	// The same port, or none, returns the forward as is.
	if again := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: remote, LocalPort: f.LocalPort})).GetPortForward(); again.Id != f.Id || again.LocalPort != f.LocalPort {
		t.Fatalf("same port: %v", again)
	}

	// A busy new port fails and keeps the forward where it was.
	busy := listen(t, "127.0.0.1:0")
	wantErr(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: remote, LocalPort: uint32(portOf(busy))}), avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS, "in use")
	echo(t, f.LocalPort, "still here")

	// A free new port moves it: same id, new port, old port closed, saved.
	to := freePort(t)
	for len(evs) > 0 {
		<-evs
	}
	g := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: remote, LocalPort: to})).GetPortForward()
	if g.Id != f.Id || g.LocalPort != to || g.LocalUrl != fmt.Sprintf("http://127.0.0.1:%d", to) {
		t.Fatalf("moved forward = %v", g)
	}
	echo(t, to, "moved")
	if _, err := net.DialTimeout("tcp", "127.0.0.1:"+strconv.Itoa(int(f.LocalPort)), time.Second); err == nil {
		t.Fatal("old local port still listening")
	}
	if l := listFwds(t, c); len(l.Forwards) != 1 || l.Forwards[0].LocalPort != to {
		t.Fatalf("forwards = %v", l)
	}
	for len(evs) > 0 {
		if e := <-evs; e.GetPortForwardRemoved() == f.Id {
			t.Fatal("moving a forward announced it removed")
		}
	}
	var saved uint32
	if err := db.QueryRow(`SELECT local_port FROM ports_forwards WHERE id = ?`, f.Id).Scan(&saved); err != nil || saved != to {
		t.Fatalf("saved local port %d, %v; want %d", saved, err, to)
	}
}

func TestForwardRemoteHost(t *testing.T) {
	d := &fakeDialer{connected: true}
	c, _, _ := start(t, nil, nil, Options{Dialer: d})
	remote := uint32(echoServer(t))

	for _, h := range []string{"http://db", "db host", "db:5432", "db/x", "-db", "a..b", "user@db", "db\tx"} {
		wantErr(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: 5432, RemoteHost: h}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "remote_host")
	}
	if l := listFwds(t, c); len(l.Forwards) != 0 {
		t.Fatalf("rejected hosts made forwards: %v", l)
	}
	for in, want := range map[string]string{"": "127.0.0.1", " 127.0.0.1 ": "127.0.0.1", "localhost": "localhost", "[::1]": "::1", "10.0.3.7": "10.0.3.7", "db_1.internal": "db_1.internal"} {
		h, err := remoteHost(in)
		if err != nil || h != want {
			t.Fatalf("remoteHost(%q) = %q, %v; want %q", in, h, err, want)
		}
	}
	// A hostname the machine resolves works end to end.
	f := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: remote, RemoteHost: "localhost"})).GetPortForward()
	if f.RemoteHost != "localhost" {
		t.Fatalf("forward = %v", f)
	}
	echo(t, f.LocalPort, "by name")
}

func TestForwardNeedsDialer(t *testing.T) {
	c, _, _ := start(t, nil, nil, Options{})
	wantErr(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: 80}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "host daemon")
	wantErr(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAutoForward{SetAutoForward: &avenv1.SetAutoForwardRequest{MachineId: "m1", Enabled: true}}}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "")

	// A Dialer without Call cannot auto-forward.
	c, _, _ = start(t, nil, nil, Options{Dialer: &fakeDialer{connected: true}})
	wantErr(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAutoForward{SetAutoForward: &avenv1.SetAutoForwardRequest{MachineId: "m1", Enabled: true}}}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "")
}

func TestAutoForward(t *testing.T) {
	fastProbe(t)
	fc := &fakeCaller{fakeDialer: fakeDialer{connected: true}}
	c, _, _ := start(t, nil, nil, Options{Dialer: fc})
	app := echoServer(t)
	other := echoServer(t)
	fc.setPorts(
		&avenv1.ListeningPort{Port: uint32(app), Address: "127.0.0.1", WorktreeId: "wt_1"},
		&avenv1.ListeningPort{Port: uint32(other), Address: "0.0.0.0"}, // not in a worktree
	)
	// A user forward to the same machine is never touched by auto-forward.
	user := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(other)})).GetPortForward()

	setAuto := func(on bool) {
		wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAutoForward{SetAutoForward: &avenv1.SetAutoForwardRequest{MachineId: "m1", Enabled: on}}}))
	}
	autoFor := func(l *avenv1.PortForwardList, port int) *avenv1.PortForward {
		for _, f := range l.Forwards {
			if f.Auto && f.RemotePort == uint32(port) {
				return f
			}
		}
		return nil
	}
	setAuto(true)
	l := waitFwd(t, c, func(l *avenv1.PortForwardList) bool { return autoFor(l, app) != nil })
	if len(l.AutoForwardMachines) != 1 || l.AutoForwardMachines[0] != "m1" || len(l.Forwards) != 2 {
		t.Fatalf("list = %v", l)
	}
	echo(t, autoFor(l, app).LocalPort, "auto")

	// The port closes on the machine: its auto forward stops.
	fc.setPorts()
	waitFwd(t, c, func(l *avenv1.PortForwardList) bool { return autoFor(l, app) == nil })

	// Back, then auto-forward off: stopped again; the user forward stays.
	fc.setPorts(&avenv1.ListeningPort{Port: uint32(app), Address: "::", WorktreeId: "wt_1"})
	waitFwd(t, c, func(l *avenv1.PortForwardList) bool { return autoFor(l, app) != nil })
	setAuto(false)
	l = listFwds(t, c)
	if len(l.Forwards) != 1 || l.Forwards[0].Id != user.Id || len(l.AutoForwardMachines) != 0 {
		t.Fatalf("after auto off: %v", l)
	}
}

func TestDialFailure(t *testing.T) {
	for _, tc := range []struct {
		err  error
		want avenv1.PortForwardState
	}{
		{&ssh.OpenChannelError{Reason: ssh.ConnectionFailed, Message: "Connection refused"}, avenv1.PortForwardState_PORT_FORWARD_STATE_ERROR},
		{fmt.Errorf("dial: %w", &ssh.OpenChannelError{Reason: ssh.ConnectionFailed}), avenv1.PortForwardState_PORT_FORWARD_STATE_ERROR},
		{&net.OpError{Op: "dial", Err: os.NewSyscallError("connect", syscall.ECONNREFUSED)}, avenv1.PortForwardState_PORT_FORWARD_STATE_ERROR},
		{rpc.NotFound("machine %q is not connected", "m1"), avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING},
		{&ssh.OpenChannelError{Reason: ssh.Prohibited}, avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING},
		{io.EOF, avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING},
	} {
		st, msg := dialFailure(tc.err, "127.0.0.1:3000")
		if st != tc.want {
			t.Errorf("dialFailure(%v) = %v, want %v", tc.err, st, tc.want)
		}
		if st == avenv1.PortForwardState_PORT_FORWARD_STATE_ERROR && msg != "nothing listening on 127.0.0.1:3000" {
			t.Errorf("message = %q", msg)
		}
	}
}

// machineDialer fails like machines.Service: NOT_FOUND while the machine is
// disconnected, the real dial error (connection refused) otherwise.
type machineDialer struct{ fakeDialer }

func (d *machineDialer) DialMachine(ctx context.Context, machineID, network, addr string) (net.Conn, error) {
	d.mu.Lock()
	ok := d.connected
	d.mu.Unlock()
	if !ok {
		return nil, rpc.NotFound("machine %q is not connected", machineID)
	}
	return (&net.Dialer{}).DialContext(ctx, network, addr)
}

func TestForwardNothingListening(t *testing.T) {
	fastProbe(t)
	old := errorProbeInterval
	errorProbeInterval = 100 * time.Millisecond
	t.Cleanup(func() { errorProbeInterval = old })
	d := &machineDialer{fakeDialer{connected: true}}
	c, _, _ := start(t, nil, nil, Options{Dialer: d})

	// A port nothing listens on.
	tmp := listen(t, "127.0.0.1:0")
	remote := portOf(tmp)
	tmp.Close()
	// Another free port locally, so the forward does not take remote's.
	tmp = listen(t, "127.0.0.1:0")
	local := portOf(tmp)
	tmp.Close()
	f := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(remote), LocalPort: uint32(local)})).GetPortForward()
	conn, err := net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(int(f.LocalPort)))
	if err != nil {
		t.Fatal(err)
	}
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	conn.Read(make([]byte, 1))
	conn.Close()
	state := func(st avenv1.PortForwardState, msg string) {
		t.Helper()
		waitFwd(t, c, func(l *avenv1.PortForwardList) bool {
			return l.Forwards[0].State == st && strings.Contains(l.Forwards[0].Error, msg)
		})
	}
	state(avenv1.PortForwardState_PORT_FORWARD_STATE_ERROR, fmt.Sprintf("nothing listening on 127.0.0.1:%d", remote))

	// The port opens: the probe turns the forward ACTIVE on its own.
	ln, err := net.Listen("tcp", fmt.Sprintf("127.0.0.1:%d", remote))
	if err != nil {
		t.Skipf("port %d taken meanwhile: %v", remote, err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() { io.Copy(c, c); c.Close() }()
		}
	}()
	state(avenv1.PortForwardState_PORT_FORWARD_STATE_ACTIVE, "")
	echo(t, f.LocalPort, "listening now")

	// Machine gone: WAITING with the machine error; back: ACTIVE.
	d.setConnected(false)
	conn, _ = net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(int(f.LocalPort)))
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	conn.Read(make([]byte, 1))
	conn.Close()
	state(avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING, "not connected")

	// Machine back but the port closed: ERROR, not ACTIVE.
	ln.Close()
	d.setConnected(true)
	state(avenv1.PortForwardState_PORT_FORWARD_STATE_ERROR, "nothing listening")
}

func TestForwardPersistence(t *testing.T) {
	fastProbe(t)
	db := store.OpenTest(t)
	fc := &fakeCaller{fakeDialer: fakeDialer{connected: true}}
	app := echoServer(t)
	userPort := echoServer(t)
	fc.setPorts(&avenv1.ListeningPort{Port: uint32(app), Address: "127.0.0.1", WorktreeId: "wt_1"})

	newSvc := func() (*rpc.TestClient, *Service) {
		svc := New(events.New(), nil, nil, Options{Dialer: fc, DB: db})
		if svc.dbErr != nil {
			t.Fatal(svc.dbErr)
		}
		srv := rpc.NewTestServer(t)
		svc.Register(srv)
		return rpc.StartTest(t, srv), svc
	}
	isAuto := func(l *avenv1.PortForwardList) bool {
		for _, f := range l.Forwards {
			if f.Auto {
				return true
			}
		}
		return false
	}

	c1, svc1 := newSvc()
	user := wantOK(t, startFwd(c1, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(userPort)})).GetPortForward()
	wantOK(t, c1.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAutoForward{SetAutoForward: &avenv1.SetAutoForwardRequest{MachineId: "m1", Enabled: true}}}))
	waitFwd(t, c1, isAuto)
	svc1.Close()

	// Restart while the machine is away: the user forward comes back
	// WAITING on the same id and local port; the auto forward does not.
	fc.setConnected(false)
	c2, svc2 := newSvc()
	defer svc2.Close()
	l := listFwds(t, c2)
	if len(l.Forwards) != 1 || len(l.AutoForwardMachines) != 1 || l.AutoForwardMachines[0] != "m1" {
		t.Fatalf("restored = %v", l)
	}
	if r := l.Forwards[0]; r.Id != user.Id || r.LocalPort != user.LocalPort || r.Auto || r.State != avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING {
		t.Fatalf("restored forward = %v, was %v", r, user)
	}
	// The machine connects: the forward goes ACTIVE, auto-forward resumes.
	fc.setConnected(true)
	waitFwd(t, c2, func(l *avenv1.PortForwardList) bool {
		for _, f := range l.Forwards {
			if f.Id == user.Id && f.State == avenv1.PortForwardState_PORT_FORWARD_STATE_ACTIVE {
				return isAuto(l)
			}
		}
		return false
	})
	echo(t, user.LocalPort, "restored")

	// Stopping and turning auto off are remembered too.
	wantOK(t, c2.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopPortForward{StopPortForward: &avenv1.StopPortForwardRequest{ForwardId: user.Id}}}))
	wantOK(t, c2.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAutoForward{SetAutoForward: &avenv1.SetAutoForwardRequest{MachineId: "m1", Enabled: false}}}))
	svc2.Close()
	c3, svc3 := newSvc()
	defer svc3.Close()
	if l := listFwds(t, c3); len(l.Forwards) != 0 || len(l.AutoForwardMachines) != 0 {
		t.Fatalf("after stop and auto off: %v", l)
	}
}

// A temporary forward (for a URL a machine asked to open) never takes the
// port the machine named and is not saved.
func TestForwardTemporary(t *testing.T) {
	fastProbe(t)
	db := store.OpenTest(t)
	fc := &fakeCaller{fakeDialer: fakeDialer{connected: true}}
	app := echoServer(t)
	// The remote port is free on this machine, so a user forward would
	// take it.
	free := freeLocalPort(t)

	newSvc := func() (*rpc.TestClient, *Service) {
		svc := New(events.New(), nil, nil, Options{Dialer: fc, DB: db})
		srv := rpc.NewTestServer(t)
		svc.Register(srv)
		return rpc.StartTest(t, srv), svc
	}
	c1, svc1 := newSvc()
	if r := startFwd(c1, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(app), LocalPort: 4000, Temporary: true}); r.GetError() == nil {
		t.Fatalf("temporary with local_port = %v", r)
	}
	tmp := wantOK(t, startFwd(c1, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: free, Temporary: true})).GetPortForward()
	if !tmp.Auto || tmp.LocalPort == free || tmp.LocalPort == 0 {
		t.Fatalf("temporary forward = %v (remote port %d)", tmp, free)
	}
	fwd := wantOK(t, startFwd(c1, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(app), Temporary: true})).GetPortForward()
	echo(t, fwd.LocalPort, "temporary")
	// Asked again, the same forward is reused.
	if again := wantOK(t, startFwd(c1, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(app), Temporary: true})).GetPortForward(); again.Id != fwd.Id {
		t.Fatalf("second temporary = %v, first %v", again, fwd)
	}
	svc1.Close()

	c2, svc2 := newSvc()
	defer svc2.Close()
	if l := listFwds(t, c2); len(l.Forwards) != 0 {
		t.Fatalf("temporary forwards restored: %v", l)
	}
}

func freeLocalPort(t *testing.T) uint32 {
	ln := listen(t, "127.0.0.1:0")
	p := portOf(ln)
	ln.Close()
	return uint32(p)
}

// fakeListener stands for a listener on a port listenTCP was asked for.
type fakeListener struct{ port int }

func (l fakeListener) Accept() (net.Conn, error) { return nil, errors.New("fake") }
func (l fakeListener) Close() error              { return nil }
func (l fakeListener) Addr() net.Addr            { return &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: l.port} }

// fakePorts makes listenTCP refuse the taken ports as in use and record
// what it tried; port 0 ("any") gets 50000.
func fakePorts(t *testing.T, taken ...uint32) *[]uint32 {
	t.Helper()
	busy := map[uint32]bool{}
	for _, p := range taken {
		busy[p] = true
	}
	tried := &[]uint32{}
	old := listenTCP
	listenTCP = func(port uint32) (net.Listener, error) {
		*tried = append(*tried, port)
		if busy[port] {
			return nil, &net.OpError{Op: "listen", Net: "tcp", Err: syscall.EADDRINUSE}
		}
		if port == 0 {
			return fakeListener{50000}, nil
		}
		return fakeListener{int(port)}, nil
	}
	t.Cleanup(func() { listenTCP = old })
	return tried
}

// With no local port asked for, the forward takes the remote port's
// number, else the next free one up, else (after nearbyTries) any port.
func TestListenLocalNearRemotePort(t *testing.T) {
	port := func(ln net.Listener) int { return ln.Addr().(*net.TCPAddr).Port }
	cases := []struct {
		name   string
		remote uint32
		taken  []uint32
		want   int
	}{
		{"free", 3000, nil, 3000},
		{"taken", 3000, []uint32{3000}, 3001},
		{"several taken", 3000, []uint32{3000, 3001, 3002}, 3003},
		{"a gap is used", 3000, []uint32{3000, 3002}, 3001},
		{"top of the range", 65535, []uint32{65535}, 50000},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			fakePorts(t, c.taken...)
			ln, err := listenLocal(0, c.remote)
			if err != nil || port(ln) != c.want {
				t.Fatalf("listenLocal(0, %d) with %v taken = %v, %v; want port %d", c.remote, c.taken, ln, err, c.want)
			}
		})
	}

	t.Run("limit reached", func(t *testing.T) {
		var taken []uint32
		for p := uint32(3000); p < 3000+nearbyTries; p++ {
			taken = append(taken, p)
		}
		tried := fakePorts(t, taken...)
		ln, err := listenLocal(0, 3000)
		if err != nil || port(ln) != 50000 {
			t.Fatalf("all %d nearby ports taken: %v, %v; want any free port", nearbyTries, ln, err)
		}
		if len(*tried) != nearbyTries+1 || (*tried)[nearbyTries-1] != 3000+nearbyTries-1 || (*tried)[nearbyTries] != 0 {
			t.Fatalf("tried %v", *tried)
		}
	})

	t.Run("an asked-for port never moves", func(t *testing.T) {
		fakePorts(t, 4000)
		if ln, err := listenLocal(4000, 3000); err == nil {
			t.Fatalf("listenLocal(4000) with 4000 taken = %v", ln)
		}
	})
}

// A temporary forward the user opened (a terminal link) prefers the remote
// port and the ones above it; an existing forward of the port is reused.
func TestForwardTemporaryPreferRemotePort(t *testing.T) {
	fastProbe(t)
	fc := &fakeCaller{fakeDialer: fakeDialer{connected: true}}
	svc := New(events.New(), nil, nil, Options{Dialer: fc, DB: store.OpenTest(t)})
	defer svc.Close()
	srv := rpc.NewTestServer(t)
	svc.Register(srv)
	c := rpc.StartTest(t, srv)

	// The app listens on the remote port, which is this machine too: that
	// number is taken here, so the forward takes the next free one up.
	app := echoServer(t)
	fwd := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(app), Temporary: true, PreferRemotePort: true})).GetPortForward()
	if !fwd.Auto || fwd.LocalPort <= uint32(app) || fwd.LocalPort >= uint32(app)+nearbyTries {
		t.Fatalf("forward of taken port %d = %v; want a port just above it", app, fwd)
	}
	echo(t, fwd.LocalPort, "prefer remote port")

	again := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(app), Temporary: true, PreferRemotePort: true})).GetPortForward()
	if again.Id != fwd.Id || again.LocalPort != fwd.LocalPort {
		t.Fatalf("second open = %v, first %v: want the same forward", again, fwd)
	}

	// A free remote port number keeps its number here.
	free := freeLocalPort(t)
	same := wantOK(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: free, Temporary: true, PreferRemotePort: true})).GetPortForward()
	if same.LocalPort != free {
		t.Fatalf("forward of free port %d = %v", free, same)
	}
}

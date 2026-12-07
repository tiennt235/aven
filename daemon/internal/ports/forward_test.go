package ports

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"strconv"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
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
	conn, _ = net.Dial("tcp", "127.0.0.1:"+strconv.Itoa(int(f.LocalPort)))
	conn.SetReadDeadline(time.Now().Add(5 * time.Second))
	if n, _ := conn.Read(make([]byte, 1)); n != 0 {
		t.Fatal("read data while disconnected")
	}
	conn.Close()
	l := waitFwd(t, c, func(l *avenv1.PortForwardList) bool {
		return l.Forwards[0].State == avenv1.PortForwardState_PORT_FORWARD_STATE_WAITING
	})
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
	// An explicit busy local port is an error.
	busy := listen(t, "127.0.0.1:0")
	wantErr(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1", RemotePort: uint32(remote), LocalPort: uint32(portOf(busy))}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "cannot listen")
	wantErr(t, startFwd(c, &avenv1.StartPortForwardRequest{RemotePort: 80}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "machine_id")
	wantErr(t, startFwd(c, &avenv1.StartPortForwardRequest{MachineId: "m1"}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "port")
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

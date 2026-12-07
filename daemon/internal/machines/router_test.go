package machines

import (
	"context"
	"log/slog"
	"net"
	"strings"
	"sync/atomic"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// upstream is an in-process "remote" daemon. Its watch_events stream
// sends one frame, then waits for cancel; open counts running streams and
// lastID is the upstream id of the latest stream.
type upstream struct {
	sock   string
	open   atomic.Int32
	lastID atomic.Uint64
}

func startUpstream(t *testing.T) *upstream {
	u := &upstream{}
	srv := rpc.NewServer(&avenv1.GetInfoResponse{Version: "remote", Os: "linux", Arch: "arm64", Pid: 42}, slog.New(slog.DiscardHandler))
	srv.Stream("watch_events", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		u.open.Add(1)
		defer u.open.Add(-1)
		u.lastID.Store(f.Id)
		if f.Machine != "" {
			return rpc.InvalidArgument("machine field reached the remote: %q", f.Machine)
		}
		if err := send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_Event{Event: &avenv1.Event{}}}); err != nil {
			return err
		}
		<-ctx.Done()
		return ctx.Err()
	})
	u.sock = serve(t, srv)
	return u
}

// routed sets up host daemon -> Service -> link -> upstream, with one
// machine "m" attached to the link, and returns the host socket.
type routed struct {
	svc  *Service
	up   *upstream
	link *link
	id   string
	host string
	conn net.Conn // the link's byte stream
}

func newRouted(t *testing.T) *routed {
	t.Helper()
	svc, _ := newService(t, Options{})
	m, err := svc.Add(context.Background(), &avenv1.AddMachineRequest{Name: "m", Target: &avenv1.AddMachineRequest_Ssh{Ssh: &avenv1.SshTarget{Host: "example"}}})
	if err != nil {
		t.Fatal(err)
	}
	up := startUpstream(t)
	conn, err := net.Dial("unix", up.sock)
	if err != nil {
		t.Fatal(err)
	}
	l, err := dialLink(context.Background(), conn)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { l.close(errDisconnected) })
	svc.mu.Lock()
	st := svc.state[m.Id]
	st.remote = &remote{link: l, stop: func() {}}
	svc.mu.Unlock()

	host := rpc.NewTestServer(t)
	svc.Register(host)
	host.SetRouter(svc)
	return &routed{svc: svc, up: up, link: l, id: m.Id, host: serve(t, host), conn: conn}
}

func watch(id uint64, machine string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Id: id, Machine: machine, Call: &avenv1.ClientFrame_WatchEvents{WatchEvents: &avenv1.WatchEventsRequest{}}}
}

func cancel(target uint64, machine string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Machine: machine, Call: &avenv1.ClientFrame_Cancel{Cancel: &avenv1.CancelRequest{TargetId: target}}}
}

func (r *routed) routes() int {
	r.link.mu.Lock()
	defer r.link.mu.Unlock()
	return len(r.link.routes) + len(r.link.byClient)
}

func TestForwardKeepsClientIDs(t *testing.T) {
	r := newRouted(t)
	a, b := dial(t, r.host), dial(t, r.host)

	// Both clients use id 5 for a stream at the same time; each gets its
	// own frames back under id 5 while the remote saw distinct ids.
	a.send(watch(5, r.id))
	if f := a.next(5); f.GetEvent() == nil || f.End {
		t.Fatalf("a: first frame = %v", f)
	}
	upA := r.up.lastID.Load()
	b.send(watch(5, r.id))
	if f := b.next(5); f.GetEvent() == nil || f.End {
		t.Fatalf("b: first frame = %v", f)
	}
	if upB := r.up.lastID.Load(); upB == upA {
		t.Fatalf("upstream ids not distinct: %d, %d", upA, upB)
	}

	// Unary calls come back with the client's id too.
	resp := a.call(getInfo(77, r.id))
	if resp.GetGetInfo().GetVersion() != "remote" || resp.Id != 77 || !resp.End {
		t.Fatalf("get_info via router = %v", resp)
	}

	// Cancel is remapped: only a's stream stops.
	a.send(cancel(5, r.id))
	if f := a.final(5); f.GetError() != nil {
		t.Fatalf("a: stream ended with %v", f)
	}
	waitFor(t, "one open stream", func() bool { return r.up.open.Load() == 1 })
	b.send(cancel(5, r.id))
	b.final(5)
	waitFor(t, "no open streams", func() bool { return r.up.open.Load() == 0 })
	waitFor(t, "routes forgotten", func() bool { return r.routes() == 0 })
}

func TestReusedClientIDRejected(t *testing.T) {
	r := newRouted(t)
	c := dial(t, r.host)
	c.send(watch(3, r.id))
	c.next(3)
	if f := c.call(watch(3, r.id)); errCode(f) != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("duplicate id: %v", f)
	}
}

func TestPeerDisconnectCancelsUpstream(t *testing.T) {
	r := newRouted(t)
	c := dial(t, r.host)
	c.send(watch(1, r.id))
	c.next(1)
	c.send(watch(2, r.id))
	c.next(2)
	if n := r.up.open.Load(); n != 2 {
		t.Fatalf("open streams = %d", n)
	}
	c.ws.CloseNow()
	waitFor(t, "remote streams cancelled", func() bool { return r.up.open.Load() == 0 })
	waitFor(t, "routes forgotten", func() bool { return r.routes() == 0 })

	// The link survives for other clients.
	if f := dial(t, r.host).call(getInfo(1, r.id)); f.GetGetInfo() == nil {
		t.Fatalf("get_info after peer left: %v", f)
	}
}

func TestMachineDropFailsInFlightCalls(t *testing.T) {
	r := newRouted(t)
	c := dial(t, r.host)
	c.send(watch(9, r.id))
	c.next(9)

	r.conn.Close() // the SSH stream dies
	f := c.final(9)
	if f.GetError() == nil || !strings.Contains(f.GetError().GetMessage(), "machine disconnected") {
		t.Fatalf("in-flight stream after drop = %v", f)
	}
	if f := c.call(getInfo(10, r.id)); errCode(f) != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("call after drop = %v", f)
	}
	// Cancels for a dead machine are dropped silently, like on a local daemon.
	c.send(cancel(9, r.id))
}

func TestUnknownMachine(t *testing.T) {
	r := newRouted(t)
	c := dial(t, r.host)
	if f := c.call(getInfo(1, "mch_nope")); errCode(f) != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown machine = %v", f)
	}
	// The host's own calls still work on the same connection.
	if f := c.call(getInfo(2, "")); f.GetGetInfo().GetVersion() != "test" {
		t.Fatalf("local get_info = %v", f)
	}
}

func TestCall(t *testing.T) {
	r := newRouted(t)
	ctx := context.Background()
	f, err := r.svc.Call(ctx, r.id, getInfo(123, "ignored"))
	if err != nil || f.GetGetInfo().GetPid() != 42 || !f.End {
		t.Fatalf("Call = %v, %v", f, err)
	}
	// Error replies are frames.
	f, err = r.svc.Call(ctx, r.id, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if err != nil || errCode(f) != avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED {
		t.Fatalf("Call unimplemented = %v, %v", f, err)
	}
	if _, err := r.svc.Call(ctx, "mch_nope", getInfo(1, "")); err == nil {
		t.Fatal("Call to unknown machine succeeded")
	}
	r.conn.Close()
	waitFor(t, "link closed", r.link.isClosed)
	if _, err := r.svc.Call(ctx, r.id, getInfo(1, "")); err == nil {
		t.Fatal("Call after drop succeeded")
	}
}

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
	srv      *rpc.Server
	sock     string
	open     atomic.Int32
	lastID   atomic.Uint64
	flooding atomic.Int32 // running attach_session floods
	floods   atomic.Int32 // attach_session floods ever started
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
	// attach_session floods 64 KiB output frames until cancelled.
	srv.Stream("attach_session", func(ctx context.Context, _ *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		u.floods.Add(1)
		u.flooding.Add(1)
		defer u.flooding.Add(-1)
		chunk := make([]byte, 64<<10)
		for seq := uint64(1); ctx.Err() == nil; seq++ {
			if err := send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionOutput{SessionOutput: &avenv1.SessionOutput{Data: chunk, Seq: seq}}}); err != nil {
				return err
			}
		}
		return ctx.Err()
	})
	u.srv, u.sock = srv, serve(t, srv)
	return u
}

// routed sets up host daemon -> Service -> link -> upstream, with one
// machine "m" attached to the link, and returns the host socket.
type routed struct {
	svc     *Service
	up      *upstream
	link    *link
	id      string
	host    string
	hostSrv *rpc.Server
	conn    net.Conn // the link's byte stream
}

func newRouted(t *testing.T) *routed {
	t.Helper()
	svc, _ := newService(t, Options{})
	m, err := svc.Add(context.Background(), &avenv1.AddMachineRequest{Name: "m", Target: &avenv1.AddMachineRequest_Ssh{Ssh: &avenv1.SshTarget{Host: "example"}}})
	if err != nil {
		t.Fatal(err)
	}
	up := startUpstream(t)
	conn, err := rpc.DialLocal(context.Background(), up.sock)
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
	return &routed{svc: svc, up: up, link: l, id: m.Id, host: serve(t, host), hostSrv: host, conn: conn}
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

func TestStalledPeerDoesNotBlockOthers(t *testing.T) {
	r := newRouted(t)
	stalled, other := dial(t, r.host), dial(t, r.host)

	// stalled starts a firehose and never reads.
	stalled.send(&avenv1.ClientFrame{Id: 1, Machine: r.id, Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{SessionId: "s"}}})
	// floods, not flooding: the flood can fill the stalled queue and be
	// cancelled between two polls.
	waitFor(t, "flood to start", func() bool { return r.up.floods.Load() == 1 })

	// other keeps working while stalled's queue fills, and after it
	// overflows.
	other.send(watch(1, r.id))
	other.next(1)
	for i := uint64(10); i < 20; i++ {
		if f := other.call(getInfo(i, r.id)); f.GetGetInfo() == nil {
			t.Fatalf("other client call %d = %v (link err %v)", i, f, r.link.err)
		}
	}

	// The overflow cancels stalled's stream upstream ...
	waitFor(t, "flood cancelled upstream", func() bool { return r.up.flooding.Load() == 0 })
	// ... and stalled, once it reads again, gets frames and then the error.
	f := stalled.final(1)
	if f.GetError().GetMessage() != msgFellBehind {
		t.Fatalf("stalled client's stream ended with %v", f)
	}

	// other's stream was untouched, and stalled can start new calls.
	if r.up.open.Load() != 1 {
		t.Fatalf("other stream was cancelled: open=%d", r.up.open.Load())
	}
	if f := stalled.call(getInfo(2, r.id)); f.GetGetInfo() == nil {
		t.Fatalf("stalled client after re-attach = %v", f)
	}
}

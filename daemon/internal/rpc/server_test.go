package rpc

import (
	"context"
	"io"
	"log/slog"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestGetInfo(t *testing.T) {
	c := StartTest(t, NewTestServer(t))
	f := c.Call(&avenv1.ClientFrame{Id: 7, Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
	if f.Id != 7 || !f.End || f.GetGetInfo().GetVersion() != "test" {
		t.Fatalf("unexpected frame: %v", f)
	}
}

func TestHeartbeatStreamAndCancel(t *testing.T) {
	c := StartTest(t, NewTestServer(t))
	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchHeartbeat{WatchHeartbeat: &avenv1.WatchHeartbeatRequest{IntervalMs: 100}}})
	for want := uint64(1); want <= 2; want++ {
		f := c.Next(id)
		if f.End || f.GetHeartbeat().GetSeq() != want {
			t.Fatalf("heartbeat %d: unexpected frame: %v", want, f)
		}
	}
	c.Cancel(id)
	for {
		f := c.Next(id)
		if f.End {
			if f.Body != nil {
				t.Fatalf("cancelled stream should end without a body: %v", f)
			}
			return
		}
	}
}

func TestUnknownCall(t *testing.T) {
	c := StartTest(t, NewTestServer(t))
	// Registered nowhere in this test server.
	f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if f.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED {
		t.Fatalf("unexpected frame: %v", f)
	}
}

func TestHandlerErrorsAndOk(t *testing.T) {
	srv := NewTestServer(t)
	srv.Unary("list_projects", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, NotFound("no such thing")
	})
	srv.Unary("remove_project", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, nil
	})
	c := StartTest(t, srv)
	f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if f.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND || f.GetError().GetMessage() != "no such thing" {
		t.Fatalf("unexpected frame: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveProject{RemoveProject: &avenv1.RemoveProjectRequest{}}})
	if f.GetOk() == nil {
		t.Fatalf("want Ok, got %v", f)
	}
}

func TestRegisterUnknownCallPanics(t *testing.T) {
	defer func() {
		if recover() == nil {
			t.Fatal("expected panic")
		}
	}()
	NewTestServer(t).Unary("no_such_call", nil)
}

func TestSecondDaemonRefused(t *testing.T) {
	dir, err := os.MkdirTemp("", "aven")
	if err != nil {
		t.Fatal(err)
	}
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "d.sock")
	if runtime.GOOS == "windows" {
		sock = pipePrefix + "aven-test-" + filepath.Base(dir)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go NewTestServer(t).ServeLocal(ctx, sock)
	for i := 0; ; i++ {
		if c, err := DialLocal(context.Background(), sock); err == nil {
			c.Close()
			break
		}
		if i == 200 {
			t.Fatal("first server did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	other := NewServer(&avenv1.GetInfoResponse{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err := other.ServeLocal(context.Background(), sock); err != ErrAlreadyRunning {
		t.Fatalf("got %v, want ErrAlreadyRunning", err)
	}
}

type echoRouter struct{ got chan *avenv1.ClientFrame }

func (r echoRouter) Forward(p *Peer, f *avenv1.ClientFrame) {
	r.got <- f
	p.Send(&avenv1.ServerFrame{Id: f.Id, End: true, Body: &avenv1.ServerFrame_Ok{Ok: &avenv1.Ok{}}})
}

func TestMachineFramesGoToRouter(t *testing.T) {
	srv := NewTestServer(t)
	c := StartTest(t, srv)
	f := c.Call(&avenv1.ClientFrame{Machine: "mch_x", Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
	if f.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("without router: %v", f)
	}
	r := echoRouter{got: make(chan *avenv1.ClientFrame, 1)}
	srv.SetRouter(r)
	f = c.Call(&avenv1.ClientFrame{Machine: "mch_x", Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
	if f.GetOk() == nil || (<-r.got).Machine != "mch_x" {
		t.Fatalf("with router: %v", f)
	}
}

// Cancelling a stream while it is busy writing must end only that stream,
// never the connection.
func TestCancelBusyStreamKeepsConnection(t *testing.T) {
	srv := NewTestServer(t)
	payload := make([]byte, 256<<10)
	srv.Stream("watch_events", func(ctx context.Context, _ *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		for {
			f := &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionOutput{SessionOutput: &avenv1.SessionOutput{Data: payload}}}
			if err := send(f); err != nil {
				return err
			}
		}
	})
	c := StartTest(t, srv)
	for round := 0; round < 20; round++ {
		id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchEvents{WatchEvents: &avenv1.WatchEventsRequest{}}})
		c.Next(id)
		c.Cancel(id)
		for !c.Next(id).End {
		}
		f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
		if f.GetGetInfo() == nil {
			t.Fatalf("round %d: connection broken: %v", round, f)
		}
	}
}

func TestInProcessCall(t *testing.T) {
	srv := NewTestServer(t)
	srv.Unary("list_projects", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		if !IsLocal(ctx) {
			return nil, InvalidArgument("not local")
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ProjectList{ProjectList: &avenv1.ProjectList{}}}, nil
	})
	srv.Unary("remove_project", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, NotFound("gone")
	})
	remote := WithOrigin(context.Background(), Origin{Remote: true})
	f, err := srv.Call(remote, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if err != nil || f.GetProjectList() == nil {
		t.Fatalf("list: %v %v", f, err)
	}
	_, err = srv.Call(context.Background(), &avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveProject{RemoveProject: &avenv1.RemoveProjectRequest{}}})
	if e, ok := err.(*Error); !ok || e.Code != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("remove: %v", err)
	}
	// Streams are not unary.
	_, err = srv.Call(context.Background(), &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchHeartbeat{WatchHeartbeat: &avenv1.WatchHeartbeatRequest{}}})
	if e, ok := err.(*Error); !ok || e.Code != avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED {
		t.Fatalf("stream: %v", err)
	}
	// CallAs keeps the caller's origin: a paired device stays one.
	_, err = srv.CallAs(context.Background(), Origin{Remote: true, DeviceID: "dev_1"}, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if e, ok := err.(*Error); !ok || e.Message != "not local" {
		t.Fatalf("call as device: %v", err)
	}
	if f, err := srv.CallAs(remote, Origin{}, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}}); err != nil || f.GetProjectList() == nil {
		t.Fatalf("call as local: %v %v", f, err)
	}
}

// A paired device can neither call a local-only call nor have it
// forwarded to another machine, where it would arrive as the host's own.
func TestLocalOnlyCallsAreNotForwardedForDevices(t *testing.T) {
	srv := NewTestServer(t)
	srv.UnaryLocal("get_telegram", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, nil
	})
	r := echoRouter{got: make(chan *avenv1.ClientFrame, 4)}
	srv.SetRouter(r)

	hs := httptest.NewServer(srv.HandlerFor(Origin{DeviceID: "dev_1", Address: "100.64.0.2"}))
	t.Cleanup(hs.Close)
	ws, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(hs.URL, "http"), &websocket.DialOptions{Subprotocols: []string{Subprotocol}})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	phone := &TestClient{t: t, ws: ws}

	tg := func(machine string) *avenv1.ClientFrame {
		return &avenv1.ClientFrame{Machine: machine, Call: &avenv1.ClientFrame_GetTelegram{GetTelegram: &avenv1.GetTelegramRequest{}}}
	}
	for _, m := range []string{"", "mch_x"} {
		if f := phone.Call(tg(m)); f.GetError().GetMessage() != "local only" {
			t.Fatalf("device, machine %q: %v", m, f)
		}
	}
	if len(r.got) != 0 {
		t.Fatal("forwarded a local-only call for a device")
	}
	// Other calls still go through; the local client may forward it.
	if f := phone.Call(&avenv1.ClientFrame{Machine: "mch_x", Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}); f.GetOk() == nil {
		t.Fatalf("device get_info: %v", f)
	}
	local := StartTest(t, srv)
	if f := local.Call(tg("mch_x")); f.GetOk() == nil {
		t.Fatalf("local forward: %v", f)
	}
	if f := local.Call(tg("")); f.GetOk() == nil {
		t.Fatalf("local call: %v", f)
	}
}

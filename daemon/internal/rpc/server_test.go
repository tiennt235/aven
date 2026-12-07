package rpc

import (
	"context"
	"io"
	"log/slog"
	"net"
	"os"
	"path/filepath"
	"testing"
	"time"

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
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go NewTestServer(t).ServeUnix(ctx, sock)
	for i := 0; ; i++ {
		if c, err := net.Dial("unix", sock); err == nil {
			c.Close()
			break
		}
		if i == 200 {
			t.Fatal("first server did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	other := NewServer(&avenv1.GetInfoResponse{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err := other.ServeUnix(context.Background(), sock); err != ErrAlreadyRunning {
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

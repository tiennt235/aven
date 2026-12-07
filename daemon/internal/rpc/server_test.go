package rpc

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func startServer(t *testing.T) string {
	t.Helper()
	// Short dir: unix socket paths are limited to ~104 bytes on macOS.
	dir, err := os.MkdirTemp("", "aven")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "d.sock")

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	srv := NewServer(&avenv1.GetInfoResponse{Version: "test", ProtocolVersion: 1}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	go func() { done <- srv.ServeUnix(ctx, sock) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("serve: %v", err)
		}
	})
	for i := 0; i < 100; i++ {
		if c, err := net.Dial("unix", sock); err == nil {
			c.Close()
			return sock
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("server did not start")
	return ""
}

func dial(t *testing.T, sock string) *websocket.Conn {
	t.Helper()
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", sock)
		},
	}}
	ws, _, err := websocket.Dial(context.Background(), "ws://avend"+Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ws.CloseNow() })
	return ws
}

func send(t *testing.T, ws *websocket.Conn, f *avenv1.ClientFrame) {
	t.Helper()
	b, err := proto.Marshal(f)
	if err != nil {
		t.Fatal(err)
	}
	if err := ws.Write(context.Background(), websocket.MessageBinary, b); err != nil {
		t.Fatal(err)
	}
}

func recv(t *testing.T, ws *websocket.Conn) *avenv1.ServerFrame {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	_, b, err := ws.Read(ctx)
	if err != nil {
		t.Fatal(err)
	}
	f := &avenv1.ServerFrame{}
	if err := proto.Unmarshal(b, f); err != nil {
		t.Fatal(err)
	}
	return f
}

func TestGetInfo(t *testing.T) {
	ws := dial(t, startServer(t))
	send(t, ws, &avenv1.ClientFrame{Id: 7, Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}})
	f := recv(t, ws)
	if f.Id != 7 || !f.End || f.GetGetInfo().GetVersion() != "test" {
		t.Fatalf("unexpected frame: %v", f)
	}
}

func TestHeartbeatStreamAndCancel(t *testing.T) {
	ws := dial(t, startServer(t))
	send(t, ws, &avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_WatchHeartbeat{WatchHeartbeat: &avenv1.WatchHeartbeatRequest{IntervalMs: 100}}})
	for want := uint64(1); want <= 2; want++ {
		f := recv(t, ws)
		if f.Id != 1 || f.End || f.GetHeartbeat().GetSeq() != want {
			t.Fatalf("heartbeat %d: unexpected frame: %v", want, f)
		}
	}
	send(t, ws, &avenv1.ClientFrame{Id: 2, Call: &avenv1.ClientFrame_Cancel{Cancel: &avenv1.CancelRequest{TargetId: 1}}})
	for {
		f := recv(t, ws)
		if f.Id != 1 {
			t.Fatalf("unexpected frame: %v", f)
		}
		if f.End {
			if f.Body != nil {
				t.Fatalf("cancelled stream should end without a body: %v", f)
			}
			return
		}
	}
}

func TestUnknownCall(t *testing.T) {
	ws := dial(t, startServer(t))
	send(t, ws, &avenv1.ClientFrame{Id: 3})
	f := recv(t, ws)
	if !f.End || f.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED {
		t.Fatalf("unexpected frame: %v", f)
	}
}

func TestSecondDaemonRefused(t *testing.T) {
	sock := startServer(t)
	srv := NewServer(&avenv1.GetInfoResponse{}, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err := srv.ServeUnix(context.Background(), sock); err != ErrAlreadyRunning {
		t.Fatalf("got %v, want ErrAlreadyRunning", err)
	}
}

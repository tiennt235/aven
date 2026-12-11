package rpc

import (
	"context"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// TestClient drives a Server over a real unix socket. Packages use it to
// test their handlers end to end:
//
//	srv := rpc.NewTestServer(t)
//	mySvc.Register(srv)
//	c := rpc.StartTest(t, srv)
//	resp := c.Call(&avenv1.ClientFrame{Call: ...})
type TestClient struct {
	// Timeout bounds each Next wait; zero means 10s.
	Timeout time.Duration

	t      *testing.T
	ws     *websocket.Conn
	nextID uint64
	// Frames read while waiting for another id.
	backlog []*avenv1.ServerFrame
}

// NewTestServer returns a server with a discarded log, for tests.
func NewTestServer(t *testing.T) *Server {
	t.Helper()
	return NewServer(&avenv1.GetInfoResponse{Version: "test", ProtocolVersion: 1}, slog.New(slog.NewTextHandler(io.Discard, nil)))
}

// StartTest serves srv on a temp local endpoint (a unix socket, or a
// named pipe on Windows) and connects a client to it.
func StartTest(t *testing.T, srv *Server) *TestClient {
	t.Helper()
	return StartTestAt(t, srv, TestSocket(t))
}

// TestSocket returns a fresh local endpoint address for StartTestAt, for
// tests whose handlers need to know it before serving starts.
func TestSocket(t *testing.T) string {
	t.Helper()
	// Short dir: unix socket paths are limited to ~104 bytes on macOS.
	dir, err := os.MkdirTemp("", "aven")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	if runtime.GOOS == "windows" {
		return pipePrefix + "aven-test-" + filepath.Base(dir)
	}
	return filepath.Join(dir, "d.sock")
}

// StartTestAt is StartTest on the endpoint sock (see TestSocket).
func StartTestAt(t *testing.T, srv *Server, sock string) *TestClient {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.ServeLocal(ctx, sock) }()
	t.Cleanup(func() {
		cancel()
		if err := <-done; err != nil {
			t.Errorf("serve: %v", err)
		}
	})
	for i := 0; ; i++ {
		if c, err := DialLocal(context.Background(), sock); err == nil {
			c.Close()
			break
		}
		if i == 200 {
			t.Fatal("server did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	return DialTest(t, sock)
}

// DialTest connects another client to a server StartTestAt serves on sock.
func DialTest(t *testing.T, sock string) *TestClient {
	t.Helper()
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return DialLocal(ctx, sock)
		},
	}}
	ws, _, err := websocket.Dial(context.Background(), "ws://avend"+Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		t.Fatal(err)
	}
	ws.SetReadLimit(maxFrameBytes)
	t.Cleanup(func() { ws.CloseNow() })
	return &TestClient{t: t, ws: ws}
}

// StartDeviceTest serves srv to one paired device with origin o (as
// remote access does, over TCP) and connects it.
func StartDeviceTest(t *testing.T, srv *Server, o Origin) *TestClient {
	t.Helper()
	hs := httptest.NewServer(srv.HandlerFor(o))
	t.Cleanup(hs.Close)
	ws, _, err := websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(hs.URL, "http")+Path, &websocket.DialOptions{Subprotocols: []string{Subprotocol}})
	if err != nil {
		t.Fatal(err)
	}
	ws.SetReadLimit(maxFrameBytes)
	t.Cleanup(func() { ws.CloseNow() })
	return &TestClient{t: t, ws: ws}
}

// Close drops the connection, as a client that went away.
func (c *TestClient) Close() { c.ws.CloseNow() }

// Send sends f with a fresh id (unless f.Id is set) and returns the id.
func (c *TestClient) Send(f *avenv1.ClientFrame) uint64 {
	c.t.Helper()
	if f.Id == 0 {
		c.nextID++
		f.Id = c.nextID + 1000
	}
	b, err := proto.Marshal(f)
	if err != nil {
		c.t.Fatal(err)
	}
	if err := c.ws.Write(context.Background(), websocket.MessageBinary, b); err != nil {
		c.t.Fatal(err)
	}
	return f.Id
}

// Next returns the next frame for id, waiting up to Timeout (10s).
func (c *TestClient) Next(id uint64) *avenv1.ServerFrame {
	c.t.Helper()
	for i, f := range c.backlog {
		if f.Id == id {
			c.backlog = append(c.backlog[:i], c.backlog[i+1:]...)
			return f
		}
	}
	wait := c.Timeout
	if wait == 0 {
		wait = 10 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), wait)
	defer cancel()
	for {
		_, b, err := c.ws.Read(ctx)
		if err != nil {
			c.t.Fatalf("waiting for frame %d: %v", id, err)
		}
		f := &avenv1.ServerFrame{}
		if err := proto.Unmarshal(b, f); err != nil {
			c.t.Fatal(err)
		}
		if f.Id == id {
			return f
		}
		c.backlog = append(c.backlog, f)
	}
}

// Call sends f and returns its final frame.
func (c *TestClient) Call(f *avenv1.ClientFrame) *avenv1.ServerFrame {
	c.t.Helper()
	id := c.Send(f)
	for {
		r := c.Next(id)
		if r.End {
			return r
		}
	}
}

// Cancel stops the stream started by id.
func (c *TestClient) Cancel(id uint64) {
	c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_Cancel{Cancel: &avenv1.CancelRequest{TargetId: id}}})
}

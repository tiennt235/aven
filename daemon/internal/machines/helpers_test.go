package machines

import (
	"context"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// serve runs srv on a temp unix socket and returns its path.
func serve(t *testing.T, srv *rpc.Server) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "avm")
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "d.sock")
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() {
		srv.ServeUnix(ctx, sock)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
		os.RemoveAll(dir)
	})
	for i := 0; ; i++ {
		if c, err := net.Dial("unix", sock); err == nil {
			c.Close()
			return sock
		}
		if i == 200 {
			t.Fatal("server did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// client is a raw protocol client that can be closed mid-test.
type client struct {
	t       *testing.T
	ws      *websocket.Conn
	backlog []*avenv1.ServerFrame
}

func dial(t *testing.T, sock string) *client {
	t.Helper()
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", sock)
		},
	}}
	ws, _, err := websocket.Dial(context.Background(), "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		t.Fatal(err)
	}
	ws.SetReadLimit(maxFrameBytes)
	t.Cleanup(func() { ws.CloseNow() })
	return &client{t: t, ws: ws}
}

func (c *client) send(f *avenv1.ClientFrame) {
	c.t.Helper()
	b, err := proto.Marshal(f)
	if err != nil {
		c.t.Fatal(err)
	}
	if err := c.ws.Write(context.Background(), websocket.MessageBinary, b); err != nil {
		c.t.Fatal(err)
	}
}

func (c *client) next(id uint64) *avenv1.ServerFrame {
	c.t.Helper()
	for i, f := range c.backlog {
		if f.Id == id {
			c.backlog = append(c.backlog[:i], c.backlog[i+1:]...)
			return f
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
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

// final reads frames for id until end.
func (c *client) final(id uint64) *avenv1.ServerFrame {
	c.t.Helper()
	for {
		if f := c.next(id); f.End {
			return f
		}
	}
}

func (c *client) call(f *avenv1.ClientFrame) *avenv1.ServerFrame {
	c.t.Helper()
	c.send(f)
	return c.final(f.Id)
}

func newService(t *testing.T, opts Options) (*Service, *events.Bus) {
	t.Helper()
	if opts.SSHDir == "" {
		opts.SSHDir = t.TempDir()
	}
	bus := events.New()
	s, err := New(context.Background(), store.OpenTest(t), bus, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s, bus
}

// waitFor polls cond until it holds. The deadline is generous so a
// loaded machine (go test ./... runs packages in parallel) does not fail
// tests that are only slow.
func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func getInfo(id uint64, machine string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Id: id, Machine: machine, Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}
}

func errCode(f *avenv1.ServerFrame) avenv1.ErrorCode { return f.GetError().GetCode() }

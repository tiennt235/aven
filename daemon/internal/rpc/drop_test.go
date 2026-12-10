package rpc

import (
	"context"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// A DropOnStop stop (hand-off) lets running unary calls answer, runs no
// call that arrives after it, and closes with StatusServiceRestart, so a
// client without an answer knows its call was not run.
func TestDropOnStopAnswersRunningCallsAndRefusesNew(t *testing.T) {
	srv := NewTestServer(t)
	release := make(chan struct{})
	var runs atomic.Int32
	srv.Unary("report_agent_hook", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		if runs.Add(1) == 1 {
			<-release
		}
		return nil, nil
	})
	sock := TestSocket(t)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.ServeLocal(ctx, sock) }()
	defer func() { cancel(); <-done }()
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
	c1, c2 := DialTest(t, sock), DialTest(t, sock)
	call := &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReportAgentHook{ReportAgentHook: &avenv1.ReportAgentHookRequest{AgentId: "a", Event: "Stop"}}}
	slow := c1.Send(proto.Clone(call).(*avenv1.ClientFrame))
	for runs.Load() == 0 {
		time.Sleep(time.Millisecond)
	}
	srv.DropOnStop()
	cancel()
	time.Sleep(50 * time.Millisecond) // the stop has begun
	c2.Send(proto.Clone(call).(*avenv1.ClientFrame))
	time.Sleep(50 * time.Millisecond)
	close(release)

	read := func(c *TestClient) (*avenv1.ServerFrame, error) {
		rctx, rcancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer rcancel()
		_, b, err := c.ws.Read(rctx)
		if err != nil {
			return nil, err
		}
		f := &avenv1.ServerFrame{}
		return f, proto.Unmarshal(b, f)
	}
	if f, err := read(c1); err != nil || f.Id != slow || f.GetError() != nil {
		t.Fatalf("running call: %v, %v", f, err)
	}
	if _, err := read(c1); websocket.CloseStatus(err) != StatusServiceRestart {
		t.Fatalf("c1 close: %v", err)
	}
	if f, err := read(c2); websocket.CloseStatus(err) != StatusServiceRestart {
		t.Fatalf("c2: %v, %v", f, err)
	}
	if n := runs.Load(); n != 1 {
		t.Fatalf("%d calls ran", n)
	}
}

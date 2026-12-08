package events

import (
	"context"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func TestWatchEvents(t *testing.T) {
	bus := New()
	srv := rpc.NewTestServer(t)
	bus.Register(srv)
	c := rpc.StartTest(t, srv)
	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchEvents{WatchEvents: &avenv1.WatchEventsRequest{}}})
	// Publish until the subscription is live and the event arrives.
	done := make(chan *avenv1.ServerFrame, 1)
	go func() { done <- c.Next(id) }()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		for ctx.Err() == nil {
			bus.Publish(&avenv1.Event{Kind: &avenv1.Event_ProjectRemoved{ProjectRemoved: "prj_1"}})
		}
	}()
	f := <-done
	if f.GetEvent().GetProjectRemoved() != "prj_1" {
		t.Fatalf("unexpected frame: %v", f)
	}
}

func TestSlowSubscriberDropped(t *testing.T) {
	bus := New()
	ch := bus.Subscribe(context.Background())
	for i := 0; i < bufferSize+1; i++ {
		bus.Publish(&avenv1.Event{})
	}
	n := 0
	for range ch {
		n++
	}
	if n != bufferSize {
		t.Fatalf("got %d buffered events, want %d then close", n, bufferSize)
	}
}

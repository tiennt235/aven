// Package events fans state changes out to every client watching the
// daemon (WatchEvents). Services publish after each change they commit.
package events

import (
	"context"
	"sync"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const bufferSize = 256

// Bus is safe for concurrent use. The zero value is not usable; use New.
type Bus struct {
	mu   sync.Mutex
	subs map[chan *avenv1.Event]struct{}
}

func New() *Bus {
	return &Bus{subs: map[chan *avenv1.Event]struct{}{}}
}

// Publish never blocks. A subscriber that falls more than bufferSize events
// behind is dropped; its stream ends and the client must re-list.
func (b *Bus) Publish(e *avenv1.Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for ch := range b.subs {
		select {
		case ch <- e:
		default:
			delete(b.subs, ch)
			close(ch)
		}
	}
}

// Subscribe returns a channel of events until ctx is done (or the
// subscriber is dropped), after which the channel is closed.
func (b *Bus) Subscribe(ctx context.Context) <-chan *avenv1.Event {
	ch := make(chan *avenv1.Event, bufferSize)
	b.mu.Lock()
	b.subs[ch] = struct{}{}
	b.mu.Unlock()
	go func() {
		<-ctx.Done()
		b.mu.Lock()
		defer b.mu.Unlock()
		if _, ok := b.subs[ch]; ok {
			delete(b.subs, ch)
			close(ch)
		}
	}()
	return ch
}

// Register serves watch_events.
func (b *Bus) Register(s *rpc.Server) {
	s.Stream("watch_events", func(ctx context.Context, _ *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		for e := range b.Subscribe(ctx) {
			if err := send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_Event{Event: e}}); err != nil {
				return err
			}
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "event stream fell behind; re-list and watch again")
	})
}

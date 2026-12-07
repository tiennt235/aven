package machines

import (
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Bounds on frames queued for one client of one machine. A client that
// falls further behind loses its forwarded calls instead of growing the
// queue without limit.
const (
	maxOutboxBytes  = 8 << 20
	maxOutboxFrames = 4096
)

const msgFellBehind = "client fell behind; re-attach"

// outbox queues relayed frames for one client; drain writes them on its
// own goroutine. Guarded by link.mu.
type outbox struct {
	peer   *rpc.Peer
	frames []*avenv1.ServerFrame
	bytes  int
	wake   chan struct{} // cap 1
}

func (ob *outbox) push(f *avenv1.ServerFrame) {
	ob.frames = append(ob.frames, f)
	ob.bytes += proto.Size(f)
	select {
	case ob.wake <- struct{}{}:
	default:
	}
}

// pushLocked queues f for ob's client, failing the client's calls if its
// queue is over the bounds.
func (l *link) pushLocked(ob *outbox, f *avenv1.ServerFrame) {
	ob.push(f)
	if ob.bytes <= maxOutboxBytes && len(ob.frames) <= maxOutboxFrames {
		return
	}
	// Every call with frames still queued, or still open, ends with an
	// error; the queued frames are dropped and open calls are cancelled
	// upstream. Other clients are not affected.
	failed := map[uint64]bool{}
	var order []uint64
	note := func(id uint64) {
		if !failed[id] {
			failed[id] = true
			order = append(order, id)
		}
	}
	for _, q := range ob.frames {
		note(q.Id)
	}
	for key, up := range l.byClient {
		if key.peer != ob.peer {
			continue
		}
		note(key.id)
		delete(l.byClient, key)
		delete(l.routes, up)
		l.enqueueLocked(cancelFrame(up))
	}
	ob.frames, ob.bytes = nil, 0
	for _, id := range order {
		ob.push(errorFrame(id, avenv1.ErrorCode_ERROR_CODE_INTERNAL, msgFellBehind))
	}
}

// drain writes ob's frames to its client until the client disconnects,
// or the link closes and the last frames are out.
func (l *link) drain(ob *outbox) {
	for {
		select {
		case <-ob.peer.Context().Done():
			l.mu.Lock()
			l.dropPeerLocked(ob.peer)
			l.mu.Unlock()
			return
		case <-ob.wake:
		case <-l.done:
		}
		l.mu.Lock()
		batch := ob.frames
		ob.frames, ob.bytes = nil, 0
		l.mu.Unlock()
		for _, f := range batch {
			if ob.peer.Send(f) != nil {
				break // the client is gone; its context ends the loop
			}
		}
		l.mu.Lock()
		finished := l.closed && len(ob.frames) == 0
		if finished {
			delete(l.peers, ob.peer)
		}
		l.mu.Unlock()
		if finished {
			return
		}
	}
}

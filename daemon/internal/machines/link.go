package machines

import (
	"context"
	"errors"
	"net"
	"net/http"
	"sync"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const maxFrameBytes = 16 << 20

// errDisconnected fails calls whose machine connection dropped.
var errDisconnected = errors.New("machine disconnected")

// link is one WebSocket connection to a remote avend, shared by every
// client of that machine. Each forwarded call gets a fresh upstream id;
// routes map it back to the client and its original id.
type link struct {
	ws *websocket.Conn

	mu       sync.Mutex
	nextID   uint64
	routes   map[uint64]*route     // upstream id -> destination
	byClient map[clientKey]uint64  // client call -> upstream id
	peers    map[*rpc.Peer]*outbox // per-client outbound queues
	queue    []*avenv1.ClientFrame
	closed   bool
	err      error

	wake chan struct{} // cap 1: queue is non-empty
	done chan struct{} // closed by close
}

type clientKey struct {
	peer *rpc.Peer
	id   uint64
}

// route is where upstream frames for one call go: a client (peer set) or
// an internal call waiting on reply, which also gets the frames before the
// final one when frames is set.
type route struct {
	peer     *rpc.Peer
	clientID uint64
	reply    chan *avenv1.ServerFrame
	frames   chan *avenv1.ServerFrame
}

// dialLink speaks WebSocket (HTTP upgrade on rpc.Path) over conn, which
// is a byte stream to a remote daemon's socket, and starts the link.
func dialLink(ctx context.Context, conn net.Conn) (*link, error) {
	used := false
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(context.Context, string, string) (net.Conn, error) {
			if used {
				return nil, errors.New("machines: the link stream can only be dialled once")
			}
			used = true
			return conn, nil
		},
	}}
	ws, _, err := websocket.Dial(ctx, "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		conn.Close()
		return nil, err
	}
	ws.SetReadLimit(maxFrameBytes)
	l := &link{
		ws:       ws,
		routes:   map[uint64]*route{},
		byClient: map[clientKey]uint64{},
		peers:    map[*rpc.Peer]*outbox{},
		wake:     make(chan struct{}, 1),
		done:     make(chan struct{}),
	}
	go l.readLoop()
	go l.writeLoop()
	return l, nil
}

// forward sends a client frame upstream. It never blocks on the network:
// frames are queued and written in order by writeLoop.
func (l *link) forward(p *rpc.Peer, f *avenv1.ClientFrame) {
	if c := f.GetCancel(); c != nil {
		l.mu.Lock()
		up, ok := l.byClient[clientKey{p, c.GetTargetId()}]
		if ok {
			l.enqueueLocked(cancelFrame(up))
		}
		l.mu.Unlock()
		return
	}

	key := clientKey{p, f.Id}
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		sendError(p, f.Id, avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "machine "+f.Machine+" is not connected")
		return
	}
	if _, dup := l.byClient[key]; dup {
		l.mu.Unlock()
		sendError(p, f.Id, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "call id already in use")
		return
	}
	l.nextID++
	up := l.nextID
	l.routes[up] = &route{peer: p, clientID: f.Id}
	l.byClient[key] = up
	if l.peers[p] == nil {
		ob := &outbox{peer: p, wake: make(chan struct{}, 1)}
		l.peers[p] = ob
		go l.drain(ob)
	}
	// The rpc server is done with f once Forward returns, so rewrite it
	// in place rather than copy (terminal input is frequent).
	f.Id, f.Machine = up, ""
	l.enqueueLocked(f)
	l.mu.Unlock()
}

// call sends one call for the host itself and returns its final frame.
// When ctx carries a paired device's call (an assistant action a phone
// confirmed), the frame is marked for that device, so the remote applies
// the device's limits.
func (l *link) call(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	return l.stream(ctx, f, nil)
}

// streamBuffer is how many frames of a host's own stream wait for its
// reader before the oldest are dropped.
const streamBuffer = 64

// stream is call for a streaming call: each gets the frames before the
// final one, in order, on this goroutine. A reader that falls behind loses
// the oldest waiting frames, never the newest, rather than hold up the
// machine's other clients.
func (l *link) stream(ctx context.Context, f *avenv1.ClientFrame, each func(*avenv1.ServerFrame)) (*avenv1.ServerFrame, error) {
	f = proto.Clone(f).(*avenv1.ClientFrame)
	f.ForwardedFor = nil
	rpc.MarkForwarded(ctx, f)
	reply := make(chan *avenv1.ServerFrame, 1)
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, errDisconnected
	}
	l.nextID++
	up := l.nextID
	r := &route{reply: reply}
	if each != nil {
		r.frames = make(chan *avenv1.ServerFrame, streamBuffer)
	}
	l.routes[up] = r
	f.Id, f.Machine = up, ""
	l.enqueueLocked(f)
	l.mu.Unlock()

	for {
		select {
		case fr := <-r.frames: // nil, so never ready, for a unary call
			each(fr)
		case end := <-reply:
			// Frames before the final one were queued before it.
			for {
				select {
				case fr := <-r.frames:
					each(fr)
					continue
				default:
				}
				return end, nil
			}
		case <-l.done:
			return nil, errDisconnected
		case <-ctx.Done():
			l.mu.Lock()
			if _, open := l.routes[up]; open {
				delete(l.routes, up)
				l.enqueueLocked(cancelFrame(up))
			}
			l.mu.Unlock()
			return nil, ctx.Err()
		}
	}
}

// dropPeerLocked forgets a disconnected client and cancels its open
// upstream calls.
func (l *link) dropPeerLocked(p *rpc.Peer) {
	delete(l.peers, p)
	for key, up := range l.byClient {
		if key.peer != p {
			continue
		}
		delete(l.byClient, key)
		delete(l.routes, up)
		if !l.closed {
			l.enqueueLocked(cancelFrame(up))
		}
	}
}

func (l *link) enqueueLocked(f *avenv1.ClientFrame) {
	l.queue = append(l.queue, f)
	select {
	case l.wake <- struct{}{}:
	default:
	}
}

func (l *link) writeLoop() {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		<-l.done
		cancel()
	}()
	for {
		select {
		case <-l.done:
			return
		case <-l.wake:
		}
		l.mu.Lock()
		batch := l.queue
		l.queue = nil
		l.mu.Unlock()
		for _, f := range batch {
			b, err := proto.Marshal(f)
			if err == nil {
				err = l.ws.Write(ctx, websocket.MessageBinary, b)
			}
			if err != nil {
				l.close(err)
				return
			}
		}
	}
}

func (l *link) readLoop() {
	for {
		typ, b, err := l.ws.Read(context.Background())
		if err != nil {
			l.close(err)
			return
		}
		f := &avenv1.ServerFrame{}
		if typ != websocket.MessageBinary || proto.Unmarshal(b, f) != nil {
			l.close(errors.New("machines: bad frame from remote daemon"))
			return
		}
		l.mu.Lock()
		r := l.routes[f.Id]
		if r != nil && f.End {
			delete(l.routes, f.Id)
			if r.peer != nil {
				delete(l.byClient, clientKey{r.peer, r.clientID})
			}
		}
		if r != nil && r.peer != nil {
			// Queued, not sent: a slow client must not hold up the
			// machine's other clients.
			f.Id = r.clientID
			if ob := l.peers[r.peer]; ob != nil {
				l.pushLocked(ob, f)
			}
		}
		l.mu.Unlock()
		if r != nil && r.peer == nil {
			if f.End {
				r.reply <- f
			} else if r.frames != nil {
				r.push(f)
			}
		}
		// r == nil: a late frame for a cancelled or abandoned call.
	}
}

// push queues a frame for an internal stream, dropping the oldest when
// full. Only readLoop calls it.
func (r *route) push(f *avenv1.ServerFrame) {
	for {
		select {
		case r.frames <- f:
			return
		default:
		}
		select {
		case <-r.frames:
		default:
		}
	}
}

// close ends the link and fails every call still open on it, so clients
// see the drop and re-attach once the machine reconnects.
func (l *link) close(err error) {
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return
	}
	l.closed, l.err = true, err
	for _, r := range l.routes {
		if ob := l.peers[r.peer]; r.peer != nil && ob != nil {
			ob.push(errorFrame(r.clientID, avenv1.ErrorCode_ERROR_CODE_INTERNAL, errDisconnected.Error()))
		}
	}
	l.routes, l.byClient, l.queue = map[uint64]*route{}, map[clientKey]uint64{}, nil
	l.mu.Unlock()
	// The outboxes deliver those errors, then their goroutines exit.
	close(l.done)
	l.ws.CloseNow()
}

func (l *link) isClosed() bool {
	select {
	case <-l.done:
		return true
	default:
		return false
	}
}

func cancelFrame(target uint64) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_Cancel{Cancel: &avenv1.CancelRequest{TargetId: target}}}
}

func sendError(p *rpc.Peer, id uint64, code avenv1.ErrorCode, msg string) {
	_ = p.Send(errorFrame(id, code, msg))
}

func errorFrame(id uint64, code avenv1.ErrorCode, msg string) *avenv1.ServerFrame {
	return &avenv1.ServerFrame{Id: id, End: true, Body: &avenv1.ServerFrame_Error{Error: &avenv1.Error{Code: code, Message: msg}}}
}

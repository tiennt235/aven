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
	routes   map[uint64]*route    // upstream id -> destination
	byClient map[clientKey]uint64 // client call -> upstream id
	watched  map[*rpc.Peer]bool   // peers with a disconnect watcher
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
// an internal call waiting on reply.
type route struct {
	peer     *rpc.Peer
	clientID uint64
	reply    chan *avenv1.ServerFrame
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
		watched:  map[*rpc.Peer]bool{},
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
	if !l.watched[p] {
		l.watched[p] = true
		go l.watchPeer(p)
	}
	// The rpc server is done with f once Forward returns, so rewrite it
	// in place rather than copy (terminal input is frequent).
	f.Id, f.Machine = up, ""
	l.enqueueLocked(f)
	l.mu.Unlock()
}

// call sends one call for the host itself and returns its final frame.
func (l *link) call(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	f = proto.Clone(f).(*avenv1.ClientFrame)
	reply := make(chan *avenv1.ServerFrame, 1)
	l.mu.Lock()
	if l.closed {
		l.mu.Unlock()
		return nil, errDisconnected
	}
	l.nextID++
	up := l.nextID
	l.routes[up] = &route{reply: reply}
	f.Id, f.Machine = up, ""
	l.enqueueLocked(f)
	l.mu.Unlock()

	select {
	case r := <-reply:
		return r, nil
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

// watchPeer cancels a client's open upstream calls when it disconnects.
func (l *link) watchPeer(p *rpc.Peer) {
	select {
	case <-l.done:
		return
	case <-p.Context().Done():
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	delete(l.watched, p)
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
		l.mu.Unlock()
		switch {
		case r == nil:
			// Late frame for a cancelled or abandoned call.
		case r.peer != nil:
			// A slow client holds up this machine's other frames; the
			// client's WebSocket write applies the same backpressure to a
			// local daemon's streams.
			f.Id = r.clientID
			_ = r.peer.Send(f)
		case f.End:
			r.reply <- f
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
	routes := l.routes
	l.routes, l.byClient, l.queue = map[uint64]*route{}, map[clientKey]uint64{}, nil
	l.mu.Unlock()
	close(l.done)
	l.ws.CloseNow()
	for _, r := range routes {
		if r.peer != nil {
			sendError(r.peer, r.clientID, avenv1.ErrorCode_ERROR_CODE_INTERNAL, errDisconnected.Error())
		}
	}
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
	_ = p.Send(&avenv1.ServerFrame{Id: id, End: true, Body: &avenv1.ServerFrame_Error{Error: &avenv1.Error{Code: code, Message: msg}}})
}

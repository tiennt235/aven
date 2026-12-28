// Package rpc serves the Aven wire protocol: protobuf frames over WebSocket.
//
// Services register a handler per ClientFrame call (the oneof field name,
// e.g. "list_projects"). Unary handlers return one body; stream handlers
// send any number of frames until they return or the client cancels.
package rpc

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"
	"google.golang.org/protobuf/reflect/protoreflect"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Path is the HTTP path of the WebSocket endpoint.
const Path = "/rpc"

const maxFrameBytes = 16 << 20

// ErrAlreadyRunning means another daemon is serving the socket.
var ErrAlreadyRunning = errors.New("another avend is already listening on this socket")

// UnaryFunc answers one call. Return a frame with Body set, or nil for Ok.
type UnaryFunc func(ctx context.Context, req *avenv1.ClientFrame) (*avenv1.ServerFrame, error)

// StreamFunc sends frames (Body set; id and end are filled in) until it
// returns. ctx is cancelled when the client cancels or disconnects.
type StreamFunc func(ctx context.Context, req *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error

// Error is returned by handlers to send a typed error to the client. Any
// other error is reported as ERROR_CODE_INTERNAL.
type Error struct {
	Code    avenv1.ErrorCode
	Message string
}

func (e *Error) Error() string { return e.Message }

// Errorf builds an *Error.
func Errorf(code avenv1.ErrorCode, format string, args ...any) *Error {
	return &Error{Code: code, Message: fmt.Sprintf(format, args...)}
}

// NotFound, InvalidArgument, AlreadyExists: shorthands for the common cases.
func NotFound(format string, args ...any) *Error {
	return Errorf(avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, format, args...)
}

func InvalidArgument(format string, args ...any) *Error {
	return Errorf(avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, format, args...)
}

func FailedPrecondition(format string, args ...any) *Error {
	return Errorf(avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, format, args...)
}

func PermissionDenied(format string, args ...any) *Error {
	return Errorf(avenv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED, format, args...)
}

func AlreadyExists(format string, args ...any) *Error {
	return Errorf(avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS, format, args...)
}

type handler struct {
	unary  UnaryFunc
	stream StreamFunc
	inline bool
}

// Router forwards frames addressed to another machine (ClientFrame.machine
// set). Forward is called on the connection's read loop, in frame order,
// and must not block. The router owns id remapping: every response frame
// it relays must go to p.Send with the client's original id.
type Router interface {
	Forward(p *Peer, f *avenv1.ClientFrame)
}

// Peer is one client connection, as seen by a Router.
type Peer struct {
	c   *conn
	ctx context.Context
}

// Send writes a response frame to the client.
func (p *Peer) Send(f *avenv1.ServerFrame) error { return p.c.send(p.ctx, f) }

// Context is done when the client disconnects; routers cancel the
// client's forwarded calls then.
func (p *Peer) Context() context.Context { return p.ctx }

// Server dispatches client frames to registered handlers.
type Server struct {
	log      *slog.Logger
	mu       sync.RWMutex
	handlers map[protoreflect.Name]handler
	// localOnly are calls UnaryLocal registered: refused for paired
	// devices here and on every machine this server forwards to.
	localOnly map[protoreflect.Name]bool
	router    Router
	drop      atomic.Bool
	// conns are the open WebSocket connections (hijacked: http.Server
	// does not close them), dropped at once by a DropOnStop stop.
	connMu sync.Mutex
	conns  map[*conn]struct{}
	// refusing: StopAccepting or a DropOnStop stop began; a connection
	// that starts serving from then on is closed at once. Guarded by connMu.
	refusing bool
	// held are the listeners serve runs, which StopAccepting holds.
	held map[*holdListener]struct{}
}

// track adds or removes c; adding fails once new connections are refused.
func (s *Server) track(c *conn, on bool) bool {
	s.connMu.Lock()
	defer s.connMu.Unlock()
	if s.conns == nil {
		s.conns = map[*conn]struct{}{}
	}
	if !on {
		delete(s.conns, c)
		return true
	}
	if s.refusing {
		return false
	}
	s.conns[c] = struct{}{}
	return true
}

// StopAccepting is for a hand-off, before the daemon answers that it
// will stop: no new connection is served by this process from now on.
// On the listeners Serve runs they are not accepted: they wait in the
// socket's queue for the build that takes the socket over. One accepted
// already (or from another listener) is closed with StatusServiceRestart,
// and its client reconnects.
func (s *Server) StopAccepting() {
	s.connMu.Lock()
	s.refusing = true
	held := make([]*holdListener, 0, len(s.held))
	for l := range s.held {
		held = append(held, l)
	}
	s.connMu.Unlock()
	for _, l := range held {
		l.hold()
	}
}

// dropWait bounds how long a DropOnStop stop waits for unary calls to
// answer; closeWait, for clients to take the close.
const (
	dropWait  = time.Second
	closeWait = 250 * time.Millisecond
)

// dropConns closes every connection for a DropOnStop stop. Frames that
// arrive from now on are not run; unary calls already running answer
// first; then the connection closes with StatusServiceRestart. A client
// that sees that status without an answer knows its call was not run, and
// can retry it with the next daemon (avend hook spools it). A close the
// client does not answer within closeWait goes on in the background (the
// close frame is out; an exec ends it).
func (s *Server) dropConns() {
	s.connMu.Lock()
	s.refusing = true // a connection not tracked yet must not be missed
	list := make([]*conn, 0, len(s.conns))
	for c := range s.conns {
		list = append(list, c)
	}
	s.connMu.Unlock()
	answered := make(chan struct{})
	go func() {
		for _, c := range list {
			c.mu.Lock()
			c.closing = true
			c.mu.Unlock()
		}
		for _, c := range list {
			c.unary.Wait()
		}
		close(answered)
	}()
	select {
	case <-answered:
	case <-time.After(dropWait):
		// A call still running may have applied: no status that says it
		// did not.
		for _, c := range list {
			go c.ws.CloseNow()
		}
		return
	}
	var wg sync.WaitGroup
	for _, c := range list {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_ = c.ws.Close(StatusServiceRestart, "the background service is restarting")
		}()
	}
	closed := make(chan struct{})
	go func() { wg.Wait(); close(closed) }()
	select {
	case <-closed:
	case <-time.After(closeWait):
	}
}

// StatusServiceRestart closes connections when the daemon stops for a
// hand-off: every call the client got no answer to was not run.
const StatusServiceRestart = websocket.StatusCode(1012)

// SetRouter installs the router for frames addressed to other machines.
// Without one, such frames fail with NOT_FOUND.
func (s *Server) SetRouter(r Router) {
	s.mu.Lock()
	s.router = r
	s.mu.Unlock()
}

var callOneof = (&avenv1.ClientFrame{}).ProtoReflect().Descriptor().Oneofs().ByName("call")

// NewServer returns a server with the built-in calls (get_info,
// watch_heartbeat) registered.
func NewServer(info *avenv1.GetInfoResponse, log *slog.Logger) *Server {
	s := &Server{log: log, handlers: map[protoreflect.Name]handler{}, localOnly: map[protoreflect.Name]bool{}}
	registerBuiltins(s, info)
	return s
}

// Unary registers h for call. Handlers run concurrently, so one slow call
// does not hold up others.
func (s *Server) Unary(call string, h UnaryFunc) { s.add(call, handler{unary: h}) }

// UnaryInline registers h to run on the connection's read loop, so calls
// from one client are handled in the order sent (e.g. terminal input).
// h must return quickly.
func (s *Server) UnaryInline(call string, h UnaryFunc) { s.add(call, handler{unary: h, inline: true}) }

// UnaryLocal registers h for call, accepted over the local socket only.
// A paired device can neither call it here nor have it forwarded to
// another machine, where the call would arrive as the host's own.
func (s *Server) UnaryLocal(call string, h UnaryFunc) {
	s.add(call, handler{unary: func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		if !IsLocal(ctx) {
			return nil, InvalidArgument("local only")
		}
		return h(ctx, f)
	}})
	s.MarkLocalOnly(call)
}

// MarkLocalOnly makes the router refuse to forward these calls for paired
// devices, for handlers that check IsLocal themselves.
func (s *Server) MarkLocalOnly(calls ...string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for _, c := range calls {
		s.localOnly[protoreflect.Name(c)] = true
	}
}

// Stream registers h for call.
func (s *Server) Stream(call string, h StreamFunc) { s.add(call, handler{stream: h}) }

func (s *Server) add(call string, h handler) {
	name := protoreflect.Name(call)
	if callOneof.Fields().ByName(name) == nil || name == "cancel" {
		panic(fmt.Sprintf("rpc: %q is not a ClientFrame call", call))
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, dup := s.handlers[name]; dup {
		panic(fmt.Sprintf("rpc: %q registered twice", call))
	}
	s.handlers[name] = h
}

// Handler returns the HTTP handler that upgrades Path to a WebSocket.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc(Path, func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			s.log.Warn("websocket accept failed", "err", err)
			return
		}
		ws.SetReadLimit(maxFrameBytes)
		c := &conn{srv: s, ws: ws, streams: map[uint64]context.CancelFunc{}}
		c.serve(r.Context())
	})
	return mux
}

// ServeUnix listens on a unix socket at path until ctx is done. A stale
// socket file left by a crashed daemon is removed; a live one is an error.
func (s *Server) ServeUnix(ctx context.Context, path string) error {
	ln, err := ListenUnix(path)
	if err != nil {
		return err
	}
	return s.serve(ctx, ln)
}

// ListenUnix listens on a unix socket at path (mode 0600). A stale socket
// file left by a crashed daemon is removed; a live one is ErrAlreadyRunning.
func ListenUnix(path string) (net.Listener, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, err
	}
	if c, err := net.DialTimeout("unix", path, 500*time.Millisecond); err == nil {
		c.Close()
		return nil, ErrAlreadyRunning
	}
	_ = os.Remove(path)

	ln, err := net.Listen("unix", path)
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		ln.Close()
		return nil, err
	}
	return ln, nil
}

// Serve serves ln until ctx is done (see ServeLocal).
func (s *Server) Serve(ctx context.Context, ln net.Listener) error { return s.serve(ctx, ln) }

// DropOnStop makes the next stop close every connection at once instead
// of waiting up to 3 s for calls to finish (a hand-off: the clients
// reconnect to the new daemon).
func (s *Server) DropOnStop() { s.drop.Store(true) }

func (s *Server) serve(ctx context.Context, inner net.Listener) error {
	ln := &holdListener{Listener: inner, held: make(chan struct{}), closed: make(chan struct{})}
	s.connMu.Lock()
	if s.held == nil {
		s.held = map[*holdListener]struct{}{}
	}
	s.held[ln] = struct{}{}
	refusing := s.refusing
	s.connMu.Unlock()
	if refusing {
		ln.hold()
	}
	defer func() {
		s.connMu.Lock()
		delete(s.held, ln)
		s.connMu.Unlock()
	}()
	hs := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- hs.Serve(ln) }()
	select {
	case <-ctx.Done():
		if s.drop.Load() {
			err := hs.Close()
			s.dropConns()
			return err
		}
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		err := hs.Shutdown(shutdownCtx)
		if errors.Is(err, context.DeadlineExceeded) {
			// Open streams (e.g. attached terminals) never go idle; drop them.
			return hs.Close()
		}
		return err
	case err := <-errc:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

// holdListener is a listener StopAccepting can hold: Accept then takes
// no more connections (they stay queued in the socket, which a hand-off
// passes on) and returns net.ErrClosed once the listener is closed.
type holdListener struct {
	net.Listener
	held, closed        chan struct{}
	holdOnce, closeOnce sync.Once
}

func (l *holdListener) hold() {
	l.holdOnce.Do(func() {
		close(l.held)
		// Wake an Accept already waiting, without taking a connection.
		if d, ok := l.Listener.(interface{ SetDeadline(time.Time) error }); ok {
			_ = d.SetDeadline(time.Unix(1, 0))
		}
	})
}

func (l *holdListener) Accept() (net.Conn, error) {
	select {
	case <-l.held:
		<-l.closed
		return nil, net.ErrClosed
	default:
	}
	c, err := l.Listener.Accept()
	if err != nil {
		select {
		case <-l.held: // the deadline hold set
			<-l.closed
			return nil, net.ErrClosed
		default:
		}
		return nil, err
	}
	// Taken after all: it arrived before the hold, or an Accept already
	// under way missed the deadline (the poller can consume an earlier
	// readiness notification without checking it). track refuses it with
	// StatusServiceRestart, so no call runs here and the client reconnects.
	return c, nil
}

func (l *holdListener) Close() error {
	l.closeOnce.Do(func() { close(l.closed) })
	return l.Listener.Close()
}

type conn struct {
	srv     *Server
	ws      *websocket.Conn
	writeMu sync.Mutex
	// gzip: the client negotiated SubprotocolGzip.
	gzip bool

	mu      sync.Mutex
	streams map[uint64]context.CancelFunc
	peer    *Peer
	// closing: a DropOnStop stop has begun; frames are no longer run.
	closing bool
	// unary counts unary calls running, which the stop lets answer.
	unary sync.WaitGroup
}

func (c *conn) serve(parent context.Context) {
	ctx, cancel := context.WithCancel(parent)
	c.peer = &Peer{c: c, ctx: ctx}
	if !c.srv.track(c, true) {
		cancel()
		_ = c.ws.Close(StatusServiceRestart, "the background service is restarting")
		return
	}
	defer func() {
		c.srv.track(c, false)
		cancel()
		c.ws.Close(websocket.StatusNormalClosure, "")
	}()
	for {
		typ, data, err := c.ws.Read(ctx)
		if err != nil {
			return
		}
		if typ != websocket.MessageBinary {
			c.ws.Close(websocket.StatusUnsupportedData, "binary protobuf frames only")
			return
		}
		f := &avenv1.ClientFrame{}
		if err := proto.Unmarshal(data, f); err != nil {
			c.ws.Close(websocket.StatusInvalidFramePayloadData, "bad frame")
			return
		}
		c.dispatch(ctx, f)
	}
}

func (c *conn) dispatch(ctx context.Context, f *avenv1.ClientFrame) {
	ctx = forwardedOrigin(ctx, f)
	if f.Machine != "" {
		MarkForwarded(ctx, f)
		c.srv.mu.RLock()
		r := c.srv.router
		local := false
		if fd := f.ProtoReflect().WhichOneof(callOneof); fd != nil {
			local = c.srv.localOnly[fd.Name()]
		}
		c.srv.mu.RUnlock()
		if local && !IsLocal(ctx) {
			c.fail(ctx, f.Id, InvalidArgument("local only"))
			return
		}
		if r == nil {
			if f.GetCancel() == nil {
				c.fail(ctx, f.Id, NotFound("unknown machine %q", f.Machine))
			}
			return
		}
		r.Forward(c.peer, f)
		return
	}
	if cancel := f.GetCancel(); cancel != nil {
		c.mu.Lock()
		stop := c.streams[cancel.GetTargetId()]
		c.mu.Unlock()
		if stop != nil {
			stop()
		}
		return
	}

	var h handler
	var ok bool
	if fd := f.ProtoReflect().WhichOneof(callOneof); fd != nil {
		c.srv.mu.RLock()
		h, ok = c.srv.handlers[fd.Name()]
		c.srv.mu.RUnlock()
	}
	if !ok {
		c.fail(ctx, f.Id, &Error{Code: avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, Message: fmt.Sprintf("unknown or unimplemented call %T", f.Call)})
		return
	}

	c.mu.Lock()
	if c.closing {
		c.mu.Unlock()
		return
	}
	if h.stream == nil {
		c.unary.Add(1)
	}
	c.mu.Unlock()
	switch {
	case h.stream != nil:
		c.startStream(ctx, f, h.stream)
	case h.inline:
		c.runUnary(ctx, f, h.unary)
	default:
		go c.runUnary(ctx, f, h.unary)
	}
}

func (c *conn) runUnary(ctx context.Context, f *avenv1.ClientFrame, h UnaryFunc) {
	defer c.unary.Done() // after the reply and after.run
	after := &afterReply{}
	resp, err := h(context.WithValue(ctx, afterKey{}, after), f)
	defer after.run()
	if err != nil {
		c.fail(ctx, f.Id, err)
		return
	}
	if resp == nil || resp.Body == nil {
		resp = &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Ok{Ok: &avenv1.Ok{}}}
	}
	c.reply(ctx, f.Id, resp)
}

type afterKey struct{}

type afterReply struct {
	mu  sync.Mutex
	fns []func()
}

func (a *afterReply) run() {
	a.mu.Lock()
	fns := a.fns
	a.fns = nil
	a.mu.Unlock()
	for _, fn := range fns {
		fn()
	}
}

// AfterReply runs fn once the reply to the unary call ctx serves has been
// written (or failed to be), e.g. to stop the server after answering. In
// a call without a connection (Call), fn runs when the handler returns.
func AfterReply(ctx context.Context, fn func()) {
	if a, ok := ctx.Value(afterKey{}).(*afterReply); ok {
		a.mu.Lock()
		a.fns = append(a.fns, fn)
		a.mu.Unlock()
		return
	}
	go fn()
}

// startStream runs h until it returns or the client cancels, then sends the
// closing frame.
func (c *conn) startStream(parent context.Context, f *avenv1.ClientFrame, h StreamFunc) {
	id := f.Id
	ctx, cancel := context.WithCancel(parent)
	c.mu.Lock()
	if _, dup := c.streams[id]; dup {
		c.mu.Unlock()
		cancel()
		c.fail(parent, id, InvalidArgument("call id already in use"))
		return
	}
	c.streams[id] = cancel
	c.mu.Unlock()

	// Writes use the connection's context, not the stream's: the websocket
	// library closes the whole connection when a Write's context is
	// cancelled mid-frame, so cancelling one stream would drop the client.
	// A cancelled stream instead stops at its next send.
	send := func(sf *avenv1.ServerFrame) error {
		if err := ctx.Err(); err != nil {
			return err
		}
		sf.Id = id
		sf.End = false
		return c.send(parent, sf)
	}
	go func() {
		err := h(ctx, f, send)
		c.mu.Lock()
		delete(c.streams, id)
		c.mu.Unlock()
		cancel()
		if parent.Err() != nil {
			return // connection gone
		}
		if err != nil && !errors.Is(err, context.Canceled) {
			c.fail(parent, id, err)
			return
		}
		c.reply(parent, id, &avenv1.ServerFrame{})
	}()
}

// reply sends a final frame for id.
func (c *conn) reply(ctx context.Context, id uint64, f *avenv1.ServerFrame) {
	f.Id = id
	f.End = true
	if err := c.send(ctx, f); err != nil {
		c.srv.log.Debug("send failed", "id", id, "err", err)
	}
}

func (c *conn) fail(ctx context.Context, id uint64, err error) {
	var e *Error
	if !errors.As(err, &e) {
		c.srv.log.Warn("call failed", "id", id, "err", err)
		e = &Error{Code: avenv1.ErrorCode_ERROR_CODE_INTERNAL, Message: err.Error()}
	}
	c.reply(ctx, id, &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Error{Error: &avenv1.Error{Code: e.Code, Message: e.Message}}})
}

func (c *conn) send(ctx context.Context, f *avenv1.ServerFrame) error {
	b, err := proto.Marshal(f)
	if err != nil {
		return err
	}
	if c.gzip {
		b = gzipMessage(b)
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.ws.Write(ctx, websocket.MessageBinary, b)
}

// Call runs the unary handler for f in-process, as a local client, and
// returns its body (Ok when the handler returned none). Handler errors are
// returned as errors; streams and unknown calls are UNIMPLEMENTED. Used by
// services that read other services' state through the wire API (the
// assistant's tools), so they see exactly what a client would.
func (s *Server) Call(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	return s.CallAs(ctx, Origin{}, f)
}

// CallAs is Call as the client with origin o: a handler that refuses
// paired devices refuses this call too. The assistant runs a confirmed
// action this way, as the client that clicked Run.
func (s *Server) CallAs(ctx context.Context, o Origin, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	var h handler
	var ok bool
	if fd := f.ProtoReflect().WhichOneof(callOneof); fd != nil {
		s.mu.RLock()
		h, ok = s.handlers[fd.Name()]
		s.mu.RUnlock()
	}
	if !ok || h.unary == nil {
		return nil, Errorf(avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, "no unary handler for %T", f.Call)
	}
	resp, err := h.unary(WithOrigin(ctx, o), f)
	if err != nil {
		return nil, err
	}
	if resp == nil || resp.Body == nil {
		resp = &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Ok{Ok: &avenv1.Ok{}}}
	}
	return resp, nil
}

// StreamAs runs the stream handler for f in-process as the client with
// origin o, passing each frame to send, until it ends. Unary and unknown
// calls are UNIMPLEMENTED.
func (s *Server) StreamAs(ctx context.Context, o Origin, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
	var h handler
	var ok bool
	if fd := f.ProtoReflect().WhichOneof(callOneof); fd != nil {
		s.mu.RLock()
		h, ok = s.handlers[fd.Name()]
		s.mu.RUnlock()
	}
	if !ok || h.stream == nil {
		return Errorf(avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, "no stream handler for %T", f.Call)
	}
	return h.stream(WithOrigin(ctx, o), f, send)
}

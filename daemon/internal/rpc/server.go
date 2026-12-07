// Package rpc serves the Aven wire protocol: protobuf frames over WebSocket.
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
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Path is the HTTP path of the WebSocket endpoint.
const Path = "/rpc"

const maxFrameBytes = 16 << 20

// ErrAlreadyRunning means another daemon is serving the socket.
var ErrAlreadyRunning = errors.New("another avend is already listening on this socket")

// Server dispatches client frames to handlers.
type Server struct {
	info *avenv1.GetInfoResponse
	log  *slog.Logger
}

// NewServer returns a server that reports info from GetInfo.
func NewServer(info *avenv1.GetInfoResponse, log *slog.Logger) *Server {
	return &Server{info: info, log: log}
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
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	if c, err := net.DialTimeout("unix", path, 500*time.Millisecond); err == nil {
		c.Close()
		return ErrAlreadyRunning
	}
	_ = os.Remove(path)

	ln, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	if err := os.Chmod(path, 0o600); err != nil {
		ln.Close()
		return err
	}
	return s.serve(ctx, ln)
}

func (s *Server) serve(ctx context.Context, ln net.Listener) error {
	hs := &http.Server{Handler: s.Handler(), ReadHeaderTimeout: 10 * time.Second}
	errc := make(chan error, 1)
	go func() { errc <- hs.Serve(ln) }()
	select {
	case <-ctx.Done():
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		return hs.Shutdown(shutdownCtx)
	case err := <-errc:
		if errors.Is(err, http.ErrServerClosed) {
			return nil
		}
		return err
	}
}

type conn struct {
	srv     *Server
	ws      *websocket.Conn
	writeMu sync.Mutex

	mu      sync.Mutex
	streams map[uint64]context.CancelFunc
}

func (c *conn) serve(parent context.Context) {
	ctx, cancel := context.WithCancel(parent)
	defer func() {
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
	switch call := f.Call.(type) {
	case *avenv1.ClientFrame_Cancel:
		c.mu.Lock()
		stop := c.streams[call.Cancel.GetTargetId()]
		c.mu.Unlock()
		if stop != nil {
			stop()
		}
	case *avenv1.ClientFrame_GetInfo:
		c.reply(ctx, f.Id, &avenv1.ServerFrame{Body: &avenv1.ServerFrame_GetInfo{GetInfo: c.srv.info}})
	case *avenv1.ClientFrame_WatchHeartbeat:
		c.startStream(ctx, f.Id, func(ctx context.Context) error {
			return c.heartbeat(ctx, f.Id, call.WatchHeartbeat)
		})
	default:
		c.fail(ctx, f.Id, avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, fmt.Sprintf("unknown call %T", f.Call))
	}
}

// startStream runs fn until it returns or the client cancels id, then
// sends the closing frame.
func (c *conn) startStream(parent context.Context, id uint64, fn func(context.Context) error) {
	ctx, cancel := context.WithCancel(parent)
	c.mu.Lock()
	if _, dup := c.streams[id]; dup {
		c.mu.Unlock()
		cancel()
		c.fail(parent, id, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "call id already in use")
		return
	}
	c.streams[id] = cancel
	c.mu.Unlock()

	go func() {
		err := fn(ctx)
		c.mu.Lock()
		delete(c.streams, id)
		c.mu.Unlock()
		cancel()
		if parent.Err() != nil {
			return // connection gone
		}
		if err != nil && !errors.Is(err, context.Canceled) {
			c.fail(parent, id, avenv1.ErrorCode_ERROR_CODE_INTERNAL, err.Error())
			return
		}
		c.reply(parent, id, &avenv1.ServerFrame{})
	}()
}

func (c *conn) heartbeat(ctx context.Context, id uint64, req *avenv1.WatchHeartbeatRequest) error {
	interval := time.Duration(req.GetIntervalMs()) * time.Millisecond
	if interval == 0 {
		interval = time.Second
	}
	if interval < 100*time.Millisecond {
		interval = 100 * time.Millisecond
	}
	t := time.NewTicker(interval)
	defer t.Stop()
	for seq := uint64(1); ; seq++ {
		hb := &avenv1.Heartbeat{Seq: seq, ServerTimeUnixMs: time.Now().UnixMilli()}
		if err := c.send(ctx, &avenv1.ServerFrame{Id: id, Body: &avenv1.ServerFrame_Heartbeat{Heartbeat: hb}}); err != nil {
			return err
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-t.C:
		}
	}
}

// reply sends a final frame for id.
func (c *conn) reply(ctx context.Context, id uint64, f *avenv1.ServerFrame) {
	f.Id = id
	f.End = true
	if err := c.send(ctx, f); err != nil {
		c.srv.log.Debug("send failed", "id", id, "err", err)
	}
}

func (c *conn) fail(ctx context.Context, id uint64, code avenv1.ErrorCode, msg string) {
	c.reply(ctx, id, &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Error{Error: &avenv1.Error{Code: code, Message: msg}}})
}

func (c *conn) send(ctx context.Context, f *avenv1.ServerFrame) error {
	b, err := proto.Marshal(f)
	if err != nil {
		return err
	}
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	return c.ws.Write(ctx, websocket.MessageBinary, b)
}

package rpc

import (
	"context"
	"net/http"

	"github.com/coder/websocket"
)

// Subprotocol is the WebSocket subprotocol remote clients offer (with
// their credentials in a second one, e.g. "aven.token.<token>"). The
// local socket needs none.
const Subprotocol = "aven.v1"

// Origin says where a connection came from. The zero value is the local
// unix socket.
type Origin struct {
	// Remote is set for connections from paired devices (web, mobile).
	Remote bool
	// DeviceID of the paired device; empty for local connections.
	DeviceID string
	// Address is the remote network address.
	Address string
}

type originKey struct{}

// WithOrigin returns ctx carrying o. Handlers see it through IsLocal and
// OriginOf.
func WithOrigin(ctx context.Context, o Origin) context.Context {
	return context.WithValue(ctx, originKey{}, o)
}

// OriginOf returns the origin of the connection a handler serves.
func OriginOf(ctx context.Context) Origin {
	o, _ := ctx.Value(originKey{}).(Origin)
	return o
}

// IsLocal reports whether the call came over the local socket.
func IsLocal(ctx context.Context) bool { return !OriginOf(ctx).Remote }

// DeviceID is the paired device making the call; empty when local.
func DeviceID(ctx context.Context) string { return OriginOf(ctx).DeviceID }

// HandlerFor serves one already-authenticated remote WebSocket request
// with origin o; the connection ends when r's context does. The caller
// checks credentials and the Origin header first. The client must offer
// Subprotocol or no subprotocol at all (browsers using a cookie).
func (s *Server) HandlerFor(o Origin) http.Handler {
	o.Remote = true
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{Subprotocol}})
		if err != nil {
			s.log.Warn("websocket accept failed", "err", err)
			return
		}
		ws.SetReadLimit(maxFrameBytes)
		c := &conn{srv: s, ws: ws, streams: map[uint64]context.CancelFunc{}}
		c.serve(WithOrigin(r.Context(), o))
	})
}

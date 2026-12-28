package rpc

import (
	"context"
	"net/http"

	"github.com/coder/websocket"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Subprotocol is the WebSocket subprotocol remote clients offer (with
// their credentials in a second one, e.g. "aven.token.<token>"). The
// local socket needs none.
const Subprotocol = "aven.v1"

// SubprotocolGzip is Subprotocol with one difference: the server may gzip
// a whole message. A client tells by the first two bytes, 1f 8b: no
// ServerFrame starts with 1f (it would be a field of wire type 7, which
// does not exist). The server prefers it when the client offers both.
//
// permessage-deflate would need no client code, but iOS Safari closes
// connections whose compressed messages span several frames, which is how
// the websocket library writes them (WebKit bug 228296).
const SubprotocolGzip = "aven.v1.gzip"

// Origin says where a connection came from. The zero value is the local
// unix socket.
type Origin struct {
	// Remote is set for connections from paired devices (web, mobile).
	Remote bool
	// DeviceID of the paired device; empty for local connections.
	DeviceID string
	// Address is the remote network address.
	Address string
	// Forwarded: a host daemon forwarded the call for the device over its
	// link (ClientFrame.forwarded_for); the device is not connected here.
	Forwarded bool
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
// SubprotocolGzip, Subprotocol or no subprotocol at all (browsers using a cookie).
func (s *Server) HandlerFor(o Origin) http.Handler {
	o.Remote = true
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, &websocket.AcceptOptions{Subprotocols: []string{SubprotocolGzip, Subprotocol}})
		if err != nil {
			s.log.Warn("websocket accept failed", "err", err)
			return
		}
		ws.SetReadLimit(maxFrameBytes)
		c := &conn{srv: s, ws: ws, gzip: ws.Subprotocol() == SubprotocolGzip, streams: map[uint64]context.CancelFunc{}}
		c.serve(WithOrigin(r.Context(), o))
	})
}

// forwardedOrigin returns the context a frame runs in. A frame marked
// forwarded_for on a local connection (a host's link: the host's proxy
// reaches this daemon's local socket) runs as the paired device it names,
// so every IsLocal and device check here applies to it unchanged. On a
// paired device's own connection the mark is ignored: a device can neither
// pass for another device nor, by leaving it out, for a local client (its
// connection is not local). The mark can only lower privilege.
func forwardedOrigin(ctx context.Context, f *avenv1.ClientFrame) context.Context {
	ff := f.GetForwardedFor()
	if ff == nil || !IsLocal(ctx) {
		return ctx
	}
	return WithOrigin(ctx, Origin{Remote: true, DeviceID: ff.GetDeviceId(), Address: ff.GetAddress(), Forwarded: true})
}

// MarkForwarded sets f's forwarded_for from the caller ctx carries, before
// f goes to another machine: a paired device's call stays that device's
// call there. A local caller's frame is left as it is (unmarked, or marked
// by the caller itself, which can only lower its privilege).
func MarkForwarded(ctx context.Context, f *avenv1.ClientFrame) {
	if IsLocal(ctx) {
		return
	}
	o := OriginOf(ctx)
	f.ForwardedFor = &avenv1.ForwardedFor{DeviceId: o.DeviceID, Address: o.Address}
}

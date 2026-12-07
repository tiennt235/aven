package rpc

import (
	"context"
	"net"
	"strings"
)

// pipePrefix starts Windows named pipe addresses.
const pipePrefix = `\\.\pipe\`

// IsPipe reports whether addr is a Windows named pipe rather than a unix
// socket path.
func IsPipe(addr string) bool { return strings.HasPrefix(addr, pipePrefix) }

// ServeLocal serves the local control endpoint at addr until ctx is done:
// a named pipe for `\\.\pipe\...` addresses (Windows), else a unix socket.
// Either way a live daemon already there is ErrAlreadyRunning.
func (s *Server) ServeLocal(ctx context.Context, addr string) error {
	if !IsPipe(addr) {
		return s.ServeUnix(ctx, addr)
	}
	ln, err := listenPipe(addr)
	if err != nil {
		return err
	}
	return s.serve(ctx, ln)
}

// DialLocal connects to a daemon's local endpoint (see ServeLocal).
func DialLocal(ctx context.Context, addr string) (net.Conn, error) {
	if IsPipe(addr) {
		return dialPipe(ctx, addr)
	}
	return (&net.Dialer{}).DialContext(ctx, "unix", addr)
}

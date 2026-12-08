//go:build windows

package rpc

import (
	"context"
	"errors"
	"fmt"
	"net"
	"time"

	"github.com/Microsoft/go-winio"
	"golang.org/x/sys/windows"
)

// listenPipe creates the first instance of the named pipe, readable and
// writable by the current user only. A daemon already serving it is
// ErrAlreadyRunning. Pipes vanish with their process, so there is no stale
// endpoint to clean up.
func listenPipe(addr string) (net.Listener, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	c, err := dialPipe(ctx, addr)
	cancel()
	if err == nil {
		c.Close()
		return nil, ErrAlreadyRunning
	}
	sid, err := currentUserSID()
	if err != nil {
		return nil, err
	}
	ln, err := winio.ListenPipe(addr, &winio.PipeConfig{
		// Protected DACL: full access for this user, nobody else.
		SecurityDescriptor: "D:P(A;;GA;;;" + sid + ")",
		InputBufferSize:    64 << 10,
		OutputBufferSize:   64 << 10,
	})
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_PIPE_BUSY) {
		// Another process holds the first instance.
		return nil, ErrAlreadyRunning
	}
	return ln, err
}

func dialPipe(ctx context.Context, addr string) (net.Conn, error) {
	return winio.DialPipeContext(ctx, addr)
}

func currentUserSID() (string, error) {
	tok := windows.GetCurrentProcessToken()
	u, err := tok.GetTokenUser()
	if err != nil {
		return "", fmt.Errorf("current user: %w", err)
	}
	return u.User.Sid.String(), nil
}

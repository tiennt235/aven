package machines

import (
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"time"

	"github.com/tiennt235/aven/daemon/internal/paths"
)

const daemonStartTimeout = 5 * time.Second

// RunProxy implements `avend proxy`, which the host runs on a remote over
// SSH: it starts the remote's avend if none is running, then copies bytes
// between stdin/stdout and the daemon's unix socket until either side
// closes. Stdout carries only the stream; messages go to stderr.
func RunProxy(args []string) error {
	if len(args) > 0 {
		return fmt.Errorf("proxy takes no arguments")
	}
	sock, err := paths.SocketPath()
	if err != nil {
		return err
	}
	c, err := net.Dial("unix", sock)
	if err != nil {
		if err := startDaemon(); err != nil {
			return fmt.Errorf("start avend: %w", err)
		}
		c, err = waitForSocket(sock, daemonStartTimeout)
		if err != nil {
			return fmt.Errorf("avend did not start (see ~/.aven/logs/avend.log): %w", err)
		}
	}
	defer c.Close()

	errc := make(chan error, 2)
	go func() {
		_, err := io.Copy(c, os.Stdin)
		errc <- err
	}()
	go func() {
		_, err := io.Copy(os.Stdout, c)
		errc <- err
	}()
	// Either side closing ends the proxy; the other copy dies with the
	// process.
	if err := <-errc; err != nil && !errors.Is(err, net.ErrClosed) {
		return err
	}
	return nil
}

func waitForSocket(sock string, timeout time.Duration) (net.Conn, error) {
	deadline := time.Now().Add(timeout)
	for {
		c, err := net.Dial("unix", sock)
		if err == nil {
			return c, nil
		}
		if time.Now().After(deadline) {
			return nil, err
		}
		time.Sleep(50 * time.Millisecond)
	}
}

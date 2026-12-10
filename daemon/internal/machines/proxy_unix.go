//go:build !windows

package machines

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"

	"github.com/tiennt235/aven/daemon/internal/paths"
)

// startDaemon starts `avend serve` in its own session, detached from the
// SSH channel, logging to ~/.aven/logs/avend.log. A daemon started by a
// concurrent proxy makes this one exit with "already listening", which
// is fine: the caller just waits for the socket.
func startDaemon() error {
	self, err := os.Executable()
	if err != nil {
		return err
	}
	dir, err := paths.DataDir()
	if err != nil {
		return err
	}
	logDir := filepath.Join(dir, "logs")
	if err := os.MkdirAll(logDir, 0o700); err != nil {
		return err
	}
	logf, err := os.OpenFile(filepath.Join(logDir, "avend.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer logf.Close()
	// --remote: agents on a remote change nothing until the user allows it.
	cmd := exec.Command(self, "serve", "--remote")
	cmd.Stdin = nil // /dev/null
	cmd.Stdout, cmd.Stderr = logf, logf
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
	if home, err := os.UserHomeDir(); err == nil {
		cmd.Dir = home
	}
	if err := cmd.Start(); err != nil {
		return err
	}
	// Do not wait: the daemon outlives this proxy.
	return cmd.Process.Release()
}

//go:build !windows

package shellenv

import (
	"os/exec"
	"syscall"
)

// detach starts the shell in its own session, so an interactive shell
// never takes the terminal avend was started from.
func detach(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}
}

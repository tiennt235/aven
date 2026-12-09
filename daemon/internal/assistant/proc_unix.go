//go:build !windows

package assistant

import (
	"os/exec"
	"syscall"
)

// setProcessGroup starts the CLI in a new process group, so a cancel
// reaches the CLI and everything it started (`avend mcp`, node workers).
func setProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// killProcessGroup kills the CLI's whole process group.
func killProcessGroup(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}

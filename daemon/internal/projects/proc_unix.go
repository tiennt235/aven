//go:build !windows

package projects

import (
	"os/exec"
	"syscall"
)

// setProcessGroup starts git in a new process group, so a cancel reaches
// git and its helpers (git-remote-https, ssh, index-pack).
func setProcessGroup(cmd *exec.Cmd) {
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

func killProcessGroup(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
}

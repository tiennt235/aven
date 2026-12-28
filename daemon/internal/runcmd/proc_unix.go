//go:build !windows

package runcmd

import (
	"os/exec"
	"syscall"
)

func shell(command string) []string {
	if sh, err := exec.LookPath("bash"); err == nil {
		return []string{sh, "-c", command}
	}
	return []string{"/bin/sh", "-c", command}
}

func setProcessGroup(cmd *exec.Cmd) { cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true} }

func killProcessGroup(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
	}
}

package runcmd

import "os/exec"

func shell(command string) []string {
	return []string{"powershell.exe", "-NoProfile", "-NonInteractive", "-Command", command}
}

func setProcessGroup(*exec.Cmd) {}

func killProcessGroup(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

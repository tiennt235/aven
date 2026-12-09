package assistant

import "os/exec"

// Windows has no process groups to kill as one; the CLI itself is killed
// and its stdio pipes closing ends `avend mcp`.
func setProcessGroup(*exec.Cmd) {}

func killProcessGroup(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

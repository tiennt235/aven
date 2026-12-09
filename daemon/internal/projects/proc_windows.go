package projects

import "os/exec"

// Windows has no process groups to kill as one; git itself is killed and
// its helpers end when their pipes close.
func setProcessGroup(*exec.Cmd) {}

func killProcessGroup(cmd *exec.Cmd) {
	if cmd.Process != nil {
		_ = cmd.Process.Kill()
	}
}

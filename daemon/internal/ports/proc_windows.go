package ports

import (
	"errors"
	"os/exec"
	"strconv"
	"syscall"

	"golang.org/x/sys/windows"
)

func ownGroup(*exec.Cmd) {}

// killGroup ends the process and its children (Chromium's helpers):
// Windows has no process groups to signal, so ask taskkill for the tree.
func killGroup(cmd *exec.Cmd) {
	if cmd.Process == nil {
		return
	}
	_ = exec.Command("taskkill", "/T", "/F", "/PID", strconv.Itoa(cmd.Process.Pid)).Run()
	_ = cmd.Process.Kill()
}

// isConnRefused: Windows reports WSAECONNREFUSED, which errors.Is does not
// match to syscall.ECONNREFUSED.
func isConnRefused(err error) bool {
	return errors.Is(err, windows.WSAECONNREFUSED) || errors.Is(err, syscall.ECONNREFUSED)
}

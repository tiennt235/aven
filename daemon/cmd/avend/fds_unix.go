//go:build !windows

package main

import (
	"os"
	"slices"
	"strconv"

	"golang.org/x/sys/unix"
)

// closeInheritedFDs closes every descriptor above stderr that this
// process inherited. The desktop app spawns avend detached, and a parent
// such as Electron/Chromium can leave descriptors open without
// FD_CLOEXEC (e.g. a --remote-debugging-port listener); avend would keep
// them, and pass them to every session and agent it starts, long after
// the parent quit. Go opens its own descriptors with O_CLOEXEC, so one
// without the flag was inherited. Call it before anything else opens
// files. keep lists descriptors a hand-off passed on on purpose.
func closeInheritedFDs(keep []int) {
	dir := "/dev/fd"
	if _, err := os.Stat("/proc/self/fd"); err == nil {
		dir = "/proc/self/fd"
	}
	entries, err := os.ReadDir(dir) // its own descriptor is O_CLOEXEC
	if err != nil {
		return
	}
	for _, e := range entries {
		fd, err := strconv.Atoi(e.Name())
		if err != nil || fd <= 2 || slices.Contains(keep, fd) {
			continue
		}
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
		if err != nil || flags&unix.FD_CLOEXEC != 0 {
			continue
		}
		unix.Close(fd)
	}
}

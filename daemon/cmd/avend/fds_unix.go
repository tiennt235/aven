//go:build !windows

package main

import (
	"os"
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
// files.
//
// keep lists descriptors a hand-off passed on on purpose. Each is kept
// only if it is open without FD_CLOEXEC, as the old build's exec left it
// (a stale or edited state file may name a closed descriptor, or one the
// runtime opened itself), and is made close-on-exec again at once: the
// login shell (shellenv) and every session start before the hand-off is
// adopted, and must not inherit the PTYs or the socket. It returns the
// descriptors kept.
func closeInheritedFDs(keep []int) map[int]bool {
	kept := map[int]bool{}
	for _, fd := range keep {
		if fd <= 2 {
			continue
		}
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
		if err != nil || flags&unix.FD_CLOEXEC != 0 {
			continue
		}
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_SETFD, flags|unix.FD_CLOEXEC); err != nil {
			unix.Close(fd)
			continue
		}
		kept[fd] = true
	}
	dir := "/dev/fd"
	if _, err := os.Stat("/proc/self/fd"); err == nil {
		dir = "/proc/self/fd"
	}
	entries, err := os.ReadDir(dir) // its own descriptor is O_CLOEXEC
	if err != nil {
		return kept
	}
	for _, e := range entries {
		fd, err := strconv.Atoi(e.Name())
		if err != nil || fd <= 2 {
			continue
		}
		// The kept ones are close-on-exec by now.
		flags, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0)
		if err != nil || flags&unix.FD_CLOEXEC != 0 {
			continue
		}
		unix.Close(fd)
	}
	return kept
}

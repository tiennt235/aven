//go:build !windows

package handoff

import (
	"errors"
	"io/fs"
	"net"
	"os"
	"syscall"

	"golang.org/x/sys/unix"
)

func checkOwner(fi fs.FileInfo) error {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return errors.New("owner unknown")
	}
	switch {
	case int(st.Uid) == os.Getuid():
		// One the user unpacked or built (a umask of 002 leaves it group-
		// writable: their own group).
		return nil
	case st.Uid != 0:
		return errors.New("owned by another user")
	case fi.Mode().Perm()&0o022 != 0:
		// An administrator's install (a .deb under /opt, /Applications on
		// a managed Mac) that others could have changed.
		return errors.New("owned by root but writable by group or others")
	}
	return nil
}

// Exec replaces this process with bin, keeping fds open across the exec.
// It returns only on failure, with fds close-on-exec again. Other
// descriptors stay close-on-exec: Go opens its own so, and ForkLock keeps
// a concurrent fork from inheriting fds while their flag is cleared.
func Exec(bin string, argv, env []string, fds []int) error {
	syscall.ForkLock.Lock()
	defer syscall.ForkLock.Unlock()
	for _, fd := range fds {
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_SETFD, 0); err != nil {
			restore(fds)
			return err
		}
	}
	err := syscall.Exec(bin, argv, env)
	restore(fds)
	return err
}

func restore(fds []int) {
	for _, fd := range fds {
		unix.CloseOnExec(fd)
	}
}

// ListenerFD duplicates a unix listener's descriptor (close-on-exec, its
// blocking mode untouched) for a hand-off, and stops the listener from
// removing its socket file when it closes.
func ListenerFD(ln net.Listener) (int, error) {
	ul, ok := ln.(*net.UnixListener)
	if !ok {
		return -1, errors.New("the local endpoint is not a unix socket")
	}
	rc, err := ul.SyscallConn()
	if err != nil {
		return -1, err
	}
	nfd, derr := -1, error(nil)
	if err := rc.Control(func(fd uintptr) { nfd, derr = unix.FcntlInt(fd, unix.F_DUPFD_CLOEXEC, 0) }); err != nil {
		return -1, err
	}
	if derr != nil {
		return -1, derr
	}
	ul.SetUnlinkOnClose(false)
	return nfd, nil
}

// Listener adopts a listening descriptor from a hand-off.
func Listener(fd int) (net.Listener, error) {
	unix.CloseOnExec(fd)
	f := os.NewFile(uintptr(fd), "avend.sock")
	defer f.Close() // FileListener has its own duplicate
	return net.FileListener(f)
}

// CloseFD closes a descriptor of a hand-off that will not happen.
func CloseFD(fd int) {
	if fd >= 0 {
		unix.Close(fd)
	}
}

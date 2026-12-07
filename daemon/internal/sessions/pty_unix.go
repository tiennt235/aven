//go:build !windows

package sessions

import (
	"errors"
	"os"
	"os/exec"
	"syscall"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

type unixProcess struct {
	cmd  *exec.Cmd
	ptmx *os.File
	// tty is the daemon's copy of the PTY slave, open until Close. Without
	// it the child's exit is the slave's last close, and macOS then discards
	// output the master has not read yet: a fast `pwd` could print nothing.
	tty *os.File
}

func startProcess(argv []string, cwd string, env []string, cols, rows uint16) (process, error) {
	ptmx, tty, err := pty.Open()
	if err != nil {
		return nil, err
	}
	fail := func(err error) (process, error) {
		ptmx.Close()
		tty.Close()
		return nil, err
	}
	if err := unix.IoctlSetWinsize(int(tty.Fd()), unix.TIOCSWINSZ, &unix.Winsize{Col: cols, Row: rows}); err != nil {
		return fail(err)
	}
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = cwd
	cmd.Env = env
	cmd.Stdin, cmd.Stdout, cmd.Stderr = tty, tty, tty
	// Own session and process group, with the PTY (fd 0) as controlling
	// terminal, so Signal reaches every process the session started.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true, Ctty: 0}
	if err := cmd.Start(); err != nil {
		return fail(err)
	}
	f, err := pollable(ptmx)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		tty.Close()
		return nil, err
	}
	return &unixProcess{cmd: cmd, ptmx: f, tty: tty}, nil
}

// pollable swaps ptmx for a non-blocking duplicate. creack/pty uses
// File.Fd, which puts the descriptor in blocking mode; then Close cannot
// interrupt a pending Read. A non-blocking descriptor goes through the
// runtime poller, so Close wakes the reader.
func pollable(ptmx *os.File) (*os.File, error) {
	defer ptmx.Close()
	fd, err := unix.Dup(int(ptmx.Fd()))
	if err != nil {
		return nil, err
	}
	unix.CloseOnExec(fd)
	if err := unix.SetNonblock(fd, true); err != nil {
		unix.Close(fd)
		return nil, err
	}
	return os.NewFile(uintptr(fd), "/dev/ptmx"), nil
}

// loginShell is the user's shell as a login shell.
func loginShell() []string {
	if sh := os.Getenv("SHELL"); sh != "" {
		return []string{sh, "-l"}
	}
	return []string{"/bin/sh", "-l"}
}

func (p *unixProcess) Read(b []byte) (int, error)  { return p.ptmx.Read(b) }
func (p *unixProcess) Write(b []byte) (int, error) { return p.ptmx.Write(b) }
func (p *unixProcess) Close() error {
	err := p.ptmx.Close()
	p.tty.Close()
	return err
}

// Pending returns how many output bytes wait in the PTY to be read.
func (p *unixProcess) Pending() (int, error) {
	if fionread == 0 {
		return 0, errors.ErrUnsupported
	}
	rc, err := p.ptmx.SyscallConn()
	if err != nil {
		return 0, err
	}
	var n int
	var ierr error
	if err := rc.Control(func(fd uintptr) { n, ierr = unix.IoctlGetInt(int(fd), fionread) }); err != nil {
		return 0, err
	}
	return n, ierr
}
func (p *unixProcess) Pid() int { return p.cmd.Process.Pid }

// Resize uses SyscallConn rather than pty.Setsize: it keeps the descriptor
// non-blocking and is synchronised with Close.
func (p *unixProcess) Resize(cols, rows uint16) error {
	rc, err := p.ptmx.SyscallConn()
	if err != nil {
		return err
	}
	var ierr error
	err = rc.Control(func(fd uintptr) {
		ierr = unix.IoctlSetWinsize(int(fd), unix.TIOCSWINSZ, &unix.Winsize{Col: cols, Row: rows})
	})
	if err != nil {
		return err
	}
	return ierr
}

func (p *unixProcess) Signal(kill bool) error {
	sig := syscall.SIGHUP
	if kill {
		sig = syscall.SIGKILL
	}
	// Setsid made the child a group leader: pgid == pid.
	return syscall.Kill(-p.cmd.Process.Pid, sig)
}

func (p *unixProcess) Wait() int {
	err := p.cmd.Wait()
	var ee *exec.ExitError
	if err != nil && !errors.As(err, &ee) {
		return -1
	}
	ws, ok := p.cmd.ProcessState.Sys().(syscall.WaitStatus)
	if ok && ws.Signaled() {
		return 128 + int(ws.Signal())
	}
	return p.cmd.ProcessState.ExitCode()
}

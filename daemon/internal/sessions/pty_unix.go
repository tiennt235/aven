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
}

func startProcess(argv []string, cwd string, env []string, cols, rows uint16) (process, error) {
	cmd := exec.Command(argv[0], argv[1:]...)
	cmd.Dir = cwd
	cmd.Env = env
	// Own session and process group, with the PTY as controlling terminal,
	// so Signal reaches every process the session started.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true, Setctty: true}
	ptmx, err := pty.StartWithAttrs(cmd, &pty.Winsize{Cols: cols, Rows: rows}, cmd.SysProcAttr)
	if err != nil {
		return nil, err
	}
	f, err := pollable(ptmx)
	if err != nil {
		_ = cmd.Process.Kill()
		_ = cmd.Wait()
		return nil, err
	}
	return &unixProcess{cmd: cmd, ptmx: f}, nil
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
func (p *unixProcess) Close() error                { return p.ptmx.Close() }
func (p *unixProcess) Pid() int                    { return p.cmd.Process.Pid }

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

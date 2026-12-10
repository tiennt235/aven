//go:build !windows

package sessions

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"
)

type unixProcess struct {
	// pid of the child, a session and process group leader. The daemon
	// waits for it with wait4 (reap), not exec.Cmd, so a daemon that took
	// over by exec (hand-off) can wait for children it did not start.
	pid  int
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
	pid := cmd.Process.Pid
	// From here the child is waited for by pid (reap); Release drops the
	// os.Process handle (a pidfd on Linux) without waiting.
	_ = cmd.Process.Release()
	f, err := pollable(ptmx)
	if err != nil {
		_ = syscall.Kill(pid, syscall.SIGKILL)
		<-reap(pid).done
		forgetReap(pid)
		tty.Close()
		return nil, err
	}
	return &unixProcess{pid: pid, ptmx: f, tty: tty}, nil
}

// reaped is the exit of one child, waited for once however many sessions
// (an old and an adopted one, after a failed hand-off) ask.
type reaped struct {
	done chan struct{}
	code int
}

// The reaper collects the exits of session children with wait4(WNOHANG),
// woken by SIGCHLD (and a slow tick, in case a signal is missed), rather
// than one blocking wait4 per child: a hand-off can then stop all reaping
// (HoldExits) before it writes its state, so a child that exits between
// that and the exec stays a zombie for the new build to collect, with
// its exit code, instead of being reaped by a build that is going away.
var reaper struct {
	mu   sync.Mutex
	pids map[int]*reaped
	held bool
	kick chan struct{}
}

// reapTick bounds how long an exit can go unseen if SIGCHLD is missed.
const reapTick = time.Second

// reap returns the exit of child pid. Signal deaths give 128+signal; a pid
// that is not (or no longer) this process's child gives -1.
func reap(pid int) *reaped {
	reaper.mu.Lock()
	if reaper.pids == nil {
		reaper.pids = map[int]*reaped{}
		reaper.kick = make(chan struct{}, 1)
		sig := make(chan os.Signal, 1)
		signal.Notify(sig, syscall.SIGCHLD)
		go reapLoop(sig)
	}
	r := reaper.pids[pid]
	if r == nil {
		r = &reaped{done: make(chan struct{})}
		reaper.pids[pid] = r
	}
	reaper.mu.Unlock()
	kickReaper() // it may have exited before SIGCHLD was watched
	return r
}

func kickReaper() {
	select {
	case reaper.kick <- struct{}{}:
	default:
	}
}

func reapLoop(sig <-chan os.Signal) {
	t := time.NewTicker(reapTick)
	defer t.Stop()
	for {
		select {
		case <-sig:
		case <-reaper.kick:
		case <-t.C:
		}
		pollReaped()
	}
}

// pollReaped collects every exited child waited for, unless held.
func pollReaped() {
	reaper.mu.Lock()
	defer reaper.mu.Unlock()
	if reaper.held {
		return
	}
	for pid, r := range reaper.pids {
		select {
		case <-r.done:
			continue
		default:
		}
		var ws unix.WaitStatus
		wpid, err := unix.Wait4(pid, &ws, unix.WNOHANG, nil)
		switch {
		case err == unix.EINTR:
			continue // next wake-up
		case err != nil:
			r.code = -1
		case wpid != pid:
			continue // still running
		case ws.Signaled():
			r.code = 128 + int(ws.Signal())
		default:
			r.code = ws.ExitStatus()
		}
		close(r.done)
	}
}

// HoldExits stops reaping session children for a hand-off and records in
// list the exits already collected that the state does not have yet (a
// child that ended after Freeze). Until release, a child that exits stays
// a zombie: the build that execs next waits for it by pid and gets its
// code. Call release only if the exec failed.
func HoldExits(list []HandoffSession) (release func()) {
	reaper.mu.Lock()
	reaper.held = true
	for i := range list {
		h := &list[i]
		if h.Exited || h.ExitKnown || h.Pid <= 0 {
			continue
		}
		if r := reaper.pids[h.Pid]; r != nil {
			select {
			case <-r.done:
				h.ExitKnown, h.ExitCode = true, r.code
			default:
			}
		}
	}
	reaper.mu.Unlock()
	return func() {
		reaper.mu.Lock()
		reaper.held = false
		reaper.mu.Unlock()
		if reaper.kick != nil {
			kickReaper()
		}
	}
}

// forgetReap drops pid's finished wait, so a later child with the same
// pid gets a wait of its own.
func forgetReap(pid int) {
	reaper.mu.Lock()
	defer reaper.mu.Unlock()
	if r := reaper.pids[pid]; r != nil {
		select {
		case <-r.done:
			delete(reaper.pids, pid)
		default:
		}
	}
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
func (p *unixProcess) Pid() int { return p.pid }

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
	return syscall.Kill(-p.pid, sig)
}

func (p *unixProcess) Wait() int {
	r := reap(p.pid)
	<-r.done
	return r.code
}

func (p *unixProcess) ForgetWait() { forgetReap(p.pid) }

// SetDeadline interrupts (past time) or re-allows (zero) reads and writes
// on the PTY master; a hand-off parks the session's reader and writer so.
func (p *unixProcess) SetDeadline(t time.Time) error { return p.ptmx.SetDeadline(t) }

// DupFDs duplicates the PTY master and the daemon's slave copy, close-on-
// exec until the hand-off clears it just before exec.
func (p *unixProcess) DupFDs() (ptmx, tty int, err error) {
	if ptmx, err = dupCloexec(p.ptmx); err != nil {
		return -1, -1, err
	}
	if tty, err = dupCloexec(p.tty); err != nil {
		unix.Close(ptmx)
		return -1, -1, err
	}
	return ptmx, tty, nil
}

func dupCloexec(f *os.File) (int, error) {
	rc, err := f.SyscallConn()
	if err != nil {
		return -1, err
	}
	nfd, derr := -1, error(nil)
	if err := rc.Control(func(fd uintptr) { nfd, derr = unix.FcntlInt(fd, unix.F_DUPFD_CLOEXEC, 0) }); err != nil {
		return -1, err
	}
	return nfd, derr
}

// adoptProcess takes over a child and its PTY from the daemon this process
// replaced (or, after a failed hand-off, from itself): ptmxFD and ttyFD
// are descriptors kept open across exec.
func adoptProcess(pid, ptmxFD, ttyFD int) (process, error) {
	if pid <= 0 || ptmxFD < 0 || ttyFD < 0 {
		return nil, fmt.Errorf("invalid hand-off: pid %d, fds %d/%d", pid, ptmxFD, ttyFD)
	}
	for _, fd := range []int{ptmxFD, ttyFD} {
		if _, err := unix.FcntlInt(uintptr(fd), unix.F_GETFD, 0); err != nil {
			return nil, fmt.Errorf("descriptor %d: %w", fd, err)
		}
		unix.CloseOnExec(fd)
	}
	if err := unix.SetNonblock(ptmxFD, true); err != nil {
		return nil, fmt.Errorf("descriptor %d: %w", ptmxFD, err)
	}
	// Non-blocking: NewFile registers it with the runtime poller.
	return &unixProcess{pid: pid, ptmx: os.NewFile(uintptr(ptmxFD), "/dev/ptmx"), tty: os.NewFile(uintptr(ttyFD), "/dev/tty")}, nil
}

func closeFD(fd int) {
	if fd >= 0 {
		unix.Close(fd)
	}
}

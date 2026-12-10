//go:build windows

package sessions

import (
	"errors"
	"os"
	"os/exec"
	"strings"
	"sync"

	gopty "github.com/aymanbagabas/go-pty"
	"golang.org/x/sys/windows"
)

// winProcess is a child attached to a ConPTY pseudo console. The process
// tree is put in a job object so a hard kill reaches every descendant.
type winProcess struct {
	pty gopty.ConPty
	cmd *gopty.Cmd
	job windows.Handle // 0 when the job could not be set up

	// mu guards consoleClosed: Resize must not touch a closed console.
	mu            sync.Mutex
	consoleClosed bool
	closePipes    sync.Once
	closeJob      sync.Once
}

func startProcess(argv []string, cwd string, env []string, cols, rows uint16) (process, error) {
	// Resolve through PATH and PATHEXT (claude.cmd, pwsh.exe, ...).
	exe, err := exec.LookPath(argv[0])
	if err != nil {
		return nil, err
	}
	pt, err := gopty.New()
	if err != nil {
		return nil, err
	}
	p, ok := pt.(gopty.ConPty)
	if !ok {
		pt.Close()
		return nil, errors.New("go-pty: not a ConPTY")
	}
	if err := p.Resize(int(cols), int(rows)); err != nil {
		p.Close()
		return nil, err
	}
	cmd := p.Command(exe, argv[1:]...)
	cmd.Dir = cwd
	cmd.Env = env
	if err := cmd.Start(); err != nil {
		p.Close()
		return nil, err
	}
	return &winProcess{pty: p, cmd: cmd, job: newJob(uint32(cmd.Process.Pid))}, nil
}

// newJob puts pid in a fresh job object. Children it starts from now on
// join the job too. Best effort: 0 when it fails.
func newJob(pid uint32) windows.Handle {
	job, err := windows.CreateJobObject(nil, nil)
	if err != nil {
		return 0
	}
	ph, err := windows.OpenProcess(windows.PROCESS_SET_QUOTA|windows.PROCESS_TERMINATE, false, pid)
	if err != nil {
		windows.CloseHandle(job)
		return 0
	}
	defer windows.CloseHandle(ph)
	if err := windows.AssignProcessToJobObject(job, ph); err != nil {
		windows.CloseHandle(job)
		return 0
	}
	return job
}

// loginShell is PowerShell 7 when installed, else Windows PowerShell, else
// cmd.exe.
func loginShell() []string {
	for _, sh := range []string{"pwsh.exe", "powershell.exe"} {
		if p, err := exec.LookPath(sh); err == nil {
			return []string{p, "-NoLogo"}
		}
	}
	if c := os.Getenv("COMSPEC"); c != "" && strings.HasSuffix(strings.ToLower(c), ".exe") {
		return []string{c}
	}
	return []string{"cmd.exe"}
}

func (p *winProcess) Read(b []byte) (int, error)  { return p.pty.Read(b) }
func (p *winProcess) Write(b []byte) (int, error) { return p.pty.Write(b) }
func (p *winProcess) Pid() int                    { return p.cmd.Process.Pid }

// Pending: ConPTY output has no FIONREAD, but it ends: once Wait has
// closed the pseudo console, conhost writes its last frame and closes its
// end of the output pipe, so run reads until EOF.
func (p *winProcess) Pending() (int, error) { return 0, errReadToEOF }

func (p *winProcess) Resize(cols, rows uint16) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.consoleClosed {
		return ErrExited
	}
	return p.pty.Resize(int(cols), int(rows))
}

// Signal without kill closes the pseudo console, which sends
// CTRL_CLOSE_EVENT to every attached process (the closest thing to
// SIGHUP). With kill it terminates the whole job.
func (p *winProcess) Signal(kill bool) error {
	if !kill {
		p.closeConsole()
		return nil
	}
	if p.job != 0 {
		if err := windows.TerminateJobObject(p.job, 1); err == nil {
			return nil
		}
	}
	return p.cmd.Process.Kill()
}

// Wait returns the exit code, then closes the pseudo console: conhost
// keeps the output pipe open until then, so the reader gets EOF only
// after this. The output pipe stays open for the reader.
func (p *winProcess) Wait() int {
	_ = p.cmd.Wait()
	code := -1
	if p.cmd.ProcessState != nil {
		code = p.cmd.ProcessState.ExitCode()
	}
	p.closeConsole()
	return code
}

// closeConsole closes the pseudo console but not our pipe ends. The child
// can exit before conhost has rendered its last output: ClosePseudoConsole
// makes conhost paint a final frame to the output pipe, then exit and close
// its end, so the reader sees that frame and then EOF. (go-pty's Close also
// closes our read end at once, which throws that frame away, so it is not
// used.) Before Windows 11 24H2, ClosePseudoConsole blocks until the frame
// is read; run's reader goroutine keeps reading meanwhile.
func (p *winProcess) closeConsole() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.consoleClosed {
		return
	}
	p.consoleClosed = true
	windows.ClosePseudoConsole(windows.Handle(p.pty.Fd()))
}

// Close closes the console if still open, then our pipe ends, which stops
// a reader that has not reached EOF.
func (p *winProcess) Close() error {
	p.closeConsole()
	p.closePipes.Do(func() {
		_ = p.pty.InputPipe().Close()
		_ = p.pty.OutputPipe().Close()
	})
	p.closeJob.Do(func() {
		if p.job != 0 {
			windows.CloseHandle(p.job)
		}
	})
	return nil
}

// adoptProcess: no hand-off on Windows (ConPTY handles do not survive a
// process image change).
func adoptProcess(pid, ptmxFD, ttyFD int) (process, error) { return nil, ErrUnsupported }

func closeFD(int) {}

// HoldExits: no hand-off on Windows.
func HoldExits([]HandoffSession) (release func()) { return func() {} }

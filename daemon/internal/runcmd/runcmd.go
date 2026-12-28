// Package runcmd serves run_command: one command on this machine, without a
// terminal, for Ask Aven. It decides nothing about what may run; the
// assistant asks the user first (internal/assistant/commands.go).
package runcmd

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

const (
	defaultTimeout = 2 * time.Minute
	maxTimeout     = 10 * time.Minute
	// What is kept of the output: its start and its end.
	headBytes = 8 << 10
	tailBytes = 24 << 10
	// waitDelay: how long to wait for a leftover background process that
	// holds the output once the command has ended.
	waitDelay = time.Second
)

// Register serves run_command on srv.
func Register(srv *rpc.Server, plain func(string) string) {
	srv.Stream("run_command", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		r, err := Run(ctx, f.GetRunCommand(), plain)
		if err != nil {
			return err
		}
		return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_CommandResult{CommandResult: r}})
	})
}

// Run runs req and returns what it printed; plain removes escape
// sequences. A command that fails is a result; an error means it did not
// start or ctx ended.
func Run(ctx context.Context, req *avenv1.RunCommandRequest, plain func(string) string) (*avenv1.CommandResult, error) {
	home, _ := os.UserHomeDir()
	cwd := expand(strings.TrimSpace(req.GetCwd()), home)
	if cwd == "" {
		cwd = home
	}
	if !filepath.IsAbs(cwd) {
		return nil, rpc.InvalidArgument("cwd %q must be an absolute path or start with ~", req.GetCwd())
	}
	cwd = filepath.Clean(cwd)
	if fi, err := os.Stat(cwd); err != nil || !fi.IsDir() {
		return nil, rpc.InvalidArgument("%s is not a directory", cwd)
	}
	env := append(sessions.CleanEnv(os.Environ()), "TERM=dumb", "PAGER=cat", "GIT_PAGER=cat", "GIT_TERMINAL_PROMPT=0")
	var argv []string
	if len(req.GetArgv()) > 0 {
		for _, a := range req.GetArgv() {
			argv = append(argv, expand(a, home))
		}
		env = append(env, "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1")
	} else {
		if strings.TrimSpace(req.GetCommand()) == "" {
			return nil, rpc.InvalidArgument("command is required")
		}
		argv = shell(req.GetCommand())
	}
	timeout := time.Duration(req.GetTimeoutSeconds()) * time.Second
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	timeout = min(timeout, maxTimeout)

	runCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(runCtx, argv[0], argv[1:]...)
	cmd.Dir, cmd.Env = cwd, env
	out := &capture{}
	cmd.Stdout, cmd.Stderr = out, out
	setProcessGroup(cmd)
	cmd.Cancel = func() error { killProcessGroup(cmd); return nil }
	cmd.WaitDelay = waitDelay
	err := cmd.Run()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var ee *exec.ExitError
	if err != nil && !errors.As(err, &ee) && !errors.Is(err, exec.ErrWaitDelay) && runCtx.Err() == nil {
		return nil, rpc.InvalidArgument("cannot run %s: %v", argv[0], err)
	}
	text, truncated := out.text()
	res := &avenv1.CommandResult{Output: plain(text), Truncated: truncated, TimedOut: runCtx.Err() != nil, Cwd: cwd, ExitCode: -1}
	if cmd.ProcessState != nil && !res.TimedOut {
		res.ExitCode = int32(cmd.ProcessState.ExitCode())
	}
	return res, nil
}

func expand(p, home string) string {
	if home != "" && (p == "~" || strings.HasPrefix(p, "~/")) {
		return filepath.Join(home, p[1:])
	}
	return p
}

// capture keeps the first headBytes and the last tailBytes written.
type capture struct {
	mu         sync.Mutex
	head, tail []byte
	cut        int64
}

func (c *capture) Write(p []byte) (int, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	n := len(p)
	if room := headBytes - len(c.head); room > 0 {
		k := min(room, len(p))
		c.head = append(c.head, p[:k]...)
		p = p[k:]
	}
	c.tail = append(c.tail, p...)
	if over := len(c.tail) - tailBytes; over > 0 {
		c.cut += int64(over)
		c.tail = append(c.tail[:0], c.tail[over:]...)
	}
	return n, nil
}

func (c *capture) text() (string, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.cut == 0 {
		return string(c.head) + string(c.tail), false
	}
	return fmt.Sprintf("%s\n[… %d bytes not shown …]\n%s", c.head, c.cut, c.tail), true
}

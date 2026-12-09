package knowledge

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"strings"
	"time"

	"github.com/tiennt235/aven/daemon/internal/ghauth"
)

const (
	gitLocalTimeout = 30 * time.Second
	gitNetTimeout   = 3 * time.Minute
)

// git runs git in dir and returns trimmed stdout; errors carry stderr.
// GIT_TERMINAL_PROMPT=0 makes git fail instead of waiting for a password
// nobody can type.
func git(ctx context.Context, timeout time.Duration, dir string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = strings.TrimSpace(stdout.String())
		}
		if msg == "" {
			msg = err.Error()
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			msg = "timed out: " + msg
		}
		sub := args[0]
		for _, a := range args {
			if !strings.HasPrefix(a, "-") && !strings.Contains(a, "=") {
				sub = a
				break
			}
		}
		return "", fmt.Errorf("git %s: %s", sub, msg)
	}
	return strings.TrimSpace(stdout.String()), nil
}

// gitNet runs a git command that talks to remote (clone, pull, push),
// with the credential helper of ghauth.CredentialArgs: the user's own git
// configuration, plus the gh account that owns an https github.com repo.
func gitNet(ctx context.Context, dir, remote string, args ...string) (string, error) {
	return git(ctx, gitNetTimeout, dir, append(ghauth.CredentialArgs(ctx, remote, false), args...)...)
}

// isRepo reports whether dir is the top of a git work tree.
func isRepo(ctx context.Context, dir string) bool {
	top, err := git(ctx, gitLocalTimeout, dir, "rev-parse", "--show-toplevel")
	if err != nil {
		return false
	}
	a, _ := canonical(top)
	b, _ := canonical(dir)
	return a == b
}

func originURL(ctx context.Context, dir string) string {
	u, _ := git(ctx, gitLocalTimeout, dir, "remote", "get-url", "origin")
	return u
}

// hasUpstream reports whether the current branch tracks a remote branch.
func hasUpstream(ctx context.Context, dir string) bool {
	_, err := git(ctx, gitLocalTimeout, dir, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
	return err == nil
}

// push pushes the current branch, setting its upstream the first time.
// A rejected push (the remote moved on) is retried once after
// pull --rebase.
func push(ctx context.Context, dir, remote string) error {
	args := []string{"push"}
	if !hasUpstream(ctx, dir) {
		args = []string{"push", "-u", "origin", "HEAD"}
	}
	_, err := gitNet(ctx, dir, remote, args...)
	if err == nil || !isRejected(err) {
		return err
	}
	pull := []string{"pull", "--rebase", "--autostash"}
	if len(args) > 1 && args[1] == "-u" {
		// No upstream yet: pull the same-named branch.
		branch, _ := git(ctx, gitLocalTimeout, dir, "rev-parse", "--abbrev-ref", "HEAD")
		pull = append(pull, "origin", branch)
	}
	if _, perr := gitNet(ctx, dir, remote, pull...); perr != nil {
		_, _ = git(ctx, gitLocalTimeout, dir, "rebase", "--abort")
		return fmt.Errorf("push rejected and pull --rebase failed: %w", perr)
	}
	_, err = gitNet(ctx, dir, remote, args...)
	return err
}

func isRejected(err error) bool {
	m := err.Error()
	return strings.Contains(m, "rejected") || strings.Contains(m, "fetch first") || strings.Contains(m, "non-fast-forward")
}

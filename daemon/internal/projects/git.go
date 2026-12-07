package projects

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const (
	// gitTimeout bounds quick queries (rev-parse, status, worktree list).
	gitTimeout = 30 * time.Second
	// gitSlowTimeout bounds commands that check out files (worktree add/remove).
	gitSlowTimeout = 5 * time.Minute
)

// gitError is a failed git command. Its message carries git's stderr so the
// client sees why, e.g. "git worktree add: fatal: invalid reference: nope".
type gitError struct {
	args   []string
	stderr string
	err    error
}

func (e *gitError) Error() string {
	msg := e.stderr
	if msg == "" {
		msg = e.err.Error()
	}
	return fmt.Sprintf("git %s: %s", subcommand(e.args), msg)
}

func (e *gitError) Unwrap() error { return e.err }

// subcommand names the git command for messages: "worktree add", "status".
func subcommand(args []string) string {
	var words []string
	for _, a := range args {
		if strings.HasPrefix(a, "-") || len(words) == 2 {
			break
		}
		words = append(words, a)
	}
	return strings.Join(words, " ")
}

// git runs `git -C dir args...` and returns trimmed stdout.
func git(ctx context.Context, timeout time.Duration, dir string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	// Never wait on a credential or editor prompt; the daemon has no tty.
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_EDITOR=true")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if ctx.Err() != nil {
			err = fmt.Errorf("%w (timed out after %s)", ctx.Err(), timeout)
		}
		return "", &gitError{args: args, stderr: strings.TrimSpace(stderr.String()), err: err}
	}
	return strings.TrimRight(stdout.String(), "\n"), nil
}

// gitOK runs a git query whose answer is its exit status (e.g. rev-parse
// --verify --quiet). Exit 1 means "no"; failures to run at all are errors.
func gitOK(ctx context.Context, dir string, args ...string) (bool, error) {
	_, err := git(ctx, gitTimeout, dir, args...)
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return false, nil
	}
	return err == nil, err
}

// gitWorktree is one entry of `git worktree list --porcelain`.
type gitWorktree struct {
	path     string
	head     string
	branch   string // short name; empty when detached
	bare     bool
	prunable bool // directory is gone
}

// listGitWorktrees returns the repo's worktrees; the first is the main one.
func listGitWorktrees(ctx context.Context, repo string) ([]gitWorktree, error) {
	out, err := git(ctx, gitTimeout, repo, "worktree", "list", "--porcelain", "-z")
	if err != nil {
		return nil, err
	}
	return parseWorktreeList(out), nil
}

// parseWorktreeList parses `git worktree list --porcelain -z`: attributes
// are NUL-terminated and an empty attribute ends each entry.
func parseWorktreeList(out string) []gitWorktree {
	var list []gitWorktree
	var cur *gitWorktree
	for _, attr := range strings.Split(out, "\x00") {
		if attr == "" {
			cur = nil
			continue
		}
		key, val, _ := strings.Cut(attr, " ")
		if key == "worktree" {
			list = append(list, gitWorktree{path: val})
			cur = &list[len(list)-1]
			continue
		}
		if cur == nil {
			continue
		}
		switch key {
		case "HEAD":
			cur.head = val
		case "branch":
			cur.branch = strings.TrimPrefix(val, "refs/heads/")
		case "bare":
			cur.bare = true
		case "prunable":
			cur.prunable = true
		}
	}
	return list
}

// canonical resolves symlinks so one directory always maps to one string
// (macOS temp dirs live under the /var -> /private/var link). Paths that
// cannot be resolved are returned cleaned.
func canonical(p string) string {
	if r, err := filepath.EvalSymlinks(p); err == nil {
		return r
	}
	return filepath.Clean(p)
}

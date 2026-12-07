package knowledge

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"strings"
	"time"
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

// gitNet runs a git command that talks to remote (clone, pull, push).
//
// Credentials: git uses the user's own configuration (SSH keys, credential
// helpers). For an https github.com remote we add one credential helper
// for this command only, because the user may have several gh accounts
// and git's configured helper would use gh's active one:
//   - GITHUB_TOKEN set: the helper answers with it (read from the
//     environment by the helper, never put on the command line);
//   - the repo owner is one of gh's logins: the helper asks
//     `gh auth token --user <owner>` at that moment.
//
// Otherwise git's configured helpers apply unchanged. Nothing is written
// to the repo's config, and no token passes through the daemon.
func gitNet(ctx context.Context, dir, remote string, args ...string) (string, error) {
	return git(ctx, gitNetTimeout, dir, append(credentialArgs(ctx, remote), args...)...)
}

func credentialArgs(ctx context.Context, remote string) []string {
	owner := githubHTTPSOwner(remote)
	if owner == "" {
		return nil
	}
	var answer string
	if os.Getenv("GITHUB_TOKEN") != "" {
		answer = `echo "password=$GITHUB_TOKEN"`
	} else if login := ownerLogin(ctx, owner); login != "" {
		// login matched ^[A-Za-z0-9-]+$, so it is safe in the shell snippet.
		answer = `echo "password=$(gh auth token --hostname github.com --user ` + login + `)"`
	} else {
		return nil
	}
	helper := `!f() { test "$1" = get || exit 0; echo username=x-access-token; ` + answer + `; }; f`
	// The empty value clears inherited helpers for github.com first.
	return []string{"-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=" + helper}
}

// githubHTTPSOwner returns the owner of an https://github.com/<owner>/...
// URL, or "".
func githubHTTPSOwner(remote string) string {
	u, err := url.Parse(strings.TrimSpace(remote))
	if err != nil || u.Scheme != "https" || !strings.EqualFold(u.Hostname(), "github.com") {
		return ""
	}
	owner, _, _ := strings.Cut(strings.Trim(u.Path, "/"), "/")
	if !loginRe.MatchString(owner) {
		return ""
	}
	return owner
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

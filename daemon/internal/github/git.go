package github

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

// git runs git in dir and returns trimmed stdout. Errors carry stderr.
// GIT_TERMINAL_PROMPT=0 makes a push that needs credentials fail instead of
// waiting for input nobody can type.
func git(ctx context.Context, timeout time.Duration, dir string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		if errors.Is(ctx.Err(), context.DeadlineExceeded) {
			msg = "timed out: " + msg
		}
		return "", fmt.Errorf("git %s: %s", args[0], msg)
	}
	return strings.TrimSpace(stdout.String()), nil
}

// originRepo returns "owner/name" of dir's origin remote, or "" when there
// is no origin or it is not on github.com.
func originRepo(ctx context.Context, dir string) string {
	u, err := git(ctx, 10*time.Second, dir, "remote", "get-url", "origin")
	if err != nil {
		return ""
	}
	return parseRepo(u)
}

// OriginRepo is originRepo for other packages.
func OriginRepo(ctx context.Context, dir string) string { return originRepo(ctx, dir) }

// parseRepo extracts "owner/name" from a github.com remote URL: https,
// scp-like ssh (git@github.com:o/n.git) or ssh:// / git:// URLs.
func parseRepo(remote string) string {
	remote = strings.TrimSpace(remote)
	var host, path string
	if !strings.Contains(remote, "://") {
		// scp-like: [user@]host:path
		at := strings.LastIndex(remote[:max(strings.Index(remote, ":"), 0)], "@")
		hostPath := remote[at+1:]
		h, p, ok := strings.Cut(hostPath, ":")
		if !ok {
			return ""
		}
		host, path = h, p
	} else {
		u, err := url.Parse(remote)
		if err != nil {
			return ""
		}
		host, path = u.Hostname(), u.Path
	}
	host = strings.ToLower(host)
	if host != "github.com" && host != "www.github.com" && host != "ssh.github.com" {
		return ""
	}
	path = strings.TrimSuffix(strings.Trim(path, "/"), ".git")
	owner, name, ok := strings.Cut(path, "/")
	if !ok || owner == "" || name == "" || strings.Contains(name, "/") {
		return ""
	}
	return owner + "/" + name
}

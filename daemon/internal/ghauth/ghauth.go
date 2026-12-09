// Package ghauth finds GitHub credentials on this machine for git and the
// GitHub API: GITHUB_TOKEN first, else the gh CLI's logins. A repo owned by
// one of gh's logins uses that account. Tokens are read on every use, never
// stored or logged, and never leave the machine: a remote daemon asks its
// own gh, not the host's.
package ghauth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

// ErrNoAuth is returned when neither GITHUB_TOKEN nor gh gives a token.
var ErrNoAuth = errors.New("not authenticated to GitHub: set GITHUB_TOKEN or install the gh CLI and run `gh auth login`")

var loginRe = regexp.MustCompile(`^[A-Za-z0-9-]+$`)

// ValidLogin reports whether s can be a GitHub user or organization name.
func ValidLogin(s string) bool { return loginRe.MatchString(s) }

// Logins returns gh's active login and every working github.com login.
func Logins(ctx context.Context) (string, []string, error) {
	out, err := runGh(ctx, "auth", "status", "--json", "hosts", "--hostname", "github.com")
	if err != nil {
		return "", nil, err
	}
	var st struct {
		Hosts map[string][]struct {
			State  string `json:"state"`
			Active bool   `json:"active"`
			Login  string `json:"login"`
		} `json:"hosts"`
	}
	if err := json.Unmarshal([]byte(out), &st); err != nil {
		return "", nil, fmt.Errorf("gh auth status: %w", err)
	}
	var active string
	var logins []string
	for _, a := range st.Hosts["github.com"] {
		if a.State == "success" && loginRe.MatchString(a.Login) {
			logins = append(logins, a.Login)
			if a.Active {
				active = a.Login
			}
		}
	}
	if len(logins) == 0 {
		return "", nil, ErrNoAuth
	}
	if active == "" {
		active = logins[0]
	}
	return active, logins, nil
}

// OwnerLogin returns the gh login matching owner, or "" when none does
// (or gh is unavailable).
func OwnerLogin(ctx context.Context, owner string) string {
	_, logins, err := Logins(ctx)
	if err != nil {
		return ""
	}
	for _, l := range logins {
		if strings.EqualFold(l, owner) {
			return l
		}
	}
	return ""
}

// Token returns the token for a repo owned by owner ("" = default).
func Token(ctx context.Context, owner string) (string, error) {
	if t := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); t != "" {
		return t, nil
	}
	args := []string{"auth", "token", "--hostname", "github.com"}
	if l := OwnerLogin(ctx, owner); l != "" {
		args = append(args, "--user", l)
	}
	out, err := runGh(ctx, args...)
	if err != nil {
		return "", err
	}
	if t := strings.TrimSpace(out); t != "" {
		return t, nil
	}
	return "", ErrNoAuth
}

// HTTPSOwner returns the owner of an https://github.com/<owner>/... URL,
// or "".
func HTTPSOwner(remote string) string {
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

// CredentialArgs returns `git -c` arguments that add one credential helper
// for an https github.com remote, for a single git command. git otherwise
// uses the user's own configuration (SSH keys, credential helpers); the
// helper is needed because the user may have several gh accounts and
// git's configured helper would use gh's active one:
//   - GITHUB_TOKEN set: the helper answers with it (read from the
//     environment by the helper, never put on the command line);
//   - the repo owner is one of gh's logins: the helper asks
//     `gh auth token --user <owner>` at that moment;
//   - anyAccount and gh has a login: the helper asks for gh's active
//     account's token (used for clones of other owners' repositories,
//     e.g. an organization's private repo).
//
// Otherwise it returns nil and git's configured helpers apply unchanged.
// Nothing is written to any git config, and no token passes through the
// daemon.
func CredentialArgs(ctx context.Context, remote string, anyAccount bool) []string {
	owner := HTTPSOwner(remote)
	if owner == "" {
		return nil
	}
	var answer string
	if os.Getenv("GITHUB_TOKEN") != "" {
		answer = `echo "password=$GITHUB_TOKEN"`
	} else if login := OwnerLogin(ctx, owner); login != "" {
		// login matched ^[A-Za-z0-9-]+$, so it is safe in the shell snippet.
		answer = `echo "password=$(gh auth token --hostname github.com --user ` + login + `)"`
	} else if _, _, err := Logins(ctx); anyAccount && err == nil {
		answer = `echo "password=$(gh auth token --hostname github.com)"`
	} else {
		return nil
	}
	helper := `!f() { test "$1" = get || exit 0; echo username=x-access-token; ` + answer + `; }; f`
	// The empty value clears inherited helpers for github.com first.
	return []string{"-c", "credential.https://github.com.helper=", "-c", "credential.https://github.com.helper=" + helper}
}

func runGh(ctx context.Context, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", args...)
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "NO_COLOR=1")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return "", ErrNoAuth
		}
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("gh %s %s: %s", args[0], args[1], msg)
	}
	return stdout.String(), nil
}

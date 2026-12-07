package github

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strings"
	"time"
)

const ghHost = "github.com"

// errNoAuth is the message shown when neither GITHUB_TOKEN nor gh works.
var errNoAuth = errors.New("not authenticated to GitHub: set GITHUB_TOKEN or install the gh CLI and run `gh auth login`")

// resolver finds tokens for one poll cycle or one call. It is never kept
// beyond that, so tokens are re-read from the environment or gh on every
// use and the daemon stores none. Tokens must never be logged.
type resolver struct {
	env string // GITHUB_TOKEN

	loaded bool
	active string   // gh's active login
	logins []string // every working gh login for github.com
	ghErr  error

	tokens map[string]string // gh login ("" = active account) → token
}

func newResolver() *resolver {
	return &resolver{env: strings.TrimSpace(os.Getenv("GITHUB_TOKEN")), tokens: map[string]string{}}
}

func (r *resolver) source() string {
	if r.env != "" {
		return "env"
	}
	return "gh"
}

// accounts returns gh's active login and every login it knows for github.com.
func (r *resolver) accounts(ctx context.Context) (string, []string, error) {
	if !r.loaded {
		r.loaded = true
		r.active, r.logins, r.ghErr = ghAccounts(ctx)
	}
	return r.active, r.logins, r.ghErr
}

// token returns the token for a repo owned by owner: GITHUB_TOKEN when set,
// else the gh account named owner if gh knows it, else gh's active account.
func (r *resolver) token(ctx context.Context, owner string) (string, error) {
	if r.env != "" {
		return r.env, nil
	}
	_, logins, err := r.accounts(ctx)
	if err != nil {
		return "", err
	}
	user := ""
	for _, l := range logins {
		if strings.EqualFold(l, owner) {
			user = l
			break
		}
	}
	if t, ok := r.tokens[user]; ok {
		return t, nil
	}
	args := []string{"auth", "token", "--hostname", ghHost}
	if user != "" {
		args = append(args, "--user", user)
	}
	out, err := gh(ctx, args...)
	if err != nil {
		return "", err
	}
	t := strings.TrimSpace(out)
	if t == "" {
		return "", errNoAuth
	}
	r.tokens[user] = t
	return t, nil
}

// ghAccounts asks gh which accounts are logged in to github.com.
func ghAccounts(ctx context.Context) (string, []string, error) {
	out, err := gh(ctx, "auth", "status", "--json", "hosts", "--hostname", ghHost)
	if err != nil {
		if errors.Is(err, errNoAuth) {
			return "", nil, err
		}
		// gh older than --json support: parse the text output.
		out, err = gh(ctx, "auth", "status", "--hostname", ghHost)
		active, logins := parseAuthStatusText(out)
		if len(logins) == 0 {
			if err == nil {
				err = errNoAuth
			}
			return "", nil, err
		}
		return active, logins, nil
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
	for _, a := range st.Hosts[ghHost] {
		if a.State != "success" || a.Login == "" {
			continue
		}
		logins = append(logins, a.Login)
		if a.Active {
			active = a.Login
		}
	}
	if len(logins) == 0 {
		return "", nil, fmt.Errorf("gh is not logged in to %s: run `gh auth login`", ghHost)
	}
	if active == "" {
		active = logins[0]
	}
	return active, logins, nil
}

var (
	loggedInRe = regexp.MustCompile(`Logged in to github\.com (?:account|as) ([A-Za-z0-9-]+)`)
	activeRe   = regexp.MustCompile(`Active account: (true|false)`)
)

// parseAuthStatusText reads `gh auth status` text output (gh before --json).
func parseAuthStatusText(out string) (string, []string) {
	var active string
	var logins []string
	for _, line := range strings.Split(out, "\n") {
		if m := loggedInRe.FindStringSubmatch(line); m != nil {
			logins = append(logins, m[1])
		} else if m := activeRe.FindStringSubmatch(line); m != nil && m[1] == "true" && len(logins) > 0 && active == "" {
			active = logins[len(logins)-1]
		}
	}
	if active == "" && len(logins) > 0 {
		active = logins[0]
	}
	return active, logins
}

// gh runs the gh CLI and returns stdout (stderr on failure, in the error).
// A missing gh binary maps to errNoAuth.
func gh(ctx context.Context, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, "gh", args...)
	// Never prompt, never page.
	cmd.Env = append(os.Environ(), "GH_PROMPT_DISABLED=1", "GH_NO_UPDATE_NOTIFIER=1", "NO_COLOR=1")
	var stdout, stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		if errors.Is(err, exec.ErrNotFound) {
			return "", errNoAuth
		}
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return stdout.String() + stderr.String(), fmt.Errorf("gh %s %s: %s", args[0], args[1], msg)
	}
	return stdout.String(), nil
}

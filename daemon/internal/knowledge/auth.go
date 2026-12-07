package knowledge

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

// GitHub auth follows internal/github (a copy, as that package keeps it
// private): GITHUB_TOKEN first, else the gh CLI; a repo owned by one of
// gh's logins uses that account. Tokens are read on every use, never
// stored or logged.

var errNoAuth = errors.New("not authenticated to GitHub: set GITHUB_TOKEN or install the gh CLI and run `gh auth login`")

var loginRe = regexp.MustCompile(`^[A-Za-z0-9-]+$`)

// ghLogins returns gh's active login and every working github.com login.
func ghLogins(ctx context.Context) (string, []string, error) {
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
		return "", nil, errNoAuth
	}
	if active == "" {
		active = logins[0]
	}
	return active, logins, nil
}

// ownerLogin returns the gh login matching owner, or "" when none does
// (or gh is unavailable).
func ownerLogin(ctx context.Context, owner string) string {
	_, logins, err := ghLogins(ctx)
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

// githubToken returns the token for a repo owned by owner ("" = default).
func githubToken(ctx context.Context, owner string) (string, error) {
	if t := strings.TrimSpace(os.Getenv("GITHUB_TOKEN")); t != "" {
		return t, nil
	}
	args := []string{"auth", "token", "--hostname", "github.com"}
	if l := ownerLogin(ctx, owner); l != "" {
		args = append(args, "--user", l)
	}
	out, err := runGh(ctx, args...)
	if err != nil {
		return "", err
	}
	if t := strings.TrimSpace(out); t != "" {
		return t, nil
	}
	return "", errNoAuth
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
			return "", errNoAuth
		}
		msg := strings.TrimSpace(stderr.String())
		if msg == "" {
			msg = err.Error()
		}
		return "", fmt.Errorf("gh %s %s: %s", args[0], args[1], msg)
	}
	return stdout.String(), nil
}

// Package shellenv gives the daemon the PATH of the user's login shell.
//
// An app started from the macOS Finder or Dock, or from a Linux desktop
// launcher, gets a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin on macOS),
// so the CLIs Aven runs (coder, claude, codex, gemini, gh, ...) from
// Homebrew, ~/.local/bin or nvm are not found. avend asks the login shell
// for its PATH once at startup and merges it into its own.
package shellenv

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

// SkipEnv, set to "1", leaves PATH alone (tests that put fakes first).
const SkipEnv = "AVEN_SKIP_SHELL_PATH"

const marker = "__AVEN_PATH__"

// Timeout bounds the login shell.
const Timeout = 3 * time.Second

// Apply merges the login shell's PATH and the common fallbacks into the
// process PATH, on darwin and linux. Failures keep the current PATH and
// log one line.
func Apply(log *slog.Logger) {
	if runtime.GOOS != "darwin" && runtime.GOOS != "linux" {
		return
	}
	if os.Getenv(SkipEnv) == "1" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), Timeout)
	defer cancel()
	login, err := LoginPath(ctx, Shell())
	if err != nil {
		log.Warn("login shell PATH unavailable; keeping the current PATH", "err", err)
	}
	home, _ := os.UserHomeDir()
	os.Setenv("PATH", Merge(login, os.Getenv("PATH"), Fallbacks(home)))
}

// Shell is $SHELL, else /bin/zsh on darwin and /bin/sh elsewhere.
func Shell() string {
	if s := os.Getenv("SHELL"); s != "" {
		return s
	}
	if runtime.GOOS == "darwin" {
		return "/bin/zsh"
	}
	return "/bin/sh"
}

// LoginPath runs `shell -ilc` and returns the PATH it prints between
// markers, so rc files that print to stdout do not matter.
func LoginPath(ctx context.Context, shell string) (string, error) {
	cmd := exec.CommandContext(ctx, shell, "-ilc", `printf '`+marker+`%s`+marker+`' "$PATH"`)
	cmd.Stdin = nil // /dev/null
	cmd.Stderr = nil
	cmd.WaitDelay = time.Second // rc files may leave children holding stdout
	detach(cmd)
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return "", fmt.Errorf("%s: %w", shell, ctx.Err())
	}
	if err != nil {
		return "", fmt.Errorf("%s: %w", shell, err)
	}
	_, rest, ok := bytes.Cut(out, []byte(marker))
	if !ok {
		return "", fmt.Errorf("%s: no PATH in output", shell)
	}
	path, _, ok := bytes.Cut(rest, []byte(marker))
	if !ok {
		return "", fmt.Errorf("%s: no PATH in output", shell)
	}
	p := strings.TrimSpace(string(path))
	if p == "" {
		return "", errors.New(shell + ": empty PATH")
	}
	return p, nil
}

// Fallbacks are common CLI install dirs that exist on this machine.
func Fallbacks(home string) []string {
	dirs := []string{"/opt/homebrew/bin", "/usr/local/bin"}
	if home != "" {
		dirs = append(dirs, filepath.Join(home, ".local", "bin"))
	}
	var out []string
	for _, d := range dirs {
		if st, err := os.Stat(d); err == nil && st.IsDir() {
			out = append(out, d)
		}
	}
	return out
}

// Merge joins login, then current, then extra dirs, keeping the first
// copy of each entry and dropping empty ones.
func Merge(login, current string, extra []string) string {
	sep := string(os.PathListSeparator)
	seen := map[string]bool{}
	var out []string
	add := func(d string) {
		if d != "" && !seen[d] {
			seen[d] = true
			out = append(out, d)
		}
	}
	for _, d := range strings.Split(login, sep) {
		add(d)
	}
	for _, d := range strings.Split(current, sep) {
		add(d)
	}
	for _, d := range extra {
		add(d)
	}
	return strings.Join(out, sep)
}

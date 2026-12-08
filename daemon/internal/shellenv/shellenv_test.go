package shellenv

import (
	"context"
	"io"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// fakeShell writes an executable shell script standing in for $SHELL.
func fakeShell(t *testing.T, body string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("login shell PATH is darwin/linux only")
	}
	p := filepath.Join(t.TempDir(), "fakesh")
	if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func TestLoginPathIgnoresNoise(t *testing.T) {
	// rc files print a banner before and after; the fake checks its args.
	sh := fakeShell(t, `[ "$1" = "-ilc" ] || exit 9
echo "welcome to your shell"
PATH=/opt/tools/bin:/usr/bin
eval "$2"
echo "bye"
`)
	got, err := LoginPath(context.Background(), sh)
	if err != nil || got != "/opt/tools/bin:/usr/bin" {
		t.Fatalf("LoginPath = %q, %v", got, err)
	}
}

func TestLoginPathFailures(t *testing.T) {
	for name, body := range map[string]string{
		"exit":       "exit 1\n",
		"no markers": "echo /usr/bin\n",
		"empty":      "printf '__AVEN_PATH____AVEN_PATH__'\n",
	} {
		if _, err := LoginPath(context.Background(), fakeShell(t, body)); err == nil {
			t.Errorf("%s: no error", name)
		}
	}
	if _, err := LoginPath(context.Background(), filepath.Join(t.TempDir(), "missing")); err == nil {
		t.Error("missing shell: no error")
	}
}

func TestLoginPathTimeout(t *testing.T) {
	sh := fakeShell(t, "sleep 30\n")
	ctx, cancel := context.WithTimeout(context.Background(), 200*time.Millisecond)
	defer cancel()
	start := time.Now()
	if _, err := LoginPath(ctx, sh); err == nil {
		t.Fatal("no error")
	}
	if d := time.Since(start); d > 5*time.Second {
		t.Fatalf("took %v", d)
	}
}

func TestMerge(t *testing.T) {
	got := Merge("/a:/b::/c", "/usr/bin:/b:/bin", []string{"/a", "/x"})
	if want := "/a:/b:/c:/usr/bin:/bin:/x"; got != want {
		t.Fatalf("Merge = %q, want %q", got, want)
	}
	if got := Merge("", "/usr/bin:/bin", nil); got != "/usr/bin:/bin" {
		t.Fatalf("Merge without login = %q", got)
	}
}

func TestFallbacks(t *testing.T) {
	home := t.TempDir()
	if got := Fallbacks(home); containsDir(got, filepath.Join(home, ".local", "bin")) {
		t.Fatalf("missing dir listed: %v", got)
	}
	local := filepath.Join(home, ".local", "bin")
	os.MkdirAll(local, 0o755)
	if got := Fallbacks(home); !containsDir(got, local) {
		t.Fatalf("~/.local/bin not listed: %v", got)
	}
}

func containsDir(dirs []string, d string) bool {
	for _, x := range dirs {
		if x == d {
			return true
		}
	}
	return false
}

func TestApply(t *testing.T) {
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	sh := fakeShell(t, `PATH=/login/bin:/usr/bin; eval "$2"`+"\n")
	t.Setenv("SHELL", sh)
	t.Setenv("PATH", "/usr/bin:/bin")

	t.Setenv(SkipEnv, "1")
	Apply(log)
	if os.Getenv("PATH") != "/usr/bin:/bin" {
		t.Fatalf("skipped Apply changed PATH: %s", os.Getenv("PATH"))
	}

	t.Setenv(SkipEnv, "")
	Apply(log)
	if got := os.Getenv("PATH"); !strings.HasPrefix(got, "/login/bin:/usr/bin:/bin") {
		t.Fatalf("PATH = %q", got)
	}

	// A failing shell keeps the current PATH first.
	t.Setenv("SHELL", fakeShell(t, "exit 1\n"))
	t.Setenv("PATH", "/usr/bin:/bin")
	Apply(log)
	if got := os.Getenv("PATH"); !strings.HasPrefix(got, "/usr/bin:/bin") {
		t.Fatalf("PATH after failure = %q", got)
	}
}

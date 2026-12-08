//go:build windows

package sessions

import (
	"bytes"
	"context"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// ConPTY tests: the unix tests (sessions_test.go) need sh, cat, stty.

func TestConPTYOutputEnvAndExitCode(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "cmd.exe", "/d", "/c", "echo hello-%AVEN_SESSION_ID% & exit 3")
	outs := drain(t, watch(t, m, s.Id, 0))
	if got := data(outs); !bytes.Contains(got, []byte("hello-"+s.Id)) {
		t.Fatalf("output %q lacks hello-%s", got, s.Id)
	}
	if code := exit(t, outs).ExitCode; code != 3 {
		t.Fatalf("exit code %d, want 3", code)
	}
	if s.Pid == 0 {
		t.Fatal("no pid")
	}
}

func TestConPTYInputResizeAndExit(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "cmd.exe", "/d", "/q")
	ch := watch(t, m, s.Id, 0)
	if err := m.Write(s.Id, []byte("echo abc%COMSPEC:~0,0%xyz\r\n")); err != nil {
		t.Fatal(err)
	}
	// The expansion proves cmd ran the line (the typed echo shows it raw).
	readUntil(t, ch, "abcxyz")
	if err := m.Resize(s.Id, 120, 40); err != nil {
		t.Fatal(err)
	}
	if got, _ := m.Get(s.Id); got.Cols != 120 || got.Rows != 40 {
		t.Fatalf("size after resize: %v", got)
	}
	if err := m.Write(s.Id, []byte("exit 5\r\n")); err != nil {
		t.Fatal(err)
	}
	waitExit(t, m, s.Id)
	if got, _ := m.Get(s.Id); got.ExitCode != 5 {
		t.Fatalf("exit code %d, want 5", got.ExitCode)
	}
}

func TestConPTYKill(t *testing.T) {
	m, _ := newManager(t, nil)
	m.killGrace = 500 * time.Millisecond
	// ping waits ~60s; it runs as cmd's child, inside the session's job.
	s := create(t, m, "cmd.exe", "/d", "/c", "ping -n 60 127.0.0.1 >nul")
	time.Sleep(300 * time.Millisecond)
	began := time.Now()
	if err := m.Kill(s.Id); err != nil {
		t.Fatal(err)
	}
	waitExit(t, m, s.Id)
	if d := time.Since(began); d > 15*time.Second {
		t.Fatalf("kill took %v", d)
	}
}

func TestDefaultShellIsPowerShellOrCmd(t *testing.T) {
	m, _ := newManager(t, nil)
	s, err := m.Create(context.Background(), CreateOptions{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	// Wait for the shell to exit: until it does, it holds the temp dir as
	// its cwd and Windows refuses to remove it at cleanup.
	defer func() {
		m.Kill(s.Id)
		waitExit(t, m, s.Id)
	}()
	switch strings.ToLower(filepath.Base(s.Argv[0])) {
	case "pwsh.exe", "powershell.exe", "cmd.exe":
	default:
		t.Fatalf("default shell %v", s.Argv)
	}
}

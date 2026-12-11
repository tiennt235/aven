//go:build !windows

package agentcli

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The shim's default socket reaches the CLI without quotes (plain
// terminals have no AVEN_SOCKET), and an AVEN_SOCKET already set wins.
func TestShimSocket(t *testing.T) {
	dir := t.TempDir()
	fake := filepath.Join(dir, "avend")
	if err := os.WriteFile(fake, []byte("#!/bin/sh\nprintf '%s|%s' \"$AVEN_SOCKET\" \"$*\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "it's a", "d.sock")
	if err := InstallShim(filepath.Join(dir, "shims"), fake, sock); err != nil {
		t.Fatal(err)
	}
	run := func(env ...string) string {
		cmd := exec.Command(filepath.Join(dir, "shims", "aven"), "terminal", "list")
		cmd.Env = append([]string{"PATH=/usr/bin:/bin"}, env...)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s", err, out)
		}
		return strings.TrimSpace(string(out))
	}
	if got := run(); got != sock+"|cli terminal list" {
		t.Fatalf("default socket: %q", got)
	}
	if got := run("AVEN_SOCKET=/other.sock"); got != "/other.sock|cli terminal list" {
		t.Fatalf("set socket: %q", got)
	}
}

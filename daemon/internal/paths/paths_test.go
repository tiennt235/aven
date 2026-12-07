package paths

import (
	"runtime"
	"strings"
	"testing"
)

func TestPipeName(t *testing.T) {
	t.Setenv("USERNAME", `CORP\Jane Doe`)
	t.Setenv("AVEN_HOME", "")
	if got := PipeName(); got != `\\.\pipe\avend-Jane_Doe` {
		t.Fatalf("PipeName = %q", got)
	}
	// Same value as apps/desktop's pipeName for this home.
	t.Setenv("AVEN_HOME", `C:\Users\jane\aven-dev`)
	if got := PipeName(); got != `\\.\pipe\avend-Jane_Doe-afe926bd` {
		t.Fatalf("PipeName with AVEN_HOME = %q", got)
	}
}

func TestSocketPath(t *testing.T) {
	t.Setenv("AVEN_HOME", t.TempDir())
	p, err := SocketPath()
	if err != nil {
		t.Fatal(err)
	}
	if runtime.GOOS == "windows" {
		if !strings.HasPrefix(p, `\\.\pipe\avend-`) {
			t.Fatalf("SocketPath = %q, want a pipe", p)
		}
	} else if !strings.HasSuffix(p, "avend.sock") {
		t.Fatalf("SocketPath = %q", p)
	}
}

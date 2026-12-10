package agentcli

import (
	"bytes"
	"context"
	"path/filepath"
	"strings"
	"testing"
)

func run(t *testing.T, args ...string) (int, string, string) {
	t.Helper()
	var out, errb bytes.Buffer
	code := Run(context.Background(), args, Env{Socket: filepath.Join(t.TempDir(), "none.sock"), SessionID: "ses_1", Stdout: &out, Stderr: &errb})
	return code, out.String(), errb.String()
}

func TestHelpAndSkills(t *testing.T) {
	if code, out, _ := run(t); code != 0 || !strings.Contains(out, "orchestration") {
		t.Fatalf("help: %d %q", code, out)
	}
	if code, out, _ := run(t, "terminal", "--help"); code != 0 || !strings.Contains(out, "aven terminal wait") {
		t.Fatalf("terminal help: %d %q", code, out)
	}
	if code, out, _ := run(t, "skills", "get", "orchestration"); code != 0 || !strings.HasPrefix(out, "# Aven orchestration") {
		t.Fatalf("skills get: %d %q", code, out)
	}
	if code, out, _ := run(t, "skills", "get", "aven-cli"); code != 0 || !strings.HasPrefix(out, "# Aven CLI") {
		t.Fatalf("skills get: %d %q", code, out)
	}
	if code, out, _ := run(t, "skills"); code != 0 || !strings.Contains(out, "aven-cli\t") {
		t.Fatalf("skills: %d %q", code, out)
	}
}

func TestUsageAndErrors(t *testing.T) {
	if code, _, errs := run(t, "nope"); code != 1 || !strings.Contains(errs, "unknown command") {
		t.Fatalf("%d %q", code, errs)
	}
	if code, _, errs := run(t, "orchestration", "worker-start", "--spec", "x"); code != 1 || !strings.Contains(errs, "--task-title") {
		t.Fatalf("%d %q", code, errs)
	}
	if code, _, errs := run(t, "worktree", "remove"); code != 1 || !strings.Contains(errs, "name the worktree") {
		t.Fatalf("%d %q", code, errs)
	}
	// No daemon: a JSON error on stderr with --json.
	code, out, errs := run(t, "agent", "stop", "agt_1", "--json")
	if code != 1 || out != "" || !strings.Contains(errs, `"error"`) || !strings.Contains(errs, "cannot reach the Aven daemon") {
		t.Fatalf("%d %q %q", code, out, errs)
	}
}

func TestStripANSIAndLastLines(t *testing.T) {
	in := "\x1b[1mbold\x1b[0m\r\nprogress 10%\rprogress 100%\r\n\x1b]0;title\x07plain \x1b[?25l\n\n"
	got := StripANSI(in)
	if got != "bold\nprogress 100%\nplain\n\n" {
		t.Fatalf("StripANSI = %q", got)
	}
	if l := LastLines(got, 2); l != "progress 100%\nplain" {
		t.Fatalf("LastLines = %q", l)
	}
}

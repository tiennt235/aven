package agentcli

import (
	"bytes"
	"context"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"rsc.io/qr"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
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
	if code, out, _ := run(t, "terminal", "--help"); code != 0 || !strings.Contains(out, "aven terminal wait") || !strings.Contains(out, "aven terminal open") {
		t.Fatalf("terminal help: %d %q", code, out)
	}
	if code, out, _ := run(t, "skills", "get", "orchestration"); code != 0 || !strings.HasPrefix(out, "# Aven\n") {
		t.Fatalf("skills get: %d %q", code, out)
	}
	if code, out, _ := run(t, "skills", "get", "aven-cli"); code != 0 || !strings.HasPrefix(out, "# Aven\n") {
		t.Fatalf("skills get: %d %q", code, out)
	}
	if code, out, _ := run(t, "skills", "get", "aven"); code != 0 || !strings.HasPrefix(out, "# Aven\n") || !strings.Contains(out, "worker-start") {
		t.Fatalf("skills get: %d %q", code, out)
	}
	if code, out, _ := run(t, "skills"); code != 0 || !strings.Contains(out, "aven\t") {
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
	if code, _, errs := run(t, "terminal", "open", "pnpm", "dev"); code != 1 || !strings.Contains(errs, "--cmd") {
		t.Fatalf("%d %q", code, errs)
	}
	// An empty selector is refused before reaching the daemon: it never
	// means "current" (that would close the caller's own terminal).
	for _, args := range [][]string{
		{"terminal", "close", ""}, {"terminal", "send", " ", "--text", "x"}, {"terminal", "read", ""},
		{"terminal", "wait", ""}, {"agent", "stop", ""},
	} {
		code, _, errs := run(t, args...)
		if code != 1 || !strings.Contains(errs, "name a") || strings.Contains(errs, "cannot reach") {
			t.Errorf("%q: %d %q", args, code, errs)
		}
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

func TestCleanTextAndPrintMessages(t *testing.T) {
	in := "ok\x1b[2J\x1b]0;pwn\x07 \u009b31m\r\x08tab\there\nnext\x00\x7f\xff"
	if got := CleanText(in); got != "ok 31mtab\there\nnext�" {
		t.Fatalf("CleanText = %q", got)
	}
	var b bytes.Buffer
	printMessages(&b, []*avenv1.OrchestrationMessage{{
		Id: "msg_1", FromAgentId: "agt_\x1b[1mw", Subject: "Done\x1b[31m!\nsecond", Body: "line1\x1b]52;c;Zm9v\x07\nline2\r", ReportPath: "/r\x1b[0m.md",
	}})
	out := b.String()
	if strings.ContainsAny(out, "\x1b\r\x07") {
		t.Fatalf("control characters printed: %q", out)
	}
	if !strings.Contains(out, "  Done! second\n") || !strings.Contains(out, "  line1\n  line2\n") || !strings.Contains(out, "Report: /r.md") {
		t.Fatalf("printed %q", out)
	}
}

// The half-block drawing reads back as the code's modules, quiet zone
// included, in both styles.
func TestRenderQR(t *testing.T) {
	const url = "http://100.101.102.103:7420/pair#xuV9NgBTXURQqOf19B83Tf0IzKu7X2xCB5-tkaw7OD4"
	code, err := qr.Encode(url, qr.M)
	if err != nil {
		t.Fatal(err)
	}
	for _, color := range []bool{false, true} {
		s, err := renderQR(url, color)
		if err != nil {
			t.Fatal(err)
		}
		lines := strings.Split(strings.TrimSuffix(s, "\n"), "\n")
		size := code.Size + 4
		if len(lines) != (size+1)/2 {
			t.Fatalf("color=%v: %d lines for %d modules", color, len(lines), size)
		}
		cell := regexp.MustCompile(`\x1b\[(\d+);(\d+)m▀`)
		for ly, line := range lines {
			var cells [][2]bool // top, bottom dark
			if color {
				for _, m := range cell.FindAllStringSubmatch(line, -1) {
					cells = append(cells, [2]bool{m[1] == "30", m[2] == "40"})
				}
			} else {
				for _, r := range line {
					cells = append(cells, [2]bool{r == '█' || r == '▀', r == '█' || r == '▄'})
				}
			}
			if len(cells) != size {
				t.Fatalf("color=%v line %d: %d cells, want %d", color, ly, len(cells), size)
			}
			for x, c := range cells {
				y := ly*2 - 2
				if c[0] != code.Black(x-2, y) || c[1] != code.Black(x-2, y+1) {
					t.Fatalf("color=%v: module (%d,%d) drawn wrong", color, x-2, y)
				}
			}
		}
	}
}

package chat

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// line is one message as the tests compare it: "user: …", "assistant: …",
// "tool: <summary> [done] [failed]".
func line(m *avenv1.ChatMessage) string {
	switch m.Role {
	case avenv1.ChatRole_CHAT_ROLE_USER:
		return "user: " + m.Text
	case avenv1.ChatRole_CHAT_ROLE_ASSISTANT:
		return "assistant: " + m.Text
	}
	s := "tool: " + m.Tool.GetSummary()
	if m.Tool.GetDone() {
		s += " [done]"
	}
	if m.Tool.GetFailed() {
		s += " [failed]"
	}
	return s
}

func lines(msgs []*avenv1.ChatMessage) []string {
	out := make([]string, len(msgs))
	for i, m := range msgs {
		out[i] = line(m)
		if m.Index != uint32(i) && len(msgs) > 0 && msgs[0].Index == 0 {
			out[i] += fmt.Sprintf(" (index %d)", m.Index)
		}
	}
	return out
}

func equal(t *testing.T, got, want []string) {
	t.Helper()
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("got:\n  %s\nwant:\n  %s", strings.Join(got, "\n  "), strings.Join(want, "\n  "))
	}
}

func readAll(t *testing.T, kind, path string) *Reader {
	t.Helper()
	r := NewReader(kind, path)
	if _, err := r.Update(); err != nil {
		t.Fatal(err)
	}
	return r
}

func TestClaudeFixture(t *testing.T) {
	r := readAll(t, kindClaude, "testdata/claude.jsonl")
	msgs, _, _ := r.Since(0, 0)
	equal(t, lines(msgs), []string{
		"user: /model opus",
		"user: Fix the **flaky** test in `remote.go`\n\n- keep the API\n- add a test",
		"assistant: Looking at the test first.",
		"tool: Ran go test ./internal/machines/ -run Remote… [done] [failed]",
		"tool: Edited remote.go [done]",
		"tool: Used create_pull_request (github): Fix flaky test",
		"assistant: Fixed it:\n\n```go\nreturn err\n```\n\nThe test passes now.",
	})
	bash := msgs[3].Tool
	if bash.Name != "Bash" || !strings.HasPrefix(bash.Input, "go test ./internal/machines/ -run Remote\n# second line") || !strings.Contains(bash.Output, "FAIL: TestRemote") {
		t.Fatalf("bash tool: %v", bash)
	}
	if edit := msgs[4].Tool; edit.Input != "/work/aven/daemon/internal/machines/remote.go\n- return nil\n+ return err" || edit.Output != "The file has been updated." {
		t.Fatalf("edit tool: %q / %q", edit.Input, edit.Output)
	}
	if msgs[1].AtUnixMs != time.Date(2026, 12, 14, 8, 0, 3, 0, time.UTC).UnixMilli() {
		t.Fatalf("time: %d", msgs[1].AtUnixMs)
	}
	// The MCP call has no result yet: it is the running step.
	if got := r.Running(); got != "" {
		t.Fatalf("running after a reply: %q", got)
	}
}

func TestCodexFixture(t *testing.T) {
	r := readAll(t, kindCodex, "testdata/codex.jsonl")
	msgs, _, _ := r.Since(0, 0)
	equal(t, lines(msgs), []string{
		"user: Run the tests and fix what fails",
		"tool: Ran go test ./... [done] [failed]",
		"tool: Edited x.go and x_test.go [done]",
		"tool: Ran go test ./... [done]",
		"assistant: All tests pass. I changed `x.go`.",
	})
	if out := msgs[1].Tool.Output; out != "--- FAIL: TestX\nFAIL" {
		t.Fatalf("shell output: %q", out)
	}
	if !strings.HasPrefix(msgs[2].Tool.Input, "*** Begin Patch") {
		t.Fatalf("patch input: %q", msgs[2].Tool.Input)
	}
}

// Appends are read from the last offset; a partial last line waits until
// it is complete; a tool result changes an earlier message, which Since
// returns again.
func TestIncremental(t *testing.T) {
	src, err := os.ReadFile("testdata/claude.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	all := strings.SplitAfter(string(src), "\n")
	path := filepath.Join(t.TempDir(), "s.jsonl")
	// Up to the Bash call, then half of the line with its result.
	cut := 11
	half := all[cut][:len(all[cut])/2]
	if err := os.WriteFile(path, []byte(strings.Join(all[:cut], "")+half), 0o600); err != nil {
		t.Fatal(err)
	}
	r := NewReader(kindClaude, path)
	if changed, err := r.Update(); err != nil || !changed {
		t.Fatalf("first update: %v %v", changed, err)
	}
	msgs, rev, _ := r.Since(0, 0)
	if len(msgs) != 4 || r.Running() != "Ran go test ./internal/machines/ -run Remote…" {
		t.Fatalf("before the result: %v, running %q", lines(msgs), r.Running())
	}
	off := r.off
	if changed, _ := r.Update(); changed || r.off != off {
		t.Fatal("an update with nothing new changed something")
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(all[cut][len(half):] + all[cut+1]); err != nil {
		t.Fatal(err)
	}
	if changed, _ := r.Update(); !changed {
		t.Fatal("append not seen")
	}
	got, _, _ := r.Since(rev, 0)
	// The Bash call (its result came) and nothing new: line cut+1 is a sidechain.
	equal(t, lines(got), []string{"tool: Ran go test ./internal/machines/ -run Remote… [done] [failed]"})
	if got[0].Index != 3 {
		t.Fatalf("changed message index %d", got[0].Index)
	}
	if r.Running() != "" {
		t.Fatalf("running after the result: %q", r.Running())
	}
	// Limit: the newest n on a first read.
	if last, _, _ := r.Since(0, 2); len(last) != 2 || last[0].Index != 2 {
		t.Fatalf("limit: %v", lines(last))
	}
	if before := r.Before(3, 2); len(before) != 2 || before[0].Index != 1 {
		t.Fatalf("before: %v", lines(before))
	}
}

// A file replaced or cut shorter is read again from the start.
func TestReplacedFile(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "s.jsonl")
	user := func(text string) string {
		return fmt.Sprintf(`{"type":"user","message":{"role":"user","content":%q},"timestamp":"2026-12-14T08:00:00Z"}`+"\n", text)
	}
	if err := os.WriteFile(path, []byte(user("one")+user("two")), 0o600); err != nil {
		t.Fatal(err)
	}
	r := readAll(t, kindClaude, path)
	gen := r.Gen()
	if err := os.WriteFile(path, []byte(user("three")), 0o600); err != nil {
		t.Fatal(err)
	}
	if changed, _ := r.Update(); !changed || r.Gen() == gen {
		t.Fatal("a shorter file was not read again")
	}
	msgs, _, _ := r.Since(0, 0)
	equal(t, lines(msgs), []string{"user: three"})
}

// A big transcript is read once; each later update reads only what was
// appended.
func TestLargeTranscriptReadOnce(t *testing.T) {
	path := filepath.Join(t.TempDir(), "big.jsonl")
	var b strings.Builder
	pad := strings.Repeat("x", 4000)
	for i := range 2000 {
		fmt.Fprintf(&b, `{"type":"attachment","attachment":{"content":%q}}`+"\n", pad)
		fmt.Fprintf(&b, `{"type":"user","message":{"role":"user","content":"prompt %d"},"timestamp":"2026-12-14T08:00:00Z"}`+"\n", i)
	}
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	r := readAll(t, kindClaude, path)
	if r.Len() != 2000 {
		t.Fatalf("messages: %d", r.Len())
	}
	f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	_, _ = f.WriteString(`{"type":"assistant","message":{"id":"m","role":"assistant","content":[{"type":"text","text":"done"}]}}` + "\n")
	f.Close()
	start := r.off
	if _, err := r.Update(); err != nil {
		t.Fatal(err)
	}
	if r.Len() != 2001 || r.off-start > 200 {
		t.Fatalf("len %d, read %d bytes", r.Len(), r.off-start)
	}
}

func TestToolSummaries(t *testing.T) {
	cases := []struct {
		got, want string
	}{
		{claudeTool("Read", map[string]any{"file_path": "/a/b/c.go"}).Summary, "Read c.go"},
		{claudeTool("Write", map[string]any{"file_path": "/a/new.md"}).Summary, "Wrote new.md"},
		{claudeTool("Grep", map[string]any{"pattern": "TODO"}).Summary, "Searched for TODO"},
		{claudeTool("WebFetch", map[string]any{"url": "https://go.dev/doc/"}).Summary, "Fetched go.dev/doc"},
		{claudeTool("Task", map[string]any{"description": "Find callers"}).Summary, "Ran a sub-agent: Find callers"},
		{claudeTool("TodoWrite", map[string]any{}).Summary, "Updated the to-do list"},
		{claudeTool("Bash", map[string]any{"command": strings.Repeat("a", 100)}).Summary, "Ran " + strings.Repeat("a", 80) + "…"},
		{codexTool("shell", map[string]any{"command": []any{"git", "status"}}, "").Summary, "Ran git status"},
		{codexTool("apply_patch", map[string]any{"input": "*** Update File: a.go\n*** Update File: b.go\n*** Delete File: c.go\n"}, "").Summary, "Edited a.go and 2 more"},
		{codexTool("update_plan", map[string]any{}, "").Summary, "Updated the plan"},
	}
	for _, c := range cases {
		if c.got != c.want {
			t.Errorf("got %q, want %q", c.got, c.want)
		}
	}
}

func TestLocateCodex(t *testing.T) {
	root := t.TempDir()
	day := filepath.Join(root, "2026", "12", "14")
	if err := os.MkdirAll(day, 0o700); err != nil {
		t.Fatal(err)
	}
	start := time.Date(2026, 12, 14, 8, 0, 0, 0, time.UTC)
	write := func(name, cwd string, at time.Time) string {
		p := filepath.Join(day, name)
		meta := fmt.Sprintf(`{"timestamp":%q,"type":"session_meta","payload":{"id":"x","timestamp":%q,"cwd":%q}}`+"\n", at.Format(time.RFC3339Nano), at.Format(time.RFC3339Nano), cwd)
		if err := os.WriteFile(p, []byte(meta), 0o600); err != nil {
			t.Fatal(err)
		}
		now := time.Now()
		_ = os.Chtimes(p, now, now)
		return p
	}
	write("rollout-old.jsonl", "/work/aven", start.Add(-time.Hour))  // before the agent
	write("rollout-other.jsonl", "/work/other", start.Add(time.Second)) // another folder
	want := write("rollout-mine.jsonl", "/work/aven", start.Add(2*time.Second))
	write("rollout-later.jsonl", "/work/aven", start.Add(time.Minute)) // a later agent's
	a := &avenv1.Agent{Kind: kindCodex, Cwd: "/work/aven/", StartedAtUnixMs: start.UnixMilli()}
	if got := locateCodex(root, a); got != want {
		t.Fatalf("located %q, want %q", got, want)
	}
	if got := locateCodex(root, &avenv1.Agent{Kind: kindCodex, Cwd: "/elsewhere", StartedAtUnixMs: start.UnixMilli()}); got != "" {
		t.Fatalf("located %q for another cwd", got)
	}
}

func TestParseOptions(t *testing.T) {
	screen := "Bash command\n\n  go test ./...\n\nDo you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again for go test commands in\n     /work/aven\n  3. No, and tell Claude what to do differently (esc)\n"
	got := ParseOptions(screen)
	if len(got) != 3 || got[0].Label != "Yes" || got[2].Num != 3 {
		t.Fatalf("options: %+v", got)
	}
	if ParseOptions("1. only one\nplain") != nil {
		t.Fatal("a single numbered line is not a prompt")
	}
}

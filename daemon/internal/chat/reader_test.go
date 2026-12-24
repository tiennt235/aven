package chat

import (
	"bytes"
	"encoding/base64"
	"fmt"
	"image"
	"image/png"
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
	case avenv1.ChatRole_CHAT_ROLE_SYSTEM:
		return "system: " + m.Text
	case avenv1.ChatRole_CHAT_ROLE_COMMAND:
		s := "command: " + m.Text
		if o := m.Command.GetOutput(); o != "" {
			s += " = " + o
		}
		return s
	}
	s := "tool: " + m.Tool.GetSummary()
	if m.Tool.GetDone() {
		s += " [done]"
	}
	if m.Tool.GetFailed() {
		s += " [failed]"
	}
	if m.Tool.GetStopped() {
		s += " [stopped]"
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
		"command: /model opus = Set model to opus",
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
	write("rollout-old.jsonl", "/work/aven", start.Add(-time.Hour))     // before the agent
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
	if string(got[1].Keys) != "2" {
		t.Fatalf("numbered keys: %q", got[1].Keys)
	}
}

// Claude Code's first-run trust prompt, as its screen shows it: no
// numbers, a cursor, and a hint under it.
func TestParseOptionsCursorMenu(t *testing.T) {
	screen := " Trust this folder?\n /tmp/x/alpha\n\n Files here can run code without asking. Learn more\n\n ❯ No, exit\n   Yes, I trust this folder\n\n enter to confirm · esc to cancel\n"
	got := ParseOptions(screen)
	if len(got) != 2 || got[0].Label != "No, exit" || got[1].Label != "Yes, I trust this folder" || got[1].Num != 2 {
		t.Fatalf("options: %+v", got)
	}
	if string(got[0].Keys) != "\r" || string(got[1].Keys) != "\x1b[B\r" {
		t.Fatalf("keys: %q %q", got[0].Keys, got[1].Keys)
	}
	// The cursor on the second item: the first is one Up away.
	up := ParseOptions("   No, exit\n ❯ Yes, I trust this folder\n enter to confirm\n")
	if len(up) != 2 || string(up[0].Keys) != "\x1b[A\r" || string(up[1].Keys) != "\r" {
		t.Fatalf("cursor second: %+v", up)
	}
	// Claude Code's input line has a cursor too, but no menu under it.
	if got := ParseOptions("────\n❯ Try \"refactor <filepath>\"\n────\n  ⏵⏵ auto mode on (shift+tab to cycle)\n"); got != nil {
		t.Fatalf("input line read as a menu: %+v", got)
	}
	// No confirm hint: not a menu.
	if got := ParseOptions(" ❯ one\n   two\n"); got != nil {
		t.Fatalf("menu without a hint: %+v", got)
	}
}

// pngBase64 is a w×h PNG, base64.
func pngBase64(t *testing.T, w, h int) (string, []byte) {
	t.Helper()
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewRGBA(image.Rect(0, 0, w, h))); err != nil {
		t.Fatal(err)
	}
	return base64.StdEncoding.EncodeToString(b.Bytes()), b.Bytes()
}

func writeLines(t *testing.T, lines ...string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "s.jsonl")
	if err := os.WriteFile(path, []byte(strings.Join(lines, "\n")+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	return path
}

// Images stay in the transcript: a user's pasted image and a tool's image
// result become references with their size, and Image reads the bytes
// again from the line that holds them.
func TestClaudeImages(t *testing.T) {
	a, aBytes := pngBase64(t, 3, 2)
	b, bBytes := pngBase64(t, 5, 4)
	path := writeLines(t,
		`{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Read","input":{"file_path":"/w/shot.png"}}]},"timestamp":"2026-12-14T08:00:00Z"}`,
		`{"type":"user","message":{"role":"user","content":[{"tool_use_id":"t1","type":"tool_result","content":[{"type":"image","source":{"type":"base64","data":"`+a+`","media_type":"image/png"}}]}]},"timestamp":"2026-12-14T08:00:01Z"}`,
		`{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Image #1] this is broken"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"`+b+`"}}]},"promptSource":"typed","origin":{"kind":"human"},"timestamp":"2026-12-14T08:00:02Z"}`,
	)
	r := readAll(t, kindClaude, path)
	msgs, _, _ := r.Since(0, 0)
	equal(t, lines(msgs), []string{"tool: Read shot.png [done]", "user: [Image #1] this is broken"})
	if im := msgs[0].Images; len(im) != 1 || im[0].Width != 3 || im[0].Height != 2 || im[0].MediaType != "image/png" || im[0].Bytes != uint64(len(aBytes)) {
		t.Fatalf("tool image: %v", im)
	}
	if im := msgs[1].Images; len(im) != 1 || im[0].Width != 5 || im[0].Part != 0 {
		t.Fatalf("user image: %v", im)
	}
	if msgs[0].Tool.Output != "" {
		t.Fatalf("tool output: %q", msgs[0].Tool.Output)
	}
	got, mt, err := r.Image(1, 0)
	if err != nil || mt != "image/png" || !bytes.Equal(got, bBytes) {
		t.Fatalf("Image(1, 0): %v %q %d bytes", err, mt, len(got))
	}
	if got, _, err := r.Image(0, 0); err != nil || !bytes.Equal(got, aBytes) {
		t.Fatalf("Image(0, 0): %v", err)
	}
	if _, _, err := r.Image(1, 1); err != errNoImage {
		t.Fatalf("missing part: %v", err)
	}
	if _, _, err := r.Image(7, 0); err != errNoImage {
		t.Fatalf("missing message: %v", err)
	}
}

// A task notification is Claude Code's own "user" record (promptSource
// system, origin task-notification): one quiet system line with its
// summary, not the user's message. The line is as Claude Code 2.1.335
// wrote it.
func TestClaudeSystemEntries(t *testing.T) {
	path := writeLines(t,
		`{"parentUuid":"e5188e6f-e185-4e85-a111-f34ca5ee3cc3","isSidechain":false,"promptId":"e203bbc1-8966-471e-94f0-aef6d2c6a3a2","type":"user","message":{"role":"user","content":"<task-notification>\n<task-id>bpmsb3l6f</task-id>\n<tool-use-id>toolu_013NvZYfFjbJ2yFHP21mzmey</tool-use-id>\n<output-file>/tmp/claude-1000/-home-coder-orca-workspaces-aven-general/b636dbe2/tasks/bpmsb3l6f.output</output-file>\n<status>completed</status>\n<summary>Background command \"Watch CI run for the Windows merge\" completed (exit code 0)</summary>\n</task-notification>"},"uuid":"765aabd0-ab15-492c-8cb0-d9e02da12fdd","timestamp":"2026-12-07T11:10:51.344Z","permissionMode":"bypassPermissions","origin":{"kind":"task-notification","producer":"session-task","runId":"0mxd5rq9f-f196d423"},"promptSource":"system","sentAtMs":1796641851135,"rowSource":"recorded","turnOrigin":"task_notification","userType":"external","entrypoint":"cli","version":"2.1.335"}`,
		`{"type":"user","message":{"role":"user","content":"<task-notification>\n<status>failed</status>\n</task-notification>"},"origin":{"kind":"task-notification"},"timestamp":"2026-12-07T11:11:00Z"}`,
		`{"type":"user","message":{"role":"user","content":"Thanks"},"promptSource":"typed","origin":{"kind":"human"},"timestamp":"2026-12-07T11:12:00Z"}`,
	)
	msgs, _, _ := readAll(t, kindClaude, path).Since(0, 0)
	equal(t, lines(msgs), []string{
		`system: Background command "Watch CI run for the Windows merge" completed (exit code 0)`,
		"system: Background task failed",
		"user: Thanks",
	})
}

// A message the chat sends reaches Claude Code as a paste, and 2.1.35x
// records it wrapped in pasted_content tags: the chat shows the text alone.
func TestClaudePastedContent(t *testing.T) {
	path := writeLines(t,
		`{"type":"user","message":{"role":"user","content":"\n\n<pasted_content id=\"04b6\">\nwhy i type /usage in chat\n  Current week   39% used\n</pasted_content id=\"04b6\">\n"},"promptSource":"typed","origin":{"kind":"human"},"timestamp":"2026-12-21T19:01:00Z"}`,
		`{"type":"user","message":{"role":"user","content":"before <pasted_content id=\"a1\">\npasted\n</pasted_content id=\"a1\">after"},"promptSource":"typed","origin":{"kind":"human"},"timestamp":"2026-12-21T19:02:00Z"}`,
	)
	msgs, _, _ := readAll(t, kindClaude, path).Since(0, 0)
	equal(t, lines(msgs), []string{
		"user: why i type /usage in chat\n  Current week   39% used",
		"user: before pasted\nafter",
	})
}

// The model and effort come from the main thread's api-request records
// (not a sub-agent's), the permission mode from permission-mode records
// and user records.
func TestClaudeMode(t *testing.T) {
	path := writeLines(t,
		`{"type":"permission-mode","permissionMode":"default","sessionId":"s"}`,
		`{"type":"api-request","querySource":"repl_main_thread","params":{"model":"claude-opus-5-5","max_tokens":128000,"output_config":{"effort":"medium"}}}`,
		`{"type":"api-request","querySource":"agent:custom","params":{"model":"claude-haiku-5-5"}}`,
		`{"type":"user","message":{"role":"user","content":"go"},"permissionMode":"acceptEdits","timestamp":"2026-12-07T11:12:00Z"}`,
	)
	r := readAll(t, kindClaude, path)
	if m, e, p := r.Mode(); m != "claude-opus-5-5" || e != "medium" || p != "acceptEdits" {
		t.Fatalf("mode: %q %q %q", m, e, p)
	}
	f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(`{"type":"api-request","querySource":"repl_main_thread","params":{"model":"claude-sonnet-5-5","output_config":{"effort":"high"}}}` + "\n")
	f.Close()
	if changed, _ := r.Update(); !changed {
		t.Fatal("a new mode is a change")
	}
	if m, e, _ := r.Mode(); m != "claude-sonnet-5-5" || e != "high" {
		t.Fatalf("mode after: %q %q", m, e)
	}
}

// Codex: a user message's input_image, view_image's image (a user message
// after the call) as the tool's, and turn_context's model and effort.
func TestCodexImagesAndMode(t *testing.T) {
	a, aBytes := pngBase64(t, 2, 2)
	b, _ := pngBase64(t, 6, 1)
	path := writeLines(t,
		`{"timestamp":"2026-12-14T08:00:00Z","type":"turn_context","payload":{"cwd":"/w","model":"gpt-5-codex","effort":"high","summary":"auto"}}`,
		`{"timestamp":"2026-12-14T08:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"look"},{"type":"input_image","image_url":"data:image/png;base64,`+a+`"}]}}`,
		`{"timestamp":"2026-12-14T08:00:02Z","type":"response_item","payload":{"type":"function_call","name":"view_image","arguments":"{\"path\":\"/w/x.png\"}","call_id":"c1"}}`,
		`{"timestamp":"2026-12-14T08:00:03Z","type":"response_item","payload":{"type":"function_call_output","call_id":"c1","output":"attached"}}`,
		`{"timestamp":"2026-12-14T08:00:03Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_image","image_url":"data:image/png;base64,`+b+`"}]}}`,
	)
	r := readAll(t, kindCodex, path)
	msgs, _, _ := r.Since(0, 0)
	equal(t, lines(msgs), []string{"user: look", "tool: Viewed x.png [done]"})
	if len(msgs[0].Images) != 1 || len(msgs[1].Images) != 1 || msgs[1].Images[0].Width != 6 {
		t.Fatalf("images: %v / %v", msgs[0].Images, msgs[1].Images)
	}
	if got, _, err := r.Image(0, 0); err != nil || !bytes.Equal(got, aBytes) {
		t.Fatalf("Image: %v", err)
	}
	if m, e, p := r.Mode(); m != "gpt-5-codex" || e != "high" || p != "" {
		t.Fatalf("mode: %q %q %q", m, e, p)
	}
}

// A sub-agent's result carries its own step count and run time.
func TestClaudeSubagentSteps(t *testing.T) {
	path := writeLines(t,
		`{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Task","input":{"description":"Find callers","prompt":"find"}}]}}`,
		`{"type":"user","message":{"role":"user","content":[{"tool_use_id":"t1","type":"tool_result","content":[{"type":"text","text":"Found 3."}]}]},"toolUseResult":{"status":"completed","agentType":"Explore","totalDurationMs":20765,"totalTokens":49773,"totalToolUseCount":4}}`,
	)
	msgs, _, _ := readAll(t, kindClaude, path).Since(0, 0)
	if tl := msgs[0].Tool; tl.Steps != 4 || tl.DurationMs != 20765 || tl.Output != "Found 3." {
		t.Fatalf("sub-agent: %v", tl)
	}
}

// A compaction (Claude Code: compact_boundary, then the summary as a user
// record) is one divider carrying its sizes and summary, never a user
// message. The fixture lines are from a real transcript, trimmed.
func TestClaudeCompaction(t *testing.T) {
	fixture, err := os.ReadFile("testdata/claude-compact.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	path := writeLines(t,
		`{"type":"user","message":{"role":"user","content":"Fix it"},"timestamp":"2026-12-08T06:00:00Z"}`,
		strings.TrimSpace(string(fixture)),
		`{"type":"user","message":{"role":"user","content":"Go on"},"timestamp":"2026-12-08T06:10:00Z"}`,
	)
	msgs, _, _ := readAll(t, kindClaude, path).Since(0, 0)
	equal(t, lines(msgs), []string{"user: Fix it", "system: Conversation compacted", "user: Go on"})
	c := msgs[1].Compaction
	if c == nil || c.Trigger != "auto" || c.PreTokens != 248334 || c.PostTokens != 19283 {
		t.Fatalf("compaction: %v", c)
	}
	want := "1. Primary Request and Intent:\n   - Fix the flaky test in remote.go.\n\n2. Pending Tasks:\n   - Open the PR."
	if c.Summary != want {
		t.Fatalf("summary:\n%q\nwant:\n%q", c.Summary, want)
	}
}

// Codex records a compaction as a "compacted" item with its summary.
func TestCodexCompaction(t *testing.T) {
	path := writeLines(t,
		`{"timestamp":"2026-12-14T08:00:01Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"Fix it"}]}}`,
		`{"timestamp":"2026-12-14T08:00:02Z","type":"compacted","payload":{"message":"The user asked to fix the test.","replacement_history":[]}}`,
		`{"timestamp":"2026-12-14T08:00:02Z","type":"event_msg","payload":{"type":"context_compacted"}}`,
	)
	msgs, _, _ := readAll(t, kindCodex, path).Since(0, 0)
	equal(t, lines(msgs), []string{"user: Fix it", "system: Conversation compacted"})
	if c := msgs[1].Compaction; c == nil || c.Summary != "The user asked to fix the test." {
		t.Fatalf("compaction: %v", msgs[1].Compaction)
	}
}

// Slash commands as Claude Code 2.1.353 writes them (lines from a real
// session): system local_command records for /context and /model, user
// records for /autocompact. Each is one COMMAND message with its output,
// colour codes removed; /context's markdown (an isMeta user record) is
// its markdown, not a bubble, and gives the context figures.
func TestClaudeLocalCommands(t *testing.T) {
	r := readAll(t, kindClaude, filepath.Join("testdata", "claude-commands.jsonl"))
	msgs, _, _ := r.Since(0, 0)
	if len(msgs) != 3 {
		t.Fatalf("messages: %v", lines(msgs))
	}
	ctx := msgs[0].Command
	if msgs[0].Role != avenv1.ChatRole_CHAT_ROLE_COMMAND || ctx.GetName() != "/context" || msgs[0].Text != "/context" {
		t.Fatalf("context: %v %v", msgs[0].Role, ctx)
	}
	if strings.Contains(ctx.GetOutput(), "\x1b") || !strings.Contains(ctx.GetOutput(), "42.9k/400k tokens (11%)") {
		t.Fatalf("context output: %q", ctx.GetOutput())
	}
	if !strings.HasPrefix(ctx.GetMarkdown(), "## Context Usage") || !strings.Contains(ctx.GetMarkdown(), "| Category | Tokens | Percentage |") {
		t.Fatalf("context markdown: %q", ctx.GetMarkdown())
	}
	equal(t, lines(msgs[1:]), []string{
		"command: /model = Kept model as `Opus 5.5`",
		"command: /autocompact = Auto-compact window for Opus 5.5 unchanged: auto (400k tokens)",
	})
	used, window, buffer := r.Context()
	if used != 42900 || window != 400000 || buffer != 33000 {
		t.Fatalf("context figures: %d / %d, buffer %d", used, window, buffer)
	}
}

// The context in use is the last main-thread reply's tokens (input,
// cache read, cache write, output); a sub-agent's reply does not count.
func TestClaudeContextUsage(t *testing.T) {
	path := writeLines(t,
		`{"type":"assistant","isSidechain":false,"message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"Hi"}],"usage":{"input_tokens":6,"cache_creation_input_tokens":1200,"cache_read_input_tokens":40000,"output_tokens":300}},"timestamp":"2026-12-21T10:00:00Z"}`,
		`{"type":"assistant","isSidechain":true,"message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"sub"}],"usage":{"input_tokens":5,"cache_read_input_tokens":900000,"output_tokens":1}},"timestamp":"2026-12-21T10:00:01Z"}`,
	)
	r := readAll(t, kindClaude, path)
	if used, window, _ := r.Context(); used != 41506 || window != 0 {
		t.Fatalf("context: %d / %d", used, window)
	}
	s := New(nil, nil, nil, Options{ContextWindow: func(session string) uint64 { return 1_000_000 }})
	if used, window, buffer := s.context(r, path, "claude-opus-5-5"); used != 41506 || window != claudeAutoCompact || buffer != defaultBuffer {
		t.Fatalf("service context: %d / %d, buffer %d", used, window, buffer)
	}
	s = New(nil, nil, nil, Options{})
	if _, window, _ := s.context(r, path, "claude-sonnet-5-5"); window != defaultWindow {
		t.Fatalf("default window %d", window)
	}
}

// The "/" menu: Claude Code's built-ins, then custom commands (project
// before user, subfolders as "dir:name") and skills, described by their
// frontmatter.
func TestCommands(t *testing.T) {
	home, cwd := t.TempDir(), t.TempDir()
	write := func(p, s string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(filepath.Join(cwd, ".claude", "commands", "deploy.md"), "---\ndescription: Deploy to staging\nargument-hint: <env>\n---\nDeploy $ARGUMENTS")
	write(filepath.Join(home, ".claude", "commands", "deploy.md"), "---\ndescription: user copy\n---\n")
	write(filepath.Join(home, ".claude", "commands", "git", "tidy.md"), "# Tidy the branch\nSquash fixups.")
	write(filepath.Join(home, ".claude", "skills", "langfuse", "SKILL.md"), "---\nname: langfuse\ndescription: >-\n  Interact with Langfuse\n  and its docs.\n---\nbody")
	write(filepath.Join(home, ".claude", "plugins", "cache", "fd", "skills", "frontend-design", "SKILL.md"), "---\nname: frontend-design\ndescription: Design guidance\n---\n")
	write(filepath.Join(home, ".claude", "plugins", "installed_plugins.json"), `{"version":2,"plugins":{"frontend-design@official":[{"installPath":"`+filepath.ToSlash(filepath.Join(home, ".claude", "plugins", "cache", "fd"))+`"}]}}`)
	got := map[string]*avenv1.ChatCommandInfo{}
	for _, c := range Commands(kindClaude, home, cwd) {
		got[c.Name] = c
	}
	check := func(name, desc, source string, kind avenv1.ChatCommandKind) {
		t.Helper()
		c := got[name]
		if c == nil || c.Description != desc || c.Source != source || c.Kind != kind {
			t.Fatalf("%s: %v", name, c)
		}
	}
	check("context", "Show what fills the context", "built-in", kOutput)
	check("usage", "Show session cost, plan usage, and activity stats", "built-in", kPanel)
	check("resume", "Resume a previous session", "built-in", kPanel)
	check("deploy", "Deploy to staging", "project", kPrompt)
	check("git:tidy", "Tidy the branch", "user", kPrompt)
	check("langfuse", "Interact with Langfuse and its docs.", "skill", kPrompt)
	check("frontend-design:frontend-design", "Design guidance", "plugin", kPrompt)
	if got["deploy"].Args != "<env>" {
		t.Fatalf("args %q", got["deploy"].Args)
	}
	codex := Commands(kindCodex, home, cwd)
	if codex[0].Name != "model" || slicesIndex(codex, "deploy") >= 0 {
		t.Fatalf("codex: %v", codex[0])
	}
}

func slicesIndex(cs []*avenv1.ChatCommandInfo, name string) int {
	for i, c := range cs {
		if c.Name == name {
			return i
		}
	}
	return -1
}

// Codex's token_count events give its context in use and window.
func TestCodexContext(t *testing.T) {
	path := writeLines(t,
		`{"timestamp":"2026-12-21T10:00:00Z","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"input_tokens":90000,"total_tokens":95000},"last_token_usage":{"input_tokens":30000,"cached_input_tokens":20000,"output_tokens":500,"total_tokens":30500},"model_context_window":272000},"rate_limits":null}}`,
	)
	if used, window, _ := readAll(t, kindCodex, path).Context(); used != 30500 || window != 272000 {
		t.Fatalf("codex context: %d / %d", used, window)
	}
}

// A message sent while Claude Code works is written as a queued_command
// attachment, not a user record (2.1.348, records cut). It shows where the
// turn took it in, with its images; notices and other agents' messages of
// that type do not. Queued until the turn ends, it is a user record only.
func TestClaudeQueuedMessage(t *testing.T) {
	b64, raw := pngBase64(t, 4, 3)
	r := readAll(t, kindClaude, writeLines(t,
		`{"parentUuid":null,"type":"user","uuid":"u1","message":{"role":"user","content":"look"},"timestamp":"2026-12-22T03:20:00Z"}`,
		`{"type":"queue-operation","operation":"enqueue","timestamp":"2026-12-22T03:20:05.273Z","content":"and the files"}`,
		`{"parentUuid":"u1","type":"assistant","uuid":"a1","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]},"timestamp":"2026-12-22T03:20:09Z"}`,
		`{"parentUuid":"a1","type":"user","uuid":"r1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"x"}]},"timestamp":"2026-12-22T03:20:10Z"}`,
		`{"type":"queue-operation","operation":"remove","timestamp":"2026-12-22T03:20:10.387Z","content":"and the files","reason":"absorbed_mid_turn"}`,
		`{"parentUuid":"r1","type":"attachment","uuid":"q1","attachment":{"type":"queued_command","prompt":"<pasted_content id=\"04b6\">\nand the files\n</pasted_content id=\"04b6\">","source_uuid":"s1","commandMode":"prompt","origin":{"kind":"human"},"humanTurn":true},"timestamp":"2026-12-22T03:20:05.167Z"}`,
		`{"parentUuid":"q1","type":"attachment","uuid":"q2","attachment":{"type":"queued_command","prompt":[{"type":"text","text":"[Image #1] this one"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"`+b64+`"}}],"commandMode":"prompt","origin":{"kind":"human"}}}`,
		`{"parentUuid":"q2","type":"attachment","uuid":"q3","attachment":{"type":"queued_command","prompt":"<task-notification>done</task-notification>","commandMode":"task-notification","origin":{"kind":"task-notification"}}}`,
		`{"parentUuid":"q3","type":"attachment","uuid":"q4","attachment":{"type":"queued_command","prompt":"<agent-message>hi</agent-message>","commandMode":"prompt","isMeta":true,"origin":{"kind":"peer"}}}`,
		`{"parentUuid":"q4","type":"assistant","uuid":"a2","message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"Both read."}]}}`,
		`{"parentUuid":"a2","type":"user","uuid":"u2","promptSource":"queued","origin":{"kind":"human"},"message":{"role":"user","content":"after the turn"}}`,
	))
	msgs, _, _ := r.Since(0, 0)
	equal(t, lines(msgs), []string{
		"user: look", "tool: Ran ls [done]", "user: and the files", "user: [Image #1] this one",
		"assistant: Both read.", "user: after the turn",
	})
	// Its time is when it was sent.
	if want := time.Date(2026, 12, 22, 3, 20, 5, 167e6, time.UTC).UnixMilli(); msgs[2].AtUnixMs != want {
		t.Fatalf("time: %d, want %d", msgs[2].AtUnixMs, want)
	}
	if len(msgs[3].Images) != 1 {
		t.Fatalf("images: %v", msgs[3].Images)
	}
	if got, mt, err := r.Image(3, 0); err != nil || mt != "image/png" || !bytes.Equal(got, raw) {
		t.Fatalf("image: %d bytes, %q, %v", len(got), mt, err)
	}
}

// /model's answer is the model from then on, and the caveat Claude Code
// writes before the next command (a meta record following the answer) is
// not the answer's markdown.
func TestModelAnswers(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.jsonl")
	var b strings.Builder
	last := "u0"
	add := func(uuid, extra, content string) {
		fmt.Fprintf(&b, `{"type":"user","uuid":%q,"parentUuid":%q,"version":"2.1.348"%s,"message":{"role":"user","content":%q}}`+"\n", uuid, last, extra, content)
		last = uuid
	}
	for i, m := range [][2]string{{"opus", "Set model to `Opus 5.5` and saved as your default for new sessions"}, {"claude-opus-5-6", "Set model to `Opus 5.6` and saved as your default for new sessions"}, {"fable", "Kept model as Opus 5.6"}} {
		add(fmt.Sprintf("a%d", i), `,"isMeta":true`, "<local-command-caveat>The command below was run directly in Claude Code</local-command-caveat>")
		add(fmt.Sprintf("b%d", i), "", "<command-name>/model</command-name><command-args>"+m[0]+"</command-args>")
		add(fmt.Sprintf("c%d", i), "", "<local-command-stdout>"+m[1]+"</local-command-stdout>")
	}
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	r := NewReader(kindClaude, path)
	if _, err := r.Update(); err != nil {
		t.Fatal(err)
	}
	if m, _, _ := r.Mode(); m != "Opus 5.6" {
		t.Errorf("model %q", m)
	}
	if n, arg, answer := r.ModelAnswer(); n != 3 || arg != "fable" || modelSet(answer) != "" {
		t.Errorf("last answer %d %q %q", n, arg, answer)
	}
	if v := r.Version(); v != "2.1.348" {
		t.Errorf("version %q", v)
	}
	msgs, _, _ := r.Since(0, 0)
	for _, m := range msgs {
		if md := m.GetCommand().GetMarkdown(); md != "" {
			t.Errorf("%s: markdown %q", m.GetText(), md)
		}
	}
}

func TestModelSet(t *testing.T) {
	for answer, want := range map[string]string{
		"Set model to `Opus 5.6` and saved as your default for new sessions": "Opus 5.6",
		"Set model to Sonnet 5.5 and saved as your default":                  "Sonnet 5.5",
		"Set model to Opus 5.6 (1M context) for this session":                "Opus 5.6",
		"Set model to Haiku 5.5":                                             "Haiku 5.5",
		"Kept model as Haiku 5.5":                                            "",
		"Model 'claude-opus-9-9' not found":                                  "",
	} {
		if got := modelSet(answer); got != want {
			t.Errorf("%q: %q, want %q", answer, got, want)
		}
	}
}

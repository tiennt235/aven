package agents

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestPermissionDetail(t *testing.T) {
	cases := []struct{ tool, input, want string }{
		{"Bash", `{"command":"pnpm test --filter auth","description":"Run the auth tests"}`, "Allow Bash: pnpm test --filter auth"},
		{"Bash", `{"command":"git status\ngit diff"}`, "Allow Bash: git status"},
		{"Edit", `{"file_path":"/work/app/src/auth.ts","old_string":"a","new_string":"b"}`, "Allow Edit: src/auth.ts"},
		{"Write", `{"file_path":"/etc/hosts","content":"x"}`, "Allow Write: /etc/hosts"},
		{"WebFetch", `{"url":"https://example.com/docs","prompt":"summarize"}`, "Allow WebFetch: https://example.com/docs"},
		{"WebSearch", `{"query":"xterm webgl dpr"}`, "Allow WebSearch: xterm webgl dpr"},
		{"mcp__github__create_issue", `{"title":"x"}`, "Allow github create_issue"},
		{"AskUserQuestion", `{"questions":[{"question":"Which database should the cache use?","options":[]}]}`, "Which database should the cache use?"},
		{"ExitPlanMode", `{"plan":"..."}`, "Approve the plan"},
		{"Bash", ``, "Allow Bash"},
		{"", `{}`, "Claude needs your permission"},
	}
	for _, c := range cases {
		if got := permissionDetail(c.tool, json.RawMessage(c.input), "/work/app"); got != c.want {
			t.Errorf("%s %s: %q, want %q", c.tool, c.input, got, c.want)
		}
	}
	long := permissionDetail("Bash", json.RawMessage(`{"command":"`+strings.Repeat("echo hi && ", 40)+`"}`), "")
	if n := utf8.RuneCountInString(long); n > len("Allow Bash: ")+maxToolArg || !strings.HasSuffix(long, "…") {
		t.Errorf("long command not cut: %d runes %q", n, long)
	}
}

func TestSummarize(t *testing.T) {
	cases := []struct{ in, want string }{
		{"Fixed the redirect loop in the login flow. The cookie was set on the wrong path.", "Fixed the redirect loop in the login flow."},
		{"Done. All 42 tests pass and the branch is pushed.", "Done. All 42 tests pass and the branch is pushed."},
		{"## Summary\n\n- **Renamed** `foo` to `bar` in 3 files\n- Updated docs", "Summary: Renamed foo to bar in 3 files"},
		{"Bumped to v1.2.3 e.g. for the fix. Next.", "Bumped to v1.2.3 e.g. for the fix."},
		{"", ""},
	}
	for _, c := range cases {
		if got := summarize(c.in); got != c.want {
			t.Errorf("summarize(%q) = %q, want %q", c.in, got, c.want)
		}
	}
	long := summarize(strings.Repeat("word ", 100))
	if n := utf8.RuneCountInString(long); n > maxSummary || !strings.HasSuffix(long, "…") || strings.Contains(long, " …") {
		t.Errorf("long reply: %d runes %q", n, long)
	}
}

func TestPromptTitle(t *testing.T) {
	if got := promptTitle("\n  Fix the   login redirect loop\nmore"); got != "Fix the login redirect loop" {
		t.Errorf("got %q", got)
	}
	if got := promptTitle(strings.Repeat("abcdefghij ", 10)); utf8.RuneCountInString(got) > maxTitle || !strings.HasSuffix(got, "…") {
		t.Errorf("long prompt: %q", got)
	}
}

func TestParseTranscript(t *testing.T) {
	lines := []string{
		`t","message":{"role":"assistant"}}`, // a cut first line
		`{"type":"user","message":{"role":"user","content":"fix the login"}}`,
		`{"type":"ai-title","aiTitle":"Old title","sessionId":"s"}`,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Looking at it."}]}}`,
		`{"type":"ai-title","aiTitle":"Fix the login redirect loop","sessionId":"s"}`,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"Fixed it. Tests pass."}]}}`,
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"Bash","input":{}}]}}`,
	}
	got := parseTranscript([]byte(strings.Join(lines, "\n")))
	if got.Title != "Fix the login redirect loop" || got.LastReply != "Fixed it. Tests pass." {
		t.Fatalf("got %+v", got)
	}
	// /rename wins over the generated title.
	got = parseTranscript([]byte(strings.Join(append(lines, `{"type":"custom-title","customTitle":"auth fix"}`, `{"type":"ai-title","aiTitle":"Later"}`), "\n")))
	if got.Title != "auth fix" {
		t.Fatalf("custom title: %+v", got)
	}
}

func TestReadTranscriptTail(t *testing.T) {
	path := filepath.Join(t.TempDir(), "t.jsonl")
	pad := `{"type":"user","message":{"role":"user","content":"` + strings.Repeat("x", 1000) + `"}}` + "\n"
	body := strings.Repeat(pad, transcriptTail/len(pad)+10) +
		`{"type":"assistant","message":{"role":"assistant","content":"The last reply."}}` + "\n"
	if err := os.WriteFile(path, []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := readTranscript(path); got.LastReply != "The last reply." {
		t.Fatalf("got %+v", got)
	}
	if got := readTranscript(filepath.Join(t.TempDir(), "missing")); got != (transcriptFacts{}) {
		t.Fatalf("missing file: %+v", got)
	}
}

// What notifications say comes from these fields: title, status detail,
// last message, ended_on_purpose.
func TestNoticeFields(t *testing.T) {
	fakeCLIs(t, "claude", "codex")
	f := newFixture(t)
	ctx := context.Background()
	hook := func(id, ev, payload string) *avenv1.Agent {
		t.Helper()
		if err := f.svc.ReportHook(ctx, id, ev, []byte(payload)); err != nil {
			t.Fatal(err)
		}
		got, _ := f.svc.Get(ctx, id)
		return got
	}
	I, N := avenv1.AgentStatus_AGENT_STATUS_IDLE, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT

	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	if a.Title != "" {
		t.Fatalf("title before a prompt: %q", a.Title)
	}
	got := hook(a.Id, "UserPromptSubmit", `{"prompt":"Fix the login redirect loop\nIt loops on /auth"}`)
	if got.Title != "Fix the login redirect loop" {
		t.Fatalf("title from prompt: %q", got.Title)
	}
	got = hook(a.Id, "UserPromptSubmit", `{"prompt":"and add a test"}`)
	if got.Title != "Fix the login redirect loop" {
		t.Fatalf("a later prompt changed the title: %q", got.Title)
	}

	// Stop: the reply's first sentence; the whole reply in last_message.
	got = hook(a.Id, "Stop", `{"last_assistant_message":"Fixed the loop: the cookie path was wrong. Added a regression test."}`)
	if got.Status != I || got.StatusDetail != "Fixed the loop: the cookie path was wrong." || got.LastMessage != "Fixed the loop: the cookie path was wrong. Added a regression test." {
		t.Fatalf("Stop: %v %q %q", got.Status, got.StatusDetail, got.LastMessage)
	}
	// The idle reminder does not make a finished turn "needs input".
	got = hook(a.Id, "Notification", `{"message":"Claude is waiting for your input","notification_type":"idle_prompt"}`)
	if got.Status != I || got.StatusDetail != "Fixed the loop: the cookie path was wrong." {
		t.Fatalf("idle_prompt: %v %q", got.Status, got.StatusDetail)
	}
	got = hook(a.Id, "Notification", `{"message":"Claude is waiting for your input"}`) // older CLIs
	if got.Status != I {
		t.Fatalf("idle_prompt without type: %v", got.Status)
	}

	// A permission request says what it asks; the Notification that follows keeps that.
	hook(a.Id, "PreToolUse", `{"tool_name":"Bash"}`)
	got = hook(a.Id, "PermissionRequest", `{"tool_name":"Bash","tool_input":{"command":"pnpm test --filter auth"}}`)
	if got.Status != N || got.StatusDetail != "Allow Bash: pnpm test --filter auth" {
		t.Fatalf("PermissionRequest: %v %q", got.Status, got.StatusDetail)
	}
	got = hook(a.Id, "Notification", `{"message":"Claude needs your permission to use Bash","notification_type":"permission_prompt"}`)
	if got.StatusDetail != "Allow Bash: pnpm test --filter auth" {
		t.Fatalf("Notification after PermissionRequest: %q", got.StatusDetail)
	}
	got = hook(a.Id, "Notification", `{"message":"Claude is waiting for your input","notification_type":"idle_prompt"}`)
	if got.Status != N || got.StatusDetail != "Allow Bash: pnpm test --filter auth" {
		t.Fatalf("idle_prompt while asking: %v %q", got.Status, got.StatusDetail)
	}

	// No last_assistant_message (older CLIs): the transcript's end; its
	// ai-title replaces the prompt title.
	tr := filepath.Join(t.TempDir(), "s.jsonl")
	os.WriteFile(tr, []byte(`{"type":"ai-title","aiTitle":"Login redirect loop"}`+"\n"+
		`{"type":"assistant","message":{"role":"assistant","content":[{"type":"text","text":"All green now. Pushed."}]}}`+"\n"), 0o600)
	hook(a.Id, "PreToolUse", `{}`)
	trJSON, _ := json.Marshal(tr) // a Windows path has backslashes
	got = hook(a.Id, "Stop", `{"transcript_path":`+string(trJSON)+`}`)
	if got.StatusDetail != "All green now. Pushed." || got.Title != "Login redirect loop" {
		t.Fatalf("Stop from transcript: %q title %q", got.StatusDetail, got.Title)
	}
	// A clean exit after the turn keeps its summary; not on purpose.
	f.terms.exit(a.SessionId, 0)
	got = f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	if got.StatusDetail != "All green now. Pushed." || got.EndedOnPurpose {
		t.Fatalf("exit: %q on purpose %v", got.StatusDetail, got.EndedOnPurpose)
	}

	// A named agent keeps its name as title; stop_agent ends it on purpose.
	b := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode, Name: "Notifications that say something", Prompt: "You are a worker"})
	if b.Title != "Notifications that say something" || b.Name != b.Title {
		t.Fatalf("named: %q %q", b.Title, b.Name)
	}
	if got = hook(b.Id, "Stop", `{"transcript_path":`+string(trJSON)+`,"last_assistant_message":"Done."}`); got.Title != b.Name {
		t.Fatalf("named agent took the CLI title: %q", got.Title)
	}
	if err := f.svc.Stop(ctx, b.Id); err != nil {
		t.Fatal(err)
	}
	if got = f.waitStatus(t, b.Id, avenv1.AgentStatus_AGENT_STATUS_DONE); !got.EndedOnPurpose {
		t.Fatal("stop_agent: not ended_on_purpose")
	}
	// Restarting clears it.
	if got, err := f.svc.Restart(ctx, &avenv1.RestartAgentRequest{AgentId: b.Id}); err != nil || got.EndedOnPurpose || got.Title != b.Name {
		t.Fatalf("restart: %v %+v", err, got)
	}

	// An unnamed agent started with a prompt is titled by it.
	c := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode, Prompt: "Review the PR"})
	if c.Title != "Review the PR" {
		t.Fatalf("prompt at start: %q", c.Title)
	}

	// Codex: the notify payload's reply and first input.
	d := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindCodex})
	got = hook(d.Id, codexNotifyEvent, `{"type":"agent-turn-complete","turn-id":"1","input-messages":["Rename the flag"],"last-assistant-message":"Renamed --foo to --bar everywhere. Tests pass."}`)
	if got.Status != I || got.StatusDetail != "Renamed --foo to --bar everywhere." || got.Title != "Rename the flag" {
		t.Fatalf("codex: %v %q %q", got.Status, got.StatusDetail, got.Title)
	}
}

// A terminal closed on purpose (kill_session: the app's Stop, `aven
// terminal close`; Session.ended_by CLOSED) ends its agent on purpose,
// whatever the exit code the signal gave; an exit of its own does not.
func TestClosedSessionEndsOnPurpose(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	if err := f.terms.CloseWhenExited(a.SessionId); err != nil {
		t.Fatal(err)
	}
	f.terms.Kill(a.SessionId) // exits 129
	got := f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	if !got.EndedOnPurpose || got.StatusDetail != "closed" {
		t.Fatalf("closed: on purpose %v, %q", got.EndedOnPurpose, got.StatusDetail)
	}

	b := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	f.terms.exit(b.SessionId, 3)
	if got = f.waitStatus(t, b.Id, avenv1.AgentStatus_AGENT_STATUS_ERROR); got.EndedOnPurpose {
		t.Fatal("an exit of its own counted as on purpose")
	}
}

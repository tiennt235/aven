package knowledge

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestVaultIndex(t *testing.T) {
	root := tempDir(t)
	write(t, filepath.Join(root, "Inbox/Retry.md"), "---\ntitle: \"Retry budgets\"\ntags: [reliability, \"sre\"]\n---\n# Heading ignored\nSee #backoff and `#notatag`.\n")
	write(t, filepath.Join(root, "Topics/List tags.md"), "---\ntags:\n  - go\n  - testing\n---\n\n# From heading\n\n```sh\n# not a heading #nottag\n```\nInline #go/concurrency here.\n")
	write(t, filepath.Join(root, "Comma.md"), "---\ntitle: Comma\ntags: a, b\n---\nbody\n")
	write(t, filepath.Join(root, "plain name.md"), "just text, no #1 tags\n")
	write(t, filepath.Join(root, ".obsidian/workspace.md"), "# hidden")
	write(t, filepath.Join(root, ".trash/old.md"), "# trashed")
	write(t, filepath.Join(root, ".git/x.md"), "# git")
	write(t, filepath.Join(root, "image.png"), "png")

	notes, err := vaultIndex(root)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, n := range notes {
		got = append(got, n.Path+" | "+n.Title+" | "+strings.Join(n.Tags, ","))
	}
	want := []string{
		"Comma.md | Comma | a,b",
		"Inbox/Retry.md | Retry budgets | backoff,reliability,sre",
		"Topics/List tags.md | From heading | go,go/concurrency,testing",
		"plain name.md | plain name | ",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("index:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestSanitizePath(t *testing.T) {
	for _, tc := range []struct{ inbox, in, md, want string }{
		{"Inbox", "", "---\ntitle: Retry: budgets?\n---\n", "Inbox/Retry budgets.md"},
		{"", "", "# A heading\n", "A heading.md"},
		{"Inbox", "", "no title", "Inbox/Untitled.md"},
		{"Inbox", "../../etc/passwd", "", "etc/passwd.md"},
		{"Inbox", "/abs/Note.md", "", "abs/Note.md"},
		{"Inbox", ".obsidian/app.json", "", "obsidian/app.json.md"},
		{"Inbox", ".git/config", "", "git/config.md"},
		{"Inbox", `Topics\Win "path".md`, "", "Topics/Win path.md"},
		{"Inbox", "Topics/[[Link]] #tag|x.MD", "", "Topics/Link tagx.MD"},
		{"Inbox", "..", "", "Untitled.md"},
		{"Inbox", "Topics/Trailing dots...", "", "Topics/Trailing dots.md"},
	} {
		if got := sanitizePath(tc.inbox, tc.in, tc.md); got != tc.want {
			t.Errorf("sanitizePath(%q, %q) = %q, want %q", tc.inbox, tc.in, got, tc.want)
		}
	}
}

func TestParseDraft(t *testing.T) {
	// A note whose markdown holds fenced code blocks, as real drafts do.
	codeNote := "# Retry budgets\n\n```text\nretries <= 10% of requests\n```\n\n```go\nfunc budget() { if n > max { return } }\n```\n"
	codeJSON := `{"notes":[{"path":"Topics/Retry.md","markdown":` + jsonString(t, codeNote) + `,"append_to_existing":true}],"remarks":"r"}`
	simpleJSON := `{"notes":[{"path":"a.md","markdown":"# A"},{"path":"empty.md","markdown":" "}],"remarks":"r"}`
	for _, tc := range []struct {
		name, out, path, markdown string
		appendTo                  bool
	}{
		{"plain JSON", simpleJSON, "a.md", "# A", false},
		{"fenced JSON", "```json\n" + simpleJSON + "\n```", "a.md", "# A", false},
		{"fence without info string", "```\n" + simpleJSON + "\n```\n", "a.md", "# A", false},
		{"prose then fence", "Here you go:\n```json\n" + simpleJSON + "\n```\n", "a.md", "# A", false},
		{"prose around JSON", "Sure! " + simpleJSON + " Done.", "a.md", "# A", false},
		{"markdown with code blocks", codeJSON, "Topics/Retry.md", codeNote, true},
		{"fenced, markdown with code blocks", "```json\n" + codeJSON + "\n```", "Topics/Retry.md", codeNote, true},
		{"prose, fenced, markdown with code blocks", "I found one note.\n\n```json\n" + codeJSON + "\n```\nLet me know.", "Topics/Retry.md", codeNote, true},
		{"prose with braces before JSON", "Notes use {braces} and ```fences```:\n" + codeJSON, "Topics/Retry.md", codeNote, true},
	} {
		d, err := parseDraft(tc.out)
		if err != nil {
			t.Errorf("%s: %v", tc.name, err)
			continue
		}
		if len(d.Notes) != 1 || d.Notes[0].Path != tc.path || d.Notes[0].Markdown != tc.markdown ||
			d.Notes[0].AppendToExisting != tc.appendTo || d.Remarks != "r" {
			t.Errorf("%s: %v", tc.name, d)
		}
	}
	if _, err := parseDraft("I could not do it."); err == nil || !strings.Contains(err.Error(), "I could not do it.") {
		t.Fatalf("bad answer error: %v", err)
	}
	if _, err := parseDraft(`{"other":1} and {"notes": 3}`); err == nil {
		t.Fatal("a draft with notes of the wrong type was accepted")
	}
}

func jsonString(t *testing.T, s string) string {
	t.Helper()
	b, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// claudeFixture is modelled on real Claude Code transcripts: one record
// per line, assistant turns split one content block per record with a
// shared message.id, plus record types that carry no conversation.
const claudeFixture = `{"type":"permission-mode","permissionMode":"default","sessionId":"s1"}
{"parentUuid":null,"isSidechain":false,"attachment":{"type":"hook_success"},"type":"attachment","uuid":"u0","timestamp":"2026-12-07T09:00:00.000Z","cwd":"/work/aven/m8","sessionId":"s1"}
{"type":"ai-title","aiTitle":"Generated title","sessionId":"s1"}
{"parentUuid":"u0","isSidechain":false,"type":"user","message":{"role":"user","content":"<local-command-stdout>noise</local-command-stdout>"},"uuid":"u1","timestamp":"2026-12-07T09:00:01.000Z","cwd":"/work/aven/m8"}
{"parentUuid":"u1","isSidechain":false,"type":"user","isMeta":true,"message":{"role":"user","content":"meta caveat"},"uuid":"u2","timestamp":"2026-12-07T09:00:01.500Z","cwd":"/work/aven/m8"}
{"parentUuid":"u2","isSidechain":false,"type":"user","message":{"role":"user","content":"Why do retries need a budget?\nMore detail on a second line."},"uuid":"u3","timestamp":"2026-12-07T09:00:02.000Z","cwd":"/work/aven/m8"}
{"parentUuid":"u3","isSidechain":false,"message":{"model":"claude-opus-5-5","id":"msg_A","type":"message","role":"assistant","content":[{"type":"thinking","thinking":"","signature":"x"}]},"type":"assistant","uuid":"a1","timestamp":"2026-12-07T09:00:03.000Z","cwd":"/work/aven/m8"}
{"parentUuid":"a1","isSidechain":false,"message":{"model":"claude-opus-5-5","id":"msg_A","type":"message","role":"assistant","content":[{"type":"text","text":"Unbounded retries amplify outages."}]},"type":"assistant","uuid":"a2","timestamp":"2026-12-07T09:00:04.000Z","cwd":"/work/aven/m8"}
{"parentUuid":"a2","isSidechain":false,"message":{"model":"claude-opus-5-5","id":"msg_A","type":"message","role":"assistant","content":[{"type":"text","text":"A budget caps them at 10%."}]},"type":"assistant","uuid":"a3","timestamp":"2026-12-07T09:00:04.500Z","cwd":"/work/aven/m8"}
{"parentUuid":"a3","isSidechain":false,"message":{"model":"claude-opus-5-5","id":"msg_A","type":"message","role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"Bash","input":{"command":"git status\ngit log","description":"Show status"}}]},"type":"assistant","uuid":"a4","timestamp":"2026-12-07T09:00:05.000Z","cwd":"/work/aven/m8"}
{"parentUuid":"a4","isSidechain":false,"type":"user","message":{"role":"user","content":[{"tool_use_id":"toolu_1","type":"tool_result","content":"clean","is_error":false}]},"uuid":"u4","timestamp":"2026-12-07T09:00:06.000Z","toolUseResult":{"stdout":"clean"},"cwd":"/work/aven/m8"}
{"parentUuid":"u4","isSidechain":false,"message":{"id":"msg_B","role":"assistant","content":[{"type":"tool_use","id":"toolu_2","name":"Read","input":{"file_path":"/work/aven/m8/README.md"}}]},"type":"assistant","uuid":"a5","timestamp":"2026-12-07T09:00:07.000Z","cwd":"/work/aven/m8"}
{"parentUuid":"a5","isSidechain":true,"message":{"id":"msg_S","role":"assistant","content":[{"type":"text","text":"sidechain text"}]},"type":"assistant","uuid":"s1","timestamp":"2026-12-07T09:00:07.500Z","cwd":"/work/aven/m8"}
{"type":"api-request-blob","sessionId":"s1","message":{"role":"user","content":[{"type":"text","text":"duplicate"}]}}
{"parentUuid":"a5","isSidechain":false,"message":{"id":"msg_C","role":"assistant","content":[{"type":"text","text":"Done."}]},"type":"assistant","uuid":"a6","timestamp":"2026-12-07T09:00:08.000Z","cwd":"/work/aven/m8"}
not json at all
{"type":"future-record-type","whatever":1}
`

// codexFixture follows Codex rollout files: wrapped items with payloads.
const codexFixture = `{"timestamp":"2026-12-06T08:00:00.000Z","type":"session_meta","payload":{"id":"c1","timestamp":"2026-12-06T08:00:00.000Z","cwd":"/work/other","originator":"codex_cli_rs"}}
{"timestamp":"2026-12-06T08:00:01.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"<environment_context>\n  <cwd>/work/other</cwd>\n</environment_context>"}]}}
{"timestamp":"2026-12-06T08:00:02.000Z","type":"response_item","payload":{"type":"message","role":"user","content":[{"type":"input_text","text":"List the files"}]}}
{"timestamp":"2026-12-06T08:00:02.100Z","type":"event_msg","payload":{"type":"user_message","message":"List the files"}}
{"timestamp":"2026-12-06T08:00:03.000Z","type":"response_item","payload":{"type":"function_call","name":"shell","arguments":"{\"command\":[\"bash\",\"-lc\",\"ls -la\"]}","call_id":"call_1"}}
{"timestamp":"2026-12-06T08:00:04.000Z","type":"response_item","payload":{"type":"function_call_output","call_id":"call_1","output":"a b"}}
{"timestamp":"2026-12-06T08:00:05.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Two files: a and b."}]}}
`

func writeTranscripts(t *testing.T) (claudePath, codexPath string) {
	t.Helper()
	claude := os.Getenv("CLAUDE_CONFIG_DIR")
	codex := os.Getenv("CODEX_HOME")
	os.RemoveAll(claude)
	os.RemoveAll(codex)
	claudePath = filepath.Join(claude, "projects", "-work-aven-m8", "s1.jsonl")
	write(t, claudePath, claudeFixture)
	// A sub-agent sidechain file below the session: not a transcript of its own.
	write(t, filepath.Join(claude, "projects", "-work-aven-m8", "s1", "subagents", "agent-1.jsonl"), claudeFixture)
	// Only noise: no messages, not listed.
	write(t, filepath.Join(claude, "projects", "-work-aven-m8", "empty.jsonl"), `{"type":"mode","mode":"normal"}`+"\n")
	codexPath = filepath.Join(codex, "sessions", "2026", "12", "06", "rollout-2026-12-06T08-00-00-c1.jsonl")
	write(t, codexPath, codexFixture)
	return claudePath, codexPath
}

func TestTranscripts(t *testing.T) {
	claudePath, codexPath := writeTranscripts(t)
	f := newFixture(t, "")
	list := func(cwd string, limit uint32) []*avenv1.TranscriptSummary {
		return f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListTranscripts{ListTranscripts: &avenv1.ListTranscriptsRequest{Cwd: cwd, Limit: limit}}}).GetTranscriptList().GetTranscripts()
	}
	all := list("", 0)
	if len(all) != 2 {
		t.Fatalf("transcripts: %v", all)
	}
	c := all[0] // updated 2026-12-07, newer than the codex one
	if c.Path != claudePath || c.Kind != "claude-code" || c.Cwd != "/work/aven/m8" || c.Title != "Why do retries need a budget?…" ||
		c.MessageCount != 5 || c.StartedAtUnixMs != 1796634001000 || c.UpdatedAtUnixMs != 1796634008000 {
		t.Fatalf("claude summary: %v", c)
	}
	x := all[1]
	if x.Path != codexPath || x.Kind != "codex" || x.Cwd != "/work/other" || x.Title != "List the files" || x.MessageCount != 3 {
		t.Fatalf("codex summary: %v", x)
	}
	if got := list("/work/aven", 0); len(got) != 1 || got[0].Path != claudePath {
		t.Fatalf("cwd filter: %v", got)
	}
	if got := list("/work/av", 0); len(got) != 0 {
		t.Fatalf("cwd filter matched a partial name: %v", got)
	}
	if got := list("", 1); len(got) != 1 {
		t.Fatalf("limit: %v", got)
	}

	tr := f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetTranscript{GetTranscript: &avenv1.GetTranscriptRequest{Path: claudePath}}}).GetTranscript()
	var lines []string
	for i, m := range tr.Messages {
		if int(m.Index) != i {
			t.Fatalf("index %d at %d", m.Index, i)
		}
		lines = append(lines, m.Role+": "+m.Text)
	}
	want := []string{
		"user: Why do retries need a budget?\nMore detail on a second line.",
		"assistant: Unbounded retries amplify outages.\n\nA budget caps them at 10%.",
		"tool: tool: Bash(git status…)",
		"tool: tool: Read(/work/aven/m8/README.md)",
		"assistant: Done.",
	}
	if strings.Join(lines, "\n") != strings.Join(want, "\n") {
		t.Fatalf("messages:\n%s", strings.Join(lines, "\n"))
	}
	if tr.Messages[0].AtUnixMs != 1796634002000 {
		t.Fatalf("time: %d", tr.Messages[0].AtUnixMs)
	}

	tr = f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetTranscript{GetTranscript: &avenv1.GetTranscriptRequest{Path: codexPath}}}).GetTranscript()
	lines = nil
	for _, m := range tr.Messages {
		lines = append(lines, m.Role+": "+m.Text)
	}
	if strings.Join(lines, "\n") != "user: List the files\ntool: tool: shell(ls -la)\nassistant: Two files: a and b." {
		t.Fatalf("codex messages:\n%s", strings.Join(lines, "\n"))
	}

	// Only transcript files can be read.
	other := filepath.Join(tempDir(t), "secret.jsonl")
	write(t, other, "{}")
	for _, p := range []string{other, filepath.Join(filepath.Dir(claudePath), "..", "..", "settings.jsonl"), ""} {
		r := f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetTranscript{GetTranscript: &avenv1.GetTranscriptRequest{Path: p}}})
		if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Fatalf("%q: %v", p, r)
		}
	}
	// The summary cache notices changes.
	write(t, codexPath, codexFixture+`{"timestamp":"2026-12-08T08:00:00.000Z","type":"response_item","payload":{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Later."}]}}`+"\n")
	if got := list("", 0); got[0].Path != codexPath || got[0].MessageCount != 4 {
		t.Fatalf("after change: %v", got)
	}
}

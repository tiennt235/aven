package knowledge

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// fakeClaude installs a claude script that records its arguments, stdin
// and environment, and prints a canned `claude -p --output-format json`
// answer whose result is a fenced JSON draft.
func fakeClaude(t *testing.T, result string) (logDir string) {
	t.Helper()
	bin := t.TempDir()
	logDir = t.TempDir()
	enc := strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`).Replace(result)
	writeScript(t, bin, "claude", `#!/bin/sh
echo "$*" > "`+logDir+`/args"
pwd > "`+logDir+`/pwd"
env > "`+logDir+`/env"
cat > "`+logDir+`/prompt"
cat <<'EOF'
{"type":"result","subtype":"success","is_error":false,"duration_ms":1200,"result":"`+enc+`","session_id":"x"}
EOF
`)
	onPath(t, bin)
	return logDir
}

func TestDistill(t *testing.T) {
	claudePath, _ := writeTranscripts(t)
	f := newFixture(t, "")
	dir := filepath.Join(tempDir(t), "vault")
	write(t, filepath.Join(dir, "Inbox/.keep"), "")
	write(t, filepath.Join(dir, "Topics/Retry budgets.md"), "---\ntitle: Retry budgets\ntags: [reliability]\n---\nOld.\n")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: dir}})

	result := "Here is the draft:\n```json\n" + `{"notes": [
  {"path": "", "markdown": "---\ntitle: Budgeted retries\ntags: [reliability]\nsource: claude-code\nproject: aven\ncreated: 2026-12-07\n---\nCap retries. See [[Retry budgets]].", "append_to_existing": false},
  {"path": "../../../etc/evil.md", "markdown": "# Evil", "append_to_existing": false},
  {"path": "Topics/Retry budgets.md", "markdown": "Ten percent cap.", "append_to_existing": true},
  {"path": "Topics/Missing.md", "markdown": "# Missing", "append_to_existing": true}
], "remarks": "Merged one idea into Retry budgets."}` + "\n```"
	logDir := fakeClaude(t, result)
	// The daemon was started from inside a Claude Code session.
	t.Setenv("CLAUDECODE", "1")
	t.Setenv("CLAUDE_CODE_ENTRYPOINT", "cli")

	d := f.distill(&avenv1.DistillRequest{
		VaultId: v.Id, ProjectId: "prj_1", Instructions: "Focus on the retry decision.",
		Sources: []*avenv1.DistillSource{
			{Kind: &avenv1.DistillSource_Transcript{Transcript: &avenv1.TranscriptSelection{Path: claudePath, MessageIndexes: []uint32{0, 1}}}},
			{Kind: &avenv1.DistillSource_Text{Text: &avenv1.TextSource{Label: "terminal selection", Text: "$ go test ./...\nok"}}},
		},
	}).GetDistillDraft()

	var got []string
	for _, n := range d.Notes {
		got = append(got, n.Path+" append="+map[bool]string{true: "yes", false: "no"}[n.AppendToExisting])
	}
	want := "Inbox/Budgeted retries.md append=no\netc/evil.md append=no\nTopics/Retry budgets.md append=yes\nTopics/Missing.md append=no"
	if strings.Join(got, "\n") != want || d.Remarks != "Merged one idea into Retry budgets." {
		t.Fatalf("draft:\n%s\nremarks %q", strings.Join(got, "\n"), d.Remarks)
	}

	prompt := read(t, filepath.Join(logDir, "prompt"))
	for _, s := range []string{
		"atomic Obsidian notes",
		"One idea per note",
		"title, tags (a YAML list), source, project, kind, reason, created",
		"kind is one of: decision, pattern, debugging, convention, detail",
		"reason is one line on why",
		"source: claude-code | terminal; project: aven; created: " + time.Now().Format("2006-01-02"),
		"only to titles listed in the vault index",
		"prefer appending",
		`{"notes": [{"path"`,
		"Topics/Retry budgets.md | Retry budgets | reliability",
		"[user] Why do retries need a budget?",
		"[assistant] Unbounded retries amplify outages.",
		"### Source 2: terminal selection\n\n$ go test ./...\nok",
		"## Instructions from the user\n\nFocus on the retry decision.",
		"New notes go to Inbox/<Title>.md",
	} {
		if !strings.Contains(prompt, s) {
			t.Errorf("prompt lacks %q", s)
		}
	}
	if strings.Contains(prompt, "Done.") || strings.Contains(prompt, "git status") {
		t.Error("prompt has unselected messages")
	}
	if args := strings.TrimSpace(read(t, filepath.Join(logDir, "args"))); args != "-p --output-format json --no-session-persistence" {
		t.Errorf("args: %s", args)
	}
	if pwd := strings.TrimSpace(read(t, filepath.Join(logDir, "pwd"))); !strings.Contains(pwd, "aven-distill-") {
		t.Errorf("ran in %s", pwd)
	}
	if _, err := os.Stat(strings.TrimSpace(read(t, filepath.Join(logDir, "pwd")))); !os.IsNotExist(err) {
		t.Error("temp dir not removed")
	}
	env := read(t, filepath.Join(logDir, "env"))
	if strings.Contains(env, "CLAUDECODE=") || strings.Contains(env, "CLAUDE_CODE_ENTRYPOINT=") || !strings.Contains(env, "CLAUDE_CONFIG_DIR=") {
		t.Errorf("env not cleaned (or user config dropped):\n%s", env)
	}

	// The reviewed draft saves into the vault.
	res := f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: d.Notes})
	if res.CommitSha == "" {
		t.Fatalf("save: %v", res)
	}
	if _, err := os.Stat(filepath.Join(dir, "etc/evil.md")); err != nil {
		t.Fatal("sanitised note not inside the vault")
	}
	if got := read(t, filepath.Join(dir, "Topics/Retry budgets.md")); !strings.HasSuffix(got, "Old.\n\n---\n\nTen percent cap.\n") {
		t.Fatalf("append: %q", got)
	}
}

func TestDistillErrors(t *testing.T) {
	claudePath, _ := writeTranscripts(t)
	f := newFixture(t, "")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: tempDir(t)}})
	distill := func(req *avenv1.DistillRequest) *avenv1.ServerFrame {
		req.VaultId = v.Id
		return f.distill(req)
	}
	text := []*avenv1.DistillSource{{Kind: &avenv1.DistillSource_Text{Text: &avenv1.TextSource{Text: "x"}}}}

	if r := distill(&avenv1.DistillRequest{}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("no sources: %v", r)
	}
	if r := distill(&avenv1.DistillRequest{Sources: text, Kind: "gemini"}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("kind: %v", r)
	}
	bad := []*avenv1.DistillSource{{Kind: &avenv1.DistillSource_Transcript{Transcript: &avenv1.TranscriptSelection{Path: claudePath, MessageIndexes: []uint32{99}}}}}
	if r := distill(&avenv1.DistillRequest{Sources: bad}); !strings.Contains(r.GetError().GetMessage(), "message 99") {
		t.Fatalf("bad index: %v", r)
	}

	// The CLI's own error comes back.
	bin := t.TempDir()
	writeScript(t, bin, "claude", `#!/bin/sh
cat >/dev/null
echo '{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}'
exit 1
`)
	onPath(t, bin)
	if r := distill(&avenv1.DistillRequest{Sources: text}); !strings.Contains(r.GetError().GetMessage(), "Not logged in") {
		t.Fatalf("cli error: %v", r)
	}

	// Timeout.
	writeScript(t, bin, "claude", "#!/bin/sh\nsleep 5\n")
	f.svc.distillTimeout = 200 * time.Millisecond
	if r := distill(&avenv1.DistillRequest{Sources: text}); !strings.Contains(r.GetError().GetMessage(), "did not finish") {
		t.Fatalf("timeout: %v", r)
	}
}

func TestDistillCodex(t *testing.T) {
	f := newFixture(t, "")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: tempDir(t)}})
	bin := t.TempDir()
	log := t.TempDir()
	// codex exec --skip-git-repo-check --output-last-message <file> -
	writeScript(t, bin, "codex", `#!/bin/sh
echo "$*" > "`+log+`/args"
cat > "`+log+`/prompt"
echo '{"notes":[{"path":"A.md","markdown":"# A"}],"remarks":""}' > "$4"
`)
	onPath(t, bin)
	d := f.distill(&avenv1.DistillRequest{
		VaultId: v.Id, Kind: "codex", Sources: []*avenv1.DistillSource{{Kind: &avenv1.DistillSource_Text{Text: &avenv1.TextSource{Label: "chat", Text: "hello"}}}},
	}).GetDistillDraft()
	if len(d.Notes) != 1 || d.Notes[0].Path != "A.md" {
		t.Fatalf("draft: %v", d)
	}
	if args := read(t, filepath.Join(log, "args")); !strings.HasPrefix(args, "exec --skip-git-repo-check --output-last-message ") || !strings.HasSuffix(strings.TrimSpace(args), " -") {
		t.Fatalf("args: %s", args)
	}
	if !strings.Contains(read(t, filepath.Join(log, "prompt")), "source: import") {
		t.Fatal("text source not marked import")
	}
}

// TestDistillCancel cancels the distill stream and checks the CLI process
// is killed and the call ends without an error.
func TestDistillCancel(t *testing.T) {
	f := newFixture(t, "")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: tempDir(t)}})
	bin := t.TempDir()
	pidFile := filepath.Join(t.TempDir(), "pid")
	writeScript(t, bin, "claude", "#!/bin/sh\necho $$ > "+pidFile+"\nexec sleep 30\n")
	onPath(t, bin)

	id := f.c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_Distill{Distill: &avenv1.DistillRequest{
		VaultId: v.Id, Sources: []*avenv1.DistillSource{{Kind: &avenv1.DistillSource_Text{Text: &avenv1.TextSource{Text: "x"}}}},
	}}})
	var pid int
	deadline := time.Now().Add(5 * time.Second)
	for pid == 0 {
		if time.Now().After(deadline) {
			t.Fatal("claude did not start")
		}
		if b, err := os.ReadFile(pidFile); err == nil && len(strings.TrimSpace(string(b))) > 0 {
			pid, _ = strconv.Atoi(strings.TrimSpace(string(b)))
		}
		time.Sleep(10 * time.Millisecond)
	}
	start := time.Now()
	f.c.Cancel(id)
	r := f.c.Next(id)
	if !r.End || r.GetError() != nil || r.GetDistillDraft() != nil {
		t.Fatalf("after cancel: %v", r)
	}
	if d := time.Since(start); d > 3*time.Second {
		t.Fatalf("cancel took %v", d)
	}
	// The process is gone (signal 0 fails once it has been reaped).
	if p, err := os.FindProcess(pid); err == nil && p.Signal(syscall.Signal(0)) == nil {
		t.Fatalf("claude (pid %d) still running", pid)
	}
}

// Notes with the kind and reason keys and notes without them both come
// through as drafted; the graph reads kind from either.
func TestParseDraftKindReason(t *testing.T) {
	out := `{"notes": [
  {"path": "Inbox/A.md", "markdown": "---\ntitle: A\ntags: [x]\nsource: codex\nproject: aven\nkind: debugging\nreason: Explains the redirect loop.\ncreated: 2026-12-08\n---\nBody."},
  {"path": "Inbox/B.md", "markdown": "---\ntitle: B\n---\nNo kind here."},
  {"path": "Inbox/C.md", "markdown": "Appended text, no frontmatter.", "append_to_existing": true}
], "remarks": ""}`
	d, err := parseDraft(out)
	if err != nil || len(d.Notes) != 3 {
		t.Fatalf("parseDraft: %v %v", d, err)
	}
	if !strings.Contains(d.Notes[0].Markdown, "reason: Explains the redirect loop.") {
		t.Errorf("markdown changed: %q", d.Notes[0].Markdown)
	}
	if k := parseMeta(d.Notes[0].Markdown).kind; k != "debugging" {
		t.Errorf("kind %q", k)
	}
	if k := parseMeta(d.Notes[1].Markdown).kind; k != "" {
		t.Errorf("kind of a note without one: %q", k)
	}
}

package chat

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

func footerFile(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "footer", name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// Footers recorded on Claude Code 2.1.358.
func TestParseFooter(t *testing.T) {
	for name, want := range map[string]footer{
		"two-shells":   {shells: 2},
		"working":      {shells: 1},
		"mixed":        {shells: 3},                     // "3 shells, 1 monitor"
		"mixed-46cols": {shells: 3, artifacts: notSaid}, // "3 shells, 1", the rest cut off
		"cut-80cols":   {pr: 193, shells: 1},
		"pr":           {pr: 195},
		"pr-shell":     {pr: 195, shells: 1},
		"artifacts":    {shells: 2, artifacts: 10},
		"focused":      {shells: 2},
	} {
		if got, ok := parseFooter(footerFile(t, name)); !ok || got != want {
			t.Errorf("%s: %+v %v, want %+v", name, got, ok, want)
		}
	}
	// A panel over it, or a prompt: the footer is not there.
	for _, name := range []string{"list-two", "page-one"} {
		if got, ok := parseFooter(footerFile(t, name)); ok {
			t.Errorf("%s: %+v", name, got)
		}
	}
	// Words in the conversation do not count.
	if got, _ := parseFooter("PR #1 · 4 shells\n────────\n❯ \n────────\n  ⏵⏵ auto mode on (shift+tab to cycle)"); got != (footer{}) {
		t.Errorf("no items: %+v", got)
	}
	// Cut at the terminal's width, what still shows says what is not there.
	const cut = notSaid
	for line, want := range map[string]footer{
		"⏵⏵ bypass permissions on (shift+tab to cycle) · ← for a…": {}, // recorded at 60 columns
		"⏵⏵ bypass permissions on (shift+tab to cycle) · PR #1…":   {pr: cut, artifacts: cut},
		"⏵⏵ bypass permissions on (shift+t…":                       {pr: cut, artifacts: cut},
		"⏵⏵ bypass permissions on · PR #7 · esc to inte…":          {pr: 7},
		"⏵⏵ bypass permissions on · ⧉ 2 · ↓…":                      {artifacts: 2},
		"⏵⏵ bypass permissions o…":                                 {pr: cut, shells: cut, artifacts: cut},
	} {
		if got, _ := parseFooter("────────\n❯ \n────────\n  " + line); got != want {
			t.Errorf("%s: %+v, want %+v", line, got, want)
		}
	}
}

// A shell the transcript ended is gone at once, whatever the footer still
// says or cannot say; the footer's others count once two footers show them.
func TestFooterShellCount(t *testing.T) {
	a, b := shell{id: "a"}, shell{id: "b"}
	var f watchFooter
	step := func(what string, footer int, want int, open ...shell) {
		t.Helper()
		if footer != notSaid {
			f.count(footer, open)
		}
		if got := len(open) + f.extra; got != want {
			t.Errorf("%s: %d shells, want %d", what, got, want)
		}
	}
	step("two run", 2, 2, a, b)
	step("a stopped, the footer behind", 2, 1, b)
	step("no footer says more", notSaid, 1, b)
	step("the footer caught up", 1, 1, b)
	step("a sub-agent's, once", 2, 1, b)
	step("a sub-agent's, twice", 2, 2, b)
	step("b stopped, the sub-agent's runs on", 2, 1)
	step("both gone", 0, 0)
	step("an end not recorded", 0, 1, a)
	step("an end not recorded, again", 0, 0, a)
}

func TestParseTasks(t *testing.T) {
	const long = `cd /tmp && for i in 1 2 3; do echo "line $i"; done && echo "a long command that wraps past the width of the terminal so that the panel has to fold it somewhere" && sleep 700`
	l, ok := parseTasks(footerFile(t, "list-two"))
	if !ok || l.at != 0 || len(l.rows) != 2 || l.rows[0] != "sleep 800; echo done" || !rowMayBe(l.rows[1], "for i in $(seq 900); do echo tick $i; sleep 1; done") {
		t.Errorf("list-two: %+v %v", l, ok)
	}
	for name, at := range map[string]int{"list-mixed": 0, "list-46cols": 1} {
		if l, ok = parseTasks(footerFile(t, name)); !ok || l.at != at || len(l.rows) != 4 || !rowMayBe(l.rows[1], long) || rowMayBe(l.rows[2], long) || rowMayBe(l.rows[0], long) {
			t.Errorf("%s: %+v %v", name, l, ok)
		}
	}
	for name, want := range map[string]string{"page-one": "for i in $(seq 900); do echo tick $i; sleep 1; done", "page-long": long, "page-46cols": long} {
		if got, ok := parseTask(footerFile(t, name)); !ok || !sameCommand(got, want) || sameCommand(got, want+" more") {
			t.Errorf("%s: %q %v", name, got, ok)
		}
	}
	// On the row under the tasks: open still, with no task to stop.
	if l, ok = parseTasks(footerFile(t, "list-earlier")); !ok || l.at != -1 || len(l.rows) != 2 {
		t.Errorf("list-earlier: %+v %v", l, ok)
	}
	for text, want := range map[string]bool{
		footerFile(t, "focused"):                         true,
		"  ⏵⏵ bypass permissions on · 1 shell · ente…\n": true, // recorded at 46 columns
		"  ⏵⏵ bypass permissions on · 1 shell · esc…\n":  false,
		footerFile(t, "two-shells"):                      false,
	} {
		if onTasks(text) != want {
			t.Errorf("focus on the tasks: %v in %q", !want, text)
		}
	}
	for _, name := range []string{"two-shells", "working"} {
		if isTasks(footerFile(t, name)) || isTask(footerFile(t, name)) {
			t.Errorf("%s reads as a panel", name)
		}
	}
}

func extrasReader(t *testing.T, recs ...any) *Reader {
	t.Helper()
	var b strings.Builder
	for _, r := range recs {
		j, err := json.Marshal(r)
		if err != nil {
			t.Fatal(err)
		}
		b.Write(append(j, '\n'))
	}
	path := filepath.Join(t.TempDir(), "s.jsonl")
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	r := NewReader(kindClaude, path)
	if _, err := r.Update(); err != nil {
		t.Fatal(err)
	}
	return r
}

type rec = map[string]any

const at0 = "2026-12-30T05:11:14.000Z"

func use(id, name string, input rec) rec {
	return rec{"type": "assistant", "timestamp": at0, "message": rec{"id": "m" + id, "content": []rec{{"type": "tool_use", "id": id, "name": name, "input": input}}}}
}

func result(id string, content any, extra any) rec {
	return rec{"type": "user", "timestamp": at0, "toolUseResult": extra, "message": rec{"content": []rec{{"type": "tool_result", "tool_use_id": id, "content": content}}}}
}

func ids(shells []shell) string {
	var out []string
	for _, s := range shells {
		out = append(out, s.id)
	}
	return strings.Join(out, ",")
}

// Shells as 2.1.358 records them: started with run_in_background, moved to
// the background by the user, ended by themselves, by TaskStop and by the
// user (only a queue-operation then).
func TestReaderShells(t *testing.T) {
	notice := func(id, status string) string {
		return "<task-notification>\n<task-id>" + id + "</task-id>\n<status>" + status + "</status>\n<summary>x</summary>\n</task-notification>"
	}
	start := func(n string) []any {
		return []any{use("t"+n, "Bash", rec{"command": "sleep " + n, "description": "Wait " + n, "run_in_background": true}),
			result("t"+n, "Command running in background with ID: b"+n+". Output is being written to: /tmp/tasks/b"+n+".output. You will be notified", rec{"backgroundTaskId": "b" + n, "backgroundOutputPath": "/tmp/tasks/b" + n + ".output"})}
	}
	var recs []any
	for _, n := range []string{"1", "2", "3", "4"} {
		recs = append(recs, start(n)...)
	}
	recs = append(recs,
		rec{"type": "user", "timestamp": at0, "message": rec{"content": "<bash-input>npm run dev</bash-input>"}},
		rec{"type": "user", "timestamp": at0, "message": rec{"content": "<bash-stdout>Command was manually backgrounded by user with ID: b5. Output is being written to: /tmp/tasks/b5.output.</bash-stdout><bash-stderr></bash-stderr>"}},
		rec{"type": "queue-operation", "operation": "enqueue", "content": notice("b1", "killed")},
		rec{"type": "user", "timestamp": at0, "origin": rec{"kind": "task-notification"}, "message": rec{"content": notice("b2", "failed")}},
		use("s", "TaskStop", rec{"task_id": "b3"}),
		result("s", "{}", rec{"message": "Successfully stopped task: b3", "task_id": "b3", "task_type": "local_bash"}),
	)
	r := extrasReader(t, recs...)
	got := r.Shells(0)
	if ids(got) != "b5,b4" {
		t.Fatalf("running: %s", ids(got))
	}
	if got[0].command != "npm run dev" || got[0].output != "/tmp/tasks/b5.output" {
		t.Errorf("moved to the background: %+v", got[0])
	}
	if s := got[1]; s.command != "sleep 4" || s.description != "Wait 4" || s.output != "/tmp/tasks/b4.output" || s.startedMs != 1798607474000 {
		t.Errorf("started there: %+v", s)
	}
	if got := r.Shells(1798607474001); len(got) != 0 {
		t.Errorf("of an earlier run of the CLI: %s", ids(got))
	}
}

func TestReaderArtifactsAndPR(t *testing.T) {
	text := func(s string) []rec { return []rec{{"type": "text", "text": s}, {"type": "text", "text": "Reminder"}} }
	const a, b, c = "https://claude.ai/artifact/AAA", "https://claude.ai/artifact/BBB", "https://claude.ai/artifact/CCC"
	r := extrasReader(t,
		use("1", "mcp__claude-artifacts__create_from_type", rec{"title": "Draft"}),
		result("1", text(`{"slug":"x","title":"Draft","url":"`+a+`"}`), nil),
		use("2", "mcp__claude-artifacts__publish_files", rec{"title": "Backlog"}),
		result("2", text(`{"read":"owner","title":"Backlog","url":"`+b+`"} More words.`), nil),
		use("3", "mcp__claude-artifacts__edit_version", rec{}),
		result("3", text(`{"read":"org","url":"`+a+`"}`), nil),
		// Read, not published; and a page that is not an artifact.
		use("4", "mcp__claude-artifacts__get_artifact", rec{}),
		result("4", text(`{"title":"Someone's","url":"`+c+`"}`), nil),
		use("5", "mcp__claude-artifacts__publish_files", rec{}),
		result("5", text(`{"title":"Bad","url":"javascript:alert(1)//artifact"}`), nil),
		// The CLI's own Artifact tool.
		rec{"type": "frame-link", "timestamp": at0, "frameUrl": c, "title": "Anatomy", "artifactCount": 1},
		rec{"type": "frame-link", "timestamp": at0, "artifactCount": 1},
		rec{"type": "pr-link", "prNumber": 192, "prUrl": "https://github.com/o/r/pull/192"},
		rec{"type": "pr-link", "prNumber": 193, "prUrl": "https://github.com/o/r/pull/193"},
	)
	list, n := r.Artifacts()
	var got []string
	for _, x := range list {
		got = append(got, x.Title+" "+x.Url[len(x.Url)-3:]+" "+x.Audience)
	}
	if s := strings.Join(got, "; "); n != 3 || s != "Anatomy CCC ; Draft AAA org; Backlog BBB owner" {
		t.Errorf("%d artifacts: %s", n, s)
	}
	if page, last := r.PullRequest(192); page != "https://github.com/o/r/pull/192" || last != 193 {
		t.Errorf("pull request: %q %d", page, last)
	}
}

// TestRealClaudeStopShell stops background shells in the installed Claude
// Code through its own list: one of two that read the same, a long one, and
// the last. Run by hand (it starts claude in a folder it trusts already and
// makes one small request):
//
//	AVEN_REAL_CLAUDE_DIR=/path/to/trusted/dir go test ./internal/chat -run TestRealClaudeStopShell -v
func TestRealClaudeStopShell(t *testing.T) {
	dir := os.Getenv("AVEN_REAL_CLAUDE_DIR")
	if dir == "" {
		t.Skip("AVEN_REAL_CLAUDE_DIR not set")
	}
	ctx := context.Background()
	terms := sessions.New(events.New(), nil)
	defer terms.Close()
	started := time.Now()
	sess, err := terms.Create(ctx, sessions.CreateOptions{Cwd: dir, Argv: []string{"claude", "--model", "haiku", "--dangerously-skip-permissions"}, Cols: 80, Rows: 30})
	if err != nil {
		t.Fatal(err)
	}
	sid := sess.GetId()
	screen := func() string { sc, _ := terms.Screen(sid, 0); return sc.Text }
	wait := func(what string, ok func() bool) {
		t.Helper()
		for end := time.Now().Add(20 * time.Second); !ok(); time.Sleep(200 * time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("no %s:\n%s", what, screen())
			}
		}
	}
	wait("prompt", func() bool { _, ok := parseFooter(screen()); return ok })
	long := `for i in 1 2; do echo "line $i"; done; echo "a command longer than the row the list gives it, folded on its page"; sleep 602`
	prompt := "Start three Bash calls with run_in_background true, exactly as given, then reply ok. 1: command `sleep 601`. 2: command `sleep 601`. 3: command `" + long + "`."
	if err := terms.SubmitUser(sid, []byte(prompt)); err != nil {
		t.Fatal(err)
	}
	wait("shells", func() bool { f, _ := parseFooter(screen()); return f.shells == 3 })
	var path string
	wait("transcript", func() bool {
		home, _ := os.UserHomeDir()
		files, _ := filepath.Glob(filepath.Join(home, ".claude", "projects", strings.NewReplacer("/", "-", ".", "-").Replace(dir), "*.jsonl"))
		for _, f := range files {
			if fi, err := os.Stat(f); err == nil && fi.ModTime().After(started) {
				path = f
			}
		}
		return path != ""
	})
	a := &avenv1.Agent{Id: "agt_real", Kind: kindClaude, SessionId: sid, Status: avenv1.AgentStatus_AGENT_STATUS_IDLE, TranscriptPath: path, StartedAtUnixMs: started.UnixMilli()}
	s := New(oneAgent{a}, terms, events.New(), Options{})
	r := NewReader(kindClaude, path)
	open := func() []shell { _, _ = r.Update(); return r.Shells(0) }
	wait("shells in the transcript", func() bool { return len(open()) == 3 })
	all := open() // newest first: long, 601, 601
	for i, sh := range []shell{all[2], all[0], all[1]} {
		if i == 2 {
			sh = open()[0] // whichever of the two still runs
		}
		at := time.Now()
		if err := s.StopShell(ctx, a.Id, sh.id); err != nil {
			t.Fatalf("stopping %q: %v\n%s", sh.command, err, screen())
		}
		t.Logf("stopped %q in %s", oneLine(sh.command), time.Since(at).Round(10*time.Millisecond))
		// Of the two started together either may be the one that stopped.
		if got := open(); len(got) != 2-i || i == 1 && got[0].command != "sleep 601" {
			t.Fatalf("running after stop %d: %s", i+1, ids(got))
		}
		wait("prompt again", func() bool { f, ok := parseFooter(screen()); return ok && f.shells == 2-i })
	}
	if _, draft, _ := terms.UserInput(sid); draft {
		t.Error("the input line counts as holding a draft")
	}
}

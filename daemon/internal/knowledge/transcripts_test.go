package knowledge

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestClaudeDirName(t *testing.T) {
	for _, tc := range []struct{ in, want string }{
		// Real folders under ~/.claude/projects.
		{"/home/coder/orca/workspaces/aven/knowledge-fixes", "-home-coder-orca-workspaces-aven-knowledge-fixes"},
		{"/home/coder/.orca/bots/workspace-cleanup", "-home-coder--orca-bots-workspace-cleanup"},
		{"/tmp/claude-1000/s/218121465532/scratchpad/e2e-repo", "-tmp-claude-1000-s-218121465532-scratchpad-e2e-repo"},
		{`C:\Users\dev\my_repo`, "C--Users-dev-my-repo"},
		{"/w/café", "-w-caf-"}, // one UTF-16 unit
		{"/w/a😀b", "-w-a--b"},  // a surrogate pair
	} {
		if got := claudeDirName(tc.in); got != tc.want {
			t.Errorf("claudeDirName(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}
	long := "/w/" + strings.Repeat("x", 250)
	cut := claudeDirName(long)[:claudeDirMax] + "-1a2b3c"
	if !claudeDirIs(cut, long) || claudeDirIs(cut, "/w/other") || !claudeDirMayHold(cut, long) || !claudeDirMayHold(cut, "/w") {
		t.Fatal("long folder names")
	}
	if !claudeDirMayHold("-w-a", "/w/a") || !claudeDirMayHold("-w-a-b", "/w/a") || claudeDirMayHold("-w-ab", "/w/a") {
		t.Fatal("claudeDirMayHold")
	}
}

func claudeSession(cwd string) string {
	return strings.ReplaceAll(claudeFixture, "/work/aven/m8", cwd)
}

func listPaths(t *testing.T, s *Service, cwd string) []string {
	t.Helper()
	got, err := s.ListTranscripts(context.Background(), &avenv1.ListTranscriptsRequest{Cwd: cwd})
	if err != nil {
		t.Fatal(err)
	}
	var paths []string
	for _, x := range got {
		paths = append(paths, x.Path)
	}
	sort.Strings(paths)
	return paths
}

func TestTranscriptCwdFilterReadsMatchingFolders(t *testing.T) {
	home := tempDir(t)
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, "claude"))
	t.Setenv("CODEX_HOME", filepath.Join(home, "codex"))
	projects := filepath.Join(home, "claude", "projects")
	session := func(dir, name, cwd string) string {
		p := filepath.Join(projects, dir, name+".jsonl")
		write(t, p, claudeSession(cwd))
		return p
	}
	own := session("-work-aven-m8", "s1", "/work/aven/m8")
	below := session("-work-aven-m8-sub", "s2", "/work/aven/m8/sub")
	session("-work-aven-m8x", "s3", "/work/aven/m8x")   // sibling, other name
	session("-work-aven-m8-b", "s4", "/work/aven/m8-b") // sibling, same name prefix
	// A folder not named the way claudeDirName names its cwd: found by
	// the cwd in its head.
	renamed := session("renamed", "s5", "/work/aven/m8/deep")
	old := session("-work-other", "old", "/work/other")
	newer := session("-work-other", "new", "/work/other")
	past := time.Now().Add(-time.Hour)
	if err := os.Chtimes(old, past, past); err != nil {
		t.Fatal(err)
	}

	s := &Service{}
	want := []string{own, below, renamed}
	sort.Strings(want)
	if got := listPaths(t, s, "/work/aven/m8"); strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("filtered:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
	// Of a folder that cannot hold the cwd, only the newest head was read.
	s.transcripts.mu.Lock()
	_, readOld := s.transcripts.m[old]
	_, readNew := s.transcripts.m[newer]
	s.transcripts.mu.Unlock()
	if readOld || !readNew {
		t.Fatalf("read old=%v new=%v", readOld, readNew)
	}
	if got := listPaths(t, s, ""); len(got) != 7 {
		t.Fatalf("unfiltered: %v", got)
	}
}

// bigClaudeSession is claudeFixture with records that carry no message
// (attachments, tool results, thinking) making it larger than
// smallTranscript, and a tool result as its last record.
func bigClaudeSession() string {
	lines := strings.SplitAfter(claudeFixture, "\n")
	pad := strings.Repeat("x", 4000)
	var sb strings.Builder
	sb.WriteString(strings.Join(lines[:6], "")) // up to the first user message
	for i := 0; sb.Len() < 2*smallTranscript; i++ {
		ts := fmt.Sprintf("2026-12-07T09:00:02.%03dZ", i%1000)
		fmt.Fprintf(&sb, `{"type":"attachment","attachment":{"type":"file","content":"%s"},"timestamp":"%s","cwd":"/work/aven/m8"}`+"\n", pad, ts)
		fmt.Fprintf(&sb, `{"isSidechain":false,"type":"user","message":{"role":"user","content":[{"tool_use_id":"t%d","type":"tool_result","content":"%s"}]},"timestamp":"%s","cwd":"/work/aven/m8"}`+"\n", i, pad, ts)
		fmt.Fprintf(&sb, `{"isSidechain":false,"type":"user","message":{"role":"user","content":[{"tool_use_id":"n%d","type":"tool_result","content":[{"type":"text","text":"nested %s"}]}]},"timestamp":"%s","cwd":"/work/aven/m8"}`+"\n", i, pad, ts)
		fmt.Fprintf(&sb, `{"isSidechain":false,"message":{"id":"msg_T%d","role":"assistant","content":[{"type":"thinking","thinking":"%s"}]},"type":"assistant","timestamp":"%s","cwd":"/work/aven/m8"}`+"\n", i, pad, ts)
	}
	sb.WriteString(strings.Join(lines[6:], ""))
	sb.WriteString(`{"isSidechain":false,"type":"user","message":{"role":"user","content":[{"tool_use_id":"z","type":"tool_result","content":"late"}]},"uuid":"u9","timestamp":"2026-12-07T09:00:09.000Z","cwd":"/work/aven/m8"}` + "\n")
	return sb.String()
}

func TestLargeTranscriptSummary(t *testing.T) {
	home := tempDir(t)
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, "claude"))
	t.Setenv("CODEX_HOME", filepath.Join(home, "codex"))
	path := filepath.Join(home, "claude", "projects", "-work-aven-m8", "big.jsonl")
	write(t, path, bigClaudeSession())

	full, err := readTranscript(kindClaude, path)
	if err != nil {
		t.Fatal(err)
	}
	want := full.Summary
	// Records without a message add none; the last record's time counts.
	if len(full.Messages) != 5 || want.Title != "Why do retries need a budget?…" || want.Cwd != "/work/aven/m8" ||
		want.StartedAtUnixMs != 1796634001000 || want.UpdatedAtUnixMs != 1796634009000 {
		t.Fatalf("full read: %v (%d messages)", want, len(full.Messages))
	}
	fi, _ := os.Stat(path)
	head, exact, err := readSummary(kindClaude, path, fi.Size())
	if err != nil || exact {
		t.Fatalf("head: exact=%v %v", exact, err)
	}
	if head.Title != want.Title || head.Cwd != want.Cwd || head.StartedAtUnixMs != want.StartedAtUnixMs ||
		head.UpdatedAtUnixMs != want.UpdatedAtUnixMs || head.MessageCount != 1 {
		t.Fatalf("head summary %v, want %v", head, want)
	}

	list := func(s *Service) *avenv1.TranscriptSummary {
		got, err := s.ListTranscripts(context.Background(), &avenv1.ListTranscriptsRequest{Cwd: "/work/aven"})
		if err != nil || len(got) != 1 {
			t.Fatalf("list: %v %v", got, err)
		}
		return got[0]
	}
	// No time to count: listed with count 0, counted for the next list.
	defer func(b time.Duration) { countBudget = b }(countBudget)
	countBudget = 0
	s := &Service{}
	if got := list(s); got.MessageCount != 0 || got.Title != want.Title || got.UpdatedAtUnixMs != want.UpdatedAtUnixMs {
		t.Fatalf("first list: %v", got)
	}
	deadline := time.Now().Add(10 * time.Second)
	for list(s).MessageCount != 5 {
		if time.Now().After(deadline) {
			t.Fatal("the count never arrived")
		}
		time.Sleep(10 * time.Millisecond)
	}
	// With time to count, the first list has it.
	countBudget = 10 * time.Second
	if got := list(&Service{}); got.MessageCount != 5 {
		t.Fatalf("budgeted list: %v", got)
	}
}

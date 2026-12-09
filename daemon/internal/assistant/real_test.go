//go:build realcli

package assistant

// A manual end-to-end check with the real, logged-in `claude` CLI:
//
//	go test -tags realcli -run TestRealClaude -v ./internal/assistant/
//
// It registers a project, asks "which projects do I have?", and checks the
// answer came from list_projects. With AVEN_RECORD=<file> it saves the
// CLI's stream (for testdata/; scrub it before committing).

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/projects"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestRealClaude(t *testing.T) {
	if _, err := exec.LookPath("claude"); err != nil {
		t.Skip("claude not installed")
	}
	repo := filepath.Join(t.TempDir(), "zebra-billing")
	for _, args := range [][]string{{"init", "-q", "-b", "main", repo}, {"-C", repo, "commit", "-q", "--allow-empty", "-m", "init"}} {
		cmd := exec.Command("git", args...)
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@example.com", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@example.com")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("git %v: %v %s", args, err, out)
		}
	}
	home, _ := os.UserHomeDir()
	before := claudeProjectDirs(home)

	var proj *projects.Service
	h := newHarness(t, harnessOpts{claude: "claude", timeout: 4 * time.Minute, register: func(srv *rpc.Server) {
		db := store.OpenTest(t)
		var err error
		proj, err = projects.New(context.Background(), db, events.New(), projects.Options{WorktreeRoot: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		proj.Register(srv)
	}})
	if _, err := proj.AddProject(context.Background(), &avenv1.AddProjectRequest{Path: repo}); err != nil {
		t.Fatal(err)
	}
	var rec bytes.Buffer
	h.s.tap = &rec

	evs, end := h.eventsWithin(h.send("", "which projects do I have?"), 4*time.Minute)
	if end.GetError() != nil {
		t.Fatalf("send failed: %v", end.GetError())
	}
	if p := os.Getenv("AVEN_RECORD"); p != "" {
		os.WriteFile(p, rec.Bytes(), 0o600)
	}
	var done *avenv1.AssistantMessage
	deltas := 0
	for _, e := range evs {
		switch k := e.Kind.(type) {
		case *avenv1.AssistantEvent_Done:
			done = k.Done
		case *avenv1.AssistantEvent_TextDelta:
			deltas++
		case *avenv1.AssistantEvent_Error:
			t.Fatalf("run error: %s", k.Error)
		case *avenv1.AssistantEvent_Tool:
			t.Logf("tool: %s %s -> %s", k.Tool.Name, k.Tool.ArgumentsJson, k.Tool.Summary)
		}
	}
	if done == nil {
		t.Fatalf("no done event: %v", evs)
	}
	t.Logf("claude %s; %d text deltas; answer:\n%s", h.s.probes.caps["claude"].version, deltas, done.Text)
	used := false
	for _, tc := range done.Tools {
		used = used || tc.Name == "list_projects"
	}
	if !used || !strings.Contains(done.Text, "zebra-billing") {
		t.Fatalf("answer did not come from list_projects: tools %v, text %q", done.Tools, done.Text)
	}
	if after := claudeProjectDirs(home); len(after) != len(before) {
		t.Errorf("a transcript folder appeared in ~/.claude/projects: %v", diff(after, before))
	}
	for d := range claudeProjectDirs(home) {
		if strings.Contains(d, "assistant-runs") || strings.Contains(d, "arun") {
			t.Errorf("run transcript in ~/.claude/projects: %s", d)
		}
	}
}

func (h *harness) eventsWithin(id uint64, d time.Duration) ([]*avenv1.AssistantEvent, *avenv1.ServerFrame) {
	type res struct {
		evs []*avenv1.AssistantEvent
		end *avenv1.ServerFrame
	}
	// Next waits 10s per frame; a cold claude start can take longer
	// between frames, so poll in a loop until d passes.
	h.c.Timeout = d
	deadline := time.Now().Add(d)
	var evs []*avenv1.AssistantEvent
	for time.Now().Before(deadline) {
		f := h.c.Next(id)
		if e := f.GetAssistantEvent(); e != nil {
			evs = append(evs, e)
		}
		if f.End {
			return evs, f
		}
	}
	return evs, nil
}

func claudeProjectDirs(home string) map[string]bool {
	out := map[string]bool{}
	ents, _ := os.ReadDir(filepath.Join(home, ".claude", "projects"))
	for _, e := range ents {
		out[e.Name()] = true
	}
	return out
}

func diff(a, b map[string]bool) []string {
	var out []string
	for k := range a {
		if !b[k] {
			out = append(out, k)
		}
	}
	return out
}

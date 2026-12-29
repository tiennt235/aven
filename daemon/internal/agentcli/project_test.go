package agentcli_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agentcli"
	"github.com/tiennt235/aven/daemon/internal/orchestration"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

func TestProjectListAndAdd(t *testing.T) {
	e := newE2E(t, orchestration.Options{})
	// A terminal that leaves its token where the test can read it.
	tokenFile := filepath.Join(e.out, "token")
	s, err := e.terms.Create(e.ctx, sessions.CreateOptions{WorktreeID: e.wt.GetId(), Argv: []string{"/bin/sh", "-c", `printf %s "$AVEN_SESSION_TOKEN" > "` + tokenFile + `"; sleep 60`}})
	if err != nil {
		t.Fatal(err)
	}
	env := agentcli.Env{SessionID: s.GetId(), SessionToken: string(waitFile(t, tokenFile, 10e9))}

	other := filepath.Join(e.out, "other")
	plain := filepath.Join(e.out, "plain")
	for _, d := range []string{other, plain} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	git(t, other, "init", "-q", "-b", "master")
	git(t, other, "commit", "-q", "--allow-empty", "-m", "init")

	code, out, errOut := e.aven(env, "project", "add", other, "--name", "kbp", "--json")
	var p avenv1.Project
	if code != 0 || protoJSON([]byte(out), &p) != nil || p.GetName() != "kbp" || filepath.Base(p.GetPath()) != "other" {
		t.Fatalf("add: %d %q %q", code, out, errOut)
	}
	// Again, by a relative path: the same project.
	t.Chdir(other)
	if code, out, errOut := e.aven(env, "project", "add", "."); code != 0 || !strings.Contains(out, p.GetId()) {
		t.Fatalf("add again: %d %q %q", code, out, errOut)
	}
	if code, _, errOut := e.aven(env, "project", "add", plain); code != 1 || !strings.Contains(errOut, "not inside a git repository") {
		t.Fatalf("not a repository: %d %q", code, errOut)
	}
	if code, _, errOut := e.aven(env, "project", "add"); code != 1 || !strings.Contains(errOut, "name the repository's path") {
		t.Fatalf("no path: %d %q", code, errOut)
	}

	// worktree create says that no agent runs there, in text only.
	hint := "\nNo agent runs here. To give it one: aven orchestration worker-start --worktree receipt --project kbp --task-title T --spec-file F\n"
	if code, out, errOut := e.aven(env, "worktree", "create", "--name", "receipt", "--project", "kbp"); code != 0 || !strings.HasPrefix(out, "Created wt_") || !strings.HasSuffix(out, hint) {
		t.Fatalf("worktree create: %d %q %q", code, out, errOut)
	}
	var wt avenv1.Worktree
	if code, out, errOut := e.aven(env, "worktree", "create", "--name", "receipt-2", "--project", "kbp", "--json"); code != 0 || protoJSON([]byte(out), &wt) != nil || wt.GetBranch() != "receipt-2" || strings.Contains(out, "No agent runs here") {
		t.Fatalf("worktree create --json: %d %q %q", code, out, errOut)
	}

	// Refused with the switch off; list still works, also outside Aven.
	if _, err := e.orch.SetSettings(e.ctx, &avenv1.SetOrchestrationSettingsRequest{AllowAgentActions: proto.Bool(false)}); err != nil {
		t.Fatal(err)
	}
	if code, _, errOut := e.aven(env, "project", "add", other); code != 1 || !strings.Contains(errOut, "Let agents start worktrees and agents") {
		t.Fatalf("switch off: %d %q", code, errOut)
	}
	for _, env := range []agentcli.Env{env, {}} {
		code, out, errOut := e.aven(env, "project", "list")
		if code != 0 || strings.Count(out, "\n") != 2 || !strings.Contains(out, "kbp\t"+p.GetId()+"\t"+p.GetPath()+"\n") {
			t.Fatalf("list: %d %q %q", code, out, errOut)
		}
	}
	var list avenv1.ProjectList
	if _, out, _ := e.aven(env, "project", "list", "--json"); protoJSON([]byte(out), &list) != nil || len(list.GetProjects()) != 2 {
		t.Fatalf("list --json: %q", out)
	}
}

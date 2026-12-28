package assistant

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/files"
	"github.com/tiennt235/aven/daemon/internal/projects"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

func gitIn(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultBranch=main"}, args...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

// newRepoHarness is the assistant over the real projects and files
// services, with src holding repositories app and lib, a plain folder and
// a linked worktree of app.
func newRepoHarness(t *testing.T) (h *harness, rec *recorder, src string) {
	t.Helper()
	home, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	src = filepath.Join(home, "src")
	for _, n := range []string{"app/sub", "lib", "plain"} {
		if err := os.MkdirAll(filepath.Join(src, filepath.FromSlash(n)), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	for _, n := range []string{"app", "lib"} {
		gitIn(t, filepath.Join(src, n), "init", "-q")
		gitIn(t, filepath.Join(src, n), "commit", "-q", "--allow-empty", "-m", "init")
	}
	gitIn(t, filepath.Join(src, "app"), "remote", "add", "origin", "https://me:s3cret@example.com/me/app.git")
	gitIn(t, filepath.Join(src, "app"), "worktree", "add", "-q", "-b", "x", filepath.Join(src, "app-x"))

	svc, err := projects.New(context.Background(), store.OpenTest(t), events.New(), projects.Options{HomeDir: home, WorktreeRoot: filepath.Join(home, "wt")})
	if err != nil {
		t.Fatal(err)
	}
	rec = &recorder{}
	h = newHarness(t, harnessOpts{register: func(srv *rpc.Server) {
		svc.Register(srv)
		files.New(events.New(), files.Options{}).Register(srv)
	}})
	h.s.opts.Events = rec
	return h, rec, src
}

func argsJSON(v map[string]any) string { b, _ := json.Marshal(v); return string(b) }

func (h *harness) projectPaths(t *testing.T) []string {
	t.Helper()
	var out []string
	for _, p := range h.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}}).GetProjectList().GetProjects() {
		out = append(out, p.Path)
	}
	return out
}

func TestAddProjectAction(t *testing.T) {
	h, _, src := newRepoHarness(t)
	r, _ := h.liveRun(t)
	add := func(paths ...string) (addOut, string, bool) {
		t.Helper()
		text, isErr := h.tool(t, r, "add_project", argsJSON(map[string]any{"paths": paths}))
		var out addOut
		json.Unmarshal([]byte(text), &out)
		return out, text, isErr
	}
	app, lib := filepath.Join(src, "app"), filepath.Join(src, "lib")

	// A card per repository; a linked worktree of one is the same
	// repository, and a plain folder is reported.
	out, text, isErr := add(filepath.Join(app, "sub"), "~/src/lib", filepath.Join(src, "app-x"), filepath.Join(src, "plain"))
	if isErr || len(out.Proposed) != 2 || out.Proposed[0].Title != "Add project app" || out.Proposed[1].Title != "Add project lib" {
		t.Fatalf("add: %s", text)
	}
	if len(out.NotProposed) != 2 || !strings.Contains(out.NotProposed[0].Reason, "same repository") || !strings.Contains(out.NotProposed[1].Reason, "not inside a git repository") {
		t.Errorf("not proposed: %+v", out.NotProposed)
	}
	if strings.Contains(text, "s3cret") {
		t.Errorf("credentials in the result: %s", text)
	}
	var cards []string
	for _, e := range r.log {
		if a := e.GetAction(); a != nil {
			cards = append(cards, a.Id)
		}
	}
	if len(cards) != 2 {
		t.Errorf("cards streamed: %v", cards)
	}
	if got := h.projectPaths(t); len(got) != 0 {
		t.Fatalf("a proposal added %v", got)
	}
	a, _ := h.s.action(context.Background(), out.Proposed[0].ActionID)
	var p addProjectParams
	json.Unmarshal([]byte(a.ParamsJson), &p)
	if p != (addProjectParams{Path: app, Name: "app", Folder: filepath.Join(app, "sub"), Origin: "https://example.com/me/app.git"}) {
		t.Errorf("params %+v", p)
	}

	// Run adds the repository shown on the card.
	a = h.resolve(out.Proposed[0].ActionID, true).GetAssistantAction()
	if a.GetStatus() != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE || !strings.Contains(a.ResultJson, `"summary":"Added project app"`) || !strings.Contains(a.ResultJson, "aven://project/prj_") {
		t.Fatalf("run: %v", a)
	}
	if got := h.projectPaths(t); len(got) != 1 || got[0] != app {
		t.Errorf("projects %v", got)
	}

	// Already added: said, not proposed.
	if _, text, isErr := add(app); !isErr || !strings.Contains(text, `already added on devbox (host) as project "app"`) {
		t.Errorf("again: %s", text)
	}
	if _, text, isErr := add(app, filepath.Join(src, "plain")); !isErr || !strings.Contains(text, "nothing to propose") || !strings.Contains(text, "already added") {
		t.Errorf("none left: %s", text)
	}
	for _, c := range []struct{ args, want string }{
		{`{}`, "paths is required"},
		{argsJSON(map[string]any{"paths": []string{lib, app}, "name": "x"}), "name goes with a single path"},
		{argsJSON(map[string]any{"paths": []string{lib}, "name": "a/b"}), "cannot be used as a directory name"},
		{argsJSON(map[string]any{"paths": []string{filepath.Join(src, "nope")}}), "is not a directory"},
		{`{"paths":["relative"]}`, "must be an absolute path"},
		{`{"machine":"mars","paths":["/x"]}`, `no machine named "mars"`},
	} {
		if text, isErr := h.tool(t, r, "add_project", c.args); !isErr || !strings.Contains(text, c.want) {
			t.Errorf("add_project(%s) = %q, want %q", c.args, text, c.want)
		}
	}
}

func TestFindRepositoriesTool(t *testing.T) {
	h, _, src := newRepoHarness(t)
	r, _ := h.liveRun(t)
	if a := h.propose1(t, r, filepath.Join(src, "lib")); h.resolve(a, true).GetAssistantAction().GetStatus() != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE {
		t.Fatal("lib not added")
	}
	text, isErr := h.tool(t, r, "find_repositories", `{"path":"~/src"}`)
	var out struct {
		Inside       *repoOut  `json:"inside_repository"`
		Repositories []repoOut `json:"repositories"`
	}
	json.Unmarshal([]byte(text), &out)
	app := filepath.Join(src, "app")
	want := []repoOut{
		{Path: app, Origin: "https://example.com/me/app.git"},
		{Path: filepath.Join(src, "app-x"), MainCheckout: app, Origin: "https://example.com/me/app.git"},
		{Path: filepath.Join(src, "lib"), Project: "lib"},
	}
	if isErr || out.Inside != nil || len(out.Repositories) != len(want) {
		t.Fatalf("find: %s", text)
	}
	for i := range want {
		if out.Repositories[i] != want[i] {
			t.Errorf("repository %d: %+v, want %+v", i, out.Repositories[i], want[i])
		}
	}
	if text, isErr := h.tool(t, r, "find_repositories", `{"path":""}`); !isErr || !strings.Contains(text, "path is required") {
		t.Errorf("no path: %s", text)
	}
}

// propose1 proposes adding one path and returns the action's id.
func (h *harness) propose1(t *testing.T, r *run, path string) string {
	t.Helper()
	text, isErr := h.tool(t, r, "add_project", argsJSON(map[string]any{"paths": []string{path}}))
	var out addOut
	if json.Unmarshal([]byte(text), &out); isErr || len(out.Proposed) != 1 {
		t.Fatalf("add_project %s: %s", path, text)
	}
	return out.Proposed[0].ActionID
}

func TestCloneProjectAction(t *testing.T) {
	h, rec, src := newRepoHarness(t)
	r, _ := h.liveRun(t)
	lib := filepath.ToSlash(filepath.Join(src, "lib"))
	dest := filepath.Join(filepath.Dir(src), "clones")
	out := h.propose(t, r, "clone_project", argsJSON(map[string]any{"url": lib, "dir": dest, "name": "copy"}))
	if out.Title != "Clone copy as a project" || len(h.projectPaths(t)) != 0 {
		t.Fatalf("proposal %+v", out)
	}
	if _, err := os.Stat(dest); err == nil {
		t.Fatal("the proposal cloned")
	}
	a := h.resolve(out.ActionID, true).GetAssistantAction()
	if a.GetStatus() != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE || !strings.Contains(a.ResultJson, `"summary":"Cloned and added project copy"`) || a.Progress != nil {
		t.Fatalf("run: %v", a)
	}
	if got := h.projectPaths(t); len(got) != 1 || got[0] != filepath.Join(dest, "copy") {
		t.Errorf("projects %v", got)
	}
	progress := false
	for _, e := range rec.actionEvents() {
		if e.Progress != nil {
			progress = progress || e.Progress.Label == "Starting" && e.Status == avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_RUNNING
		}
	}
	if !progress {
		t.Error("no progress was published")
	}
	for _, c := range []struct {
		args map[string]any
		want string
	}{
		{map[string]any{}, "url is required"},
		{map[string]any{"url": "not a url"}, "is not a repository URL"},
		{map[string]any{"url": "~/x"}, "absolute path"},
		{map[string]any{"url": "me/tool", "dir": "src"}, "must be an absolute path"},
		{map[string]any{"url": "me/tool", "name": "../x"}, "cannot be used as a directory name"},
		{map[string]any{"url": "me/tool", "dir": dest, "name": "copy"}, "is a project there"},
		{map[string]any{"url": "me/tool", "dir": src, "name": "app"}, "add_project can add it"},
	} {
		if text, isErr := h.tool(t, r, "clone_project", argsJSON(c.args)); !isErr || !strings.Contains(text, c.want) {
			t.Errorf("clone_project(%v) = %q, want %q", c.args, text, c.want)
		}
	}
	// An empty folder is a fine destination; the default is the projects folder.
	os.MkdirAll(filepath.Join(src, "empty"), 0o755)
	h.propose(t, r, "clone_project", argsJSON(map[string]any{"url": "me/tool", "dir": src, "name": "empty"}))
	out = h.propose(t, r, "clone_project", `{"url":"me/tool"}`)
	a, _ = h.s.action(context.Background(), out.ActionID)
	var p cloneParams
	json.Unmarshal([]byte(a.ParamsJson), &p)
	if p.URL != "https://github.com/me/tool.git" || p.Destination != filepath.Join(filepath.Dir(src), "aven", "projects", "tool") {
		t.Errorf("defaults %+v", p)
	}
}

// On another machine a clone runs through its link, and a daemon without
// find_repositories says it needs an update.
func TestProjectActionsOnRemote(t *testing.T) {
	h, rec := newActionHarness(t, t.TempDir(), "")
	r, _ := h.liveRun(t)
	if text, isErr := h.tool(t, r, "add_project", `{"machine":"buildbox","paths":["/home/u/x"]}`); !isErr || !strings.Contains(text, "too old to look up repositories") {
		t.Errorf("old daemon: %s", text)
	}
	out := h.propose(t, r, "clone_project", `{"machine":"buildbox","url":"git@github.com:me/tool.git"}`)
	if len(rec.ran()) != 0 {
		t.Fatalf("proposal ran %v", rec.ran())
	}
	a := h.resolve(out.ActionID, true).GetAssistantAction()
	if a.GetStatus() != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE || !strings.Contains(a.ResultJson, "aven://project/prj_c?machine=mch_1") {
		t.Errorf("run: %v", a)
	}
	if c := rec.ran()[0].GetCloneProject(); c.GetUrl() != "git@github.com:me/tool.git" || c.GetParentDir() != "/home/u/src" || c.GetName() != "tool" {
		t.Errorf("cloned %v", c)
	}
	seen := false
	for _, e := range rec.actionEvents() {
		seen = seen || e.Progress.GetLabel() == "Receiving objects" && e.Progress.GetPercent() == 40
	}
	if !seen {
		t.Error("remote progress not published")
	}
	out = h.propose(t, r, "clone_project", `{"machine":"buildbox","url":"me/private"}`)
	if a := h.resolve(out.ActionID, true).GetAssistantAction(); a.GetStatus() != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_FAILED || a.Error != "Permission denied (publickey)" {
		t.Errorf("failed clone: %v", a)
	}
}

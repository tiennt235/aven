package projects

import (
	"os"
	"path/filepath"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func TestFindRepositoriesHandler(t *testing.T) {
	home := canonical(t.TempDir())
	f := newFixture(t, Options{HomeDir: home})
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	find := func(path string, depth, limit uint32) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_FindRepositories{FindRepositories: &avenv1.FindRepositoriesRequest{Path: path, Depth: depth, Limit: limit}}})
	}
	for _, d := range []string{"a", "group/b", "group/deep/c", ".hidden/d", "node_modules/e", "a/vendor/f"} {
		dir := filepath.Join(home, filepath.FromSlash(d))
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		run(t, dir, "init", "-q")
	}
	os.MkdirAll(filepath.Join(home, "stray", ".git"), 0o755)
	added := f.add(t, filepath.Join(home, "a"))

	paths := func(l *avenv1.RepositoryList) (out []string) {
		for _, r := range l.GetRepositories() {
			rel, _ := filepath.Rel(home, r.Path)
			out = append(out, filepath.ToSlash(rel))
		}
		return
	}
	eq := func(what string, got []string, want ...string) {
		t.Helper()
		if len(got) != len(want) {
			t.Errorf("%s: %v, want %v", what, got, want)
			return
		}
		for i := range got {
			if got[i] != want[i] {
				t.Errorf("%s: %v, want %v", what, got, want)
			}
		}
	}
	l := find("~", 2, 0).GetRepositoryList()
	eq("depth 2", paths(l), "a", "group/b")
	if l.GetPath() != home || l.Containing != nil || l.Truncated || l.Repositories[0].ProjectId != added.Id {
		t.Errorf("list %v", l)
	}
	// Deeper than 2 is 2.
	eq("depth 9", paths(find(home, 9, 0).GetRepositoryList()), "a", "group/b")
	eq("depth 1", paths(find(home, 1, 0).GetRepositoryList()), "a")
	if l := find(home, 2, 1).GetRepositoryList(); len(l.Repositories) != 1 || !l.Truncated {
		t.Errorf("limit 1: %v", l)
	}
	sub := filepath.Join(home, "a", "vendor")
	l = find(sub, 0, 0).GetRepositoryList()
	if l.GetContaining().GetRoot() != filepath.Join(home, "a") || l.Containing.Path != sub || l.Containing.ProjectId != added.Id || len(l.Repositories) != 0 {
		t.Errorf("containing: %v", l)
	}
	for _, bad := range []string{"", "rel", filepath.Join(home, "missing")} {
		if e := find(bad, 1, 0).GetError(); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("find %q: %v", bad, e)
		}
	}
}

func TestWithoutCredentials(t *testing.T) {
	for in, want := range map[string]string{
		"https://tok@github.com/a/b.git":  "https://github.com/a/b.git",
		"https://u:p@example.com/a/b.git": "https://example.com/a/b.git",
		"https://github.com/a/b.git":      "https://github.com/a/b.git",
		"git@github.com:a/b.git":          "git@github.com:a/b.git",
		"ssh://git@github.com/a/b.git":    "ssh://git@github.com/a/b.git",
		"":                                "",
	} {
		if got := withoutCredentials(in); got != want {
			t.Errorf("withoutCredentials(%q) = %q, want %q", in, got, want)
		}
	}
}

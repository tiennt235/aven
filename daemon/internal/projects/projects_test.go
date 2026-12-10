package projects

import (
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// TestMain isolates git from the machine's config so tests behave the same
// everywhere. The daemon's git commands inherit this environment.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "aven-gitcfg")
	if err != nil {
		panic(err)
	}
	empty := filepath.Join(dir, "gitconfig")
	if err := os.WriteFile(empty, nil, 0o644); err != nil {
		panic(err)
	}
	for k, v := range map[string]string{
		"GIT_CONFIG_GLOBAL":   empty,
		"GIT_CONFIG_NOSYSTEM": "1",
		"GIT_AUTHOR_NAME":     "Test",
		"GIT_AUTHOR_EMAIL":    "test@example.com",
		"GIT_COMMITTER_NAME":  "Test",
		"GIT_COMMITTER_EMAIL": "test@example.com",
	} {
		os.Setenv(k, v)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

func run(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// newRepo makes a repo named name with one commit on main.
func newRepo(t *testing.T, name string) string {
	t.Helper()
	dir := filepath.Join(canonical(t.TempDir()), name)
	run(t, filepath.Dir(dir), "-c", "init.defaultBranch=main", "init", "-q", dir)
	write(t, filepath.Join(dir, "README.md"), "hello\n")
	run(t, dir, "add", ".")
	run(t, dir, "commit", "-q", "-m", "init")
	return dir
}

func write(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
}

type fixture struct {
	svc  *Service
	bus  *events.Bus
	root string // worktree root
}

func newFixture(t *testing.T, opts Options) *fixture {
	t.Helper()
	bus := events.New()
	if opts.WorktreeRoot == "" {
		opts.WorktreeRoot = filepath.Join(canonical(t.TempDir()), "workspaces")
	}
	svc, err := New(context.Background(), store.OpenTest(t), bus, opts)
	if err != nil {
		t.Fatal(err)
	}
	return &fixture{svc: svc, bus: bus, root: opts.WorktreeRoot}
}

func (f *fixture) add(t *testing.T, path string) *avenv1.Project {
	t.Helper()
	p, err := f.svc.AddProject(context.Background(), &avenv1.AddProjectRequest{Path: path})
	if err != nil {
		t.Fatal(err)
	}
	return p
}

func (f *fixture) list(t *testing.T, projectID string) []*avenv1.Worktree {
	t.Helper()
	list, err := f.svc.ListWorktrees(context.Background(), &avenv1.ListWorktreesRequest{ProjectId: projectID})
	if err != nil {
		t.Fatal(err)
	}
	return list
}

func (f *fixture) create(t *testing.T, req *avenv1.CreateWorktreeRequest) *avenv1.Worktree {
	t.Helper()
	wt, err := f.svc.CreateWorktree(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	return wt
}

func byPath(list []*avenv1.Worktree, path string) *avenv1.Worktree {
	for _, wt := range list {
		if wt.Path == canonical(path) {
			return wt
		}
	}
	return nil
}

func wantCode(t *testing.T, err error, code avenv1.ErrorCode, substr string) {
	t.Helper()
	var re *rpc.Error
	if !errors.As(err, &re) || re.Code != code {
		t.Fatalf("want %v error, got %v", code, err)
	}
	if !strings.Contains(re.Message, substr) {
		t.Fatalf("error %q does not mention %q", re.Message, substr)
	}
}

func TestAddProject(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t, Options{})
	repo := newRepo(t, "myrepo")

	p := f.add(t, repo)
	if p.Name != "myrepo" || p.Path != repo || p.DefaultBaseBranch != "main" || p.Id == "" || p.CreatedAtUnixMs == 0 {
		t.Fatalf("unexpected project: %v", p)
	}

	// Same repo from a subdirectory: idempotent.
	write(t, filepath.Join(repo, "sub", "x.txt"), "x")
	again, err := f.svc.AddProject(ctx, &avenv1.AddProjectRequest{Path: filepath.Join(repo, "sub"), Name: "other"})
	if err != nil {
		t.Fatal(err)
	}
	if again.Id != p.Id || again.Name != "myrepo" {
		t.Fatalf("re-add returned %v, want %v", again, p)
	}

	// From inside a linked worktree: resolves to the main checkout.
	linked := filepath.Join(canonical(t.TempDir()), "linked")
	run(t, repo, "worktree", "add", "-q", "-b", "side", linked)
	fromLinked, err := f.svc.AddProject(ctx, &avenv1.AddProjectRequest{Path: linked})
	if err != nil {
		t.Fatal(err)
	}
	if fromLinked.Id != p.Id {
		t.Fatalf("add from linked worktree gave %v, want project %s", fromLinked, p.Id)
	}

	list, err := f.svc.ListProjects(ctx)
	if err != nil || len(list) != 1 {
		t.Fatalf("list: %v %v", list, err)
	}

	// Not a repo.
	_, err = f.svc.AddProject(ctx, &avenv1.AddProjectRequest{Path: canonical(t.TempDir())})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "not inside a git repository")
	_, err = f.svc.AddProject(ctx, &avenv1.AddProjectRequest{Path: filepath.Join(repo, "missing")})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "not a directory")
}

func TestDefaultBaseBranch(t *testing.T) {
	f := newFixture(t, Options{})

	// Current branch of the main checkout.
	repo := newRepo(t, "dev")
	run(t, repo, "checkout", "-q", "-b", "develop")
	if p := f.add(t, repo); p.DefaultBaseBranch != "develop" {
		t.Fatalf("base = %q, want develop", p.DefaultBaseBranch)
	}

	// origin/HEAD wins over the current branch.
	upstream := newRepo(t, "upstream")
	run(t, upstream, "branch", "-q", "-m", "main", "trunk")
	clone := filepath.Join(canonical(t.TempDir()), "clone")
	run(t, filepath.Dir(clone), "clone", "-q", upstream, clone)
	run(t, clone, "checkout", "-q", "-b", "feature")
	if p := f.add(t, clone); p.DefaultBaseBranch != "trunk" {
		t.Fatalf("base = %q, want trunk", p.DefaultBaseBranch)
	}

	// Detached HEAD and no origin: "main".
	detached := newRepo(t, "detached")
	run(t, detached, "checkout", "-q", "--detach")
	run(t, detached, "branch", "-q", "-m", "main", "other")
	if p := f.add(t, detached); p.DefaultBaseBranch != "main" {
		t.Fatalf("base = %q, want main", p.DefaultBaseBranch)
	}
}

func TestListWorktreesDirtyAndExternal(t *testing.T) {
	f := newFixture(t, Options{})
	repo := newRepo(t, "app")
	p := f.add(t, repo)

	list := f.list(t, p.Id)
	if len(list) != 1 || !list[0].IsMain || list[0].Branch != "main" || list[0].Dirty || len(list[0].HeadSha) != 40 || list[0].ProjectId != p.Id {
		t.Fatalf("unexpected list: %v", list)
	}
	mainID := list[0].Id

	// A worktree made outside Aven gets an id that stays stable.
	ext := filepath.Join(canonical(t.TempDir()), "ext")
	run(t, repo, "worktree", "add", "-q", "-b", "ext", ext)
	list = f.list(t, p.Id)
	extWT := byPath(list, ext)
	if len(list) != 2 || extWT == nil || extWT.IsMain || extWT.Branch != "ext" {
		t.Fatalf("unexpected list: %v", list)
	}
	if byPath(list, repo).Id != mainID {
		t.Fatal("main checkout id changed")
	}

	// Untracked file in ext, tracked change in main.
	write(t, filepath.Join(ext, "new.txt"), "x")
	write(t, filepath.Join(repo, "README.md"), "changed\n")
	list = f.list(t, p.Id)
	if got := byPath(list, ext); got.Id != extWT.Id || !got.Dirty {
		t.Fatalf("ext: %v (want id %s, dirty)", got, extWT.Id)
	}
	if !byPath(list, repo).Dirty {
		t.Fatal("main should be dirty")
	}
	if path, err := f.svc.WorktreePath(context.Background(), extWT.Id); err != nil || path != ext {
		t.Fatalf("WorktreePath = %q, %v", path, err)
	}

	// Detached worktree has no branch.
	det := filepath.Join(canonical(t.TempDir()), "det")
	run(t, repo, "worktree", "add", "-q", "--detach", det)
	if got := byPath(f.list(t, p.Id), det); got == nil || got.Branch != "" {
		t.Fatalf("detached: %v", got)
	}

	// Directory deleted by hand: skipped, and its path is no longer served.
	if err := os.RemoveAll(ext); err != nil {
		t.Fatal(err)
	}
	if got := byPath(f.list(t, p.Id), ext); got != nil {
		t.Fatalf("gone worktree still listed: %v", got)
	}
	if _, err := f.svc.WorktreePath(context.Background(), extWT.Id); !errors.Is(err, ErrNotFound) {
		t.Fatalf("WorktreePath of gone worktree: %v", err)
	}

	// All projects.
	other := f.add(t, newRepo(t, "other"))
	all := f.list(t, "")
	if len(all) != 3 || all[2].ProjectId != other.Id {
		t.Fatalf("all: %v", all)
	}

	_, err := f.svc.ListWorktrees(context.Background(), &avenv1.ListWorktreesRequest{ProjectId: "prj_nope"})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "prj_nope")
	if _, err := f.svc.WorktreePath(context.Background(), "wt_nope"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("WorktreePath unknown: %v", err)
	}
}

func TestCreateWorktree(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t, Options{})
	repo := newRepo(t, "app")
	p := f.add(t, repo)

	// New branch from the default base.
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "fix-login"})
	wantPath := filepath.Join(f.root, "app", "fix-login")
	if wt.Path != wantPath || wt.Branch != "fix-login" || wt.IsMain || wt.Dirty || wt.Id == "" {
		t.Fatalf("unexpected worktree: %v", wt)
	}
	if head := run(t, repo, "rev-parse", "main"); wt.HeadSha != head {
		t.Fatalf("head %s, want %s", wt.HeadSha, head)
	}
	if got := byPath(f.list(t, p.Id), wantPath); got == nil || got.Id != wt.Id {
		t.Fatalf("list after create: %v", got)
	}

	// Explicit branch and base ref.
	run(t, repo, "branch", "-q", "base2")
	write(t, filepath.Join(repo, "b.txt"), "b")
	run(t, repo, "add", ".")
	run(t, repo, "commit", "-q", "-m", "second")
	wt2 := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "x", Branch: "feat/x", BaseRef: "base2"})
	if wt2.Branch != "feat/x" || wt2.HeadSha != run(t, repo, "rev-parse", "base2") {
		t.Fatalf("unexpected worktree: %v", wt2)
	}

	// Existing branch is checked out, not recreated.
	run(t, repo, "branch", "-q", "existing", "base2")
	wt3 := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "existing", BaseRef: "main"})
	if wt3.Branch != "existing" || wt3.HeadSha != run(t, repo, "rev-parse", "base2") {
		t.Fatalf("existing branch: %v", wt3)
	}

	for _, name := range []string{"", "-x", ".hidden", "a/b", "a b", "../up"} {
		_, err := f.svc.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: name})
		wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "worktree name")
	}
	_, err := f.svc.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "ok", Branch: "bad..branch"})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "invalid branch name")

	// Existing path.
	if err := os.MkdirAll(filepath.Join(f.root, "app", "taken"), 0o755); err != nil {
		t.Fatal(err)
	}
	_, err = f.svc.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "taken"})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "already exists")

	_, err = f.svc.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "nobase", BaseRef: "no-such-ref"})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "no-such-ref")

	// Branch already checked out elsewhere: git refuses, and says why.
	_, err = f.svc.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "again", Branch: "fix-login"})
	var ge *gitError
	if !errors.As(err, &ge) || !strings.Contains(err.Error(), "git worktree add") || ge.stderr == "" || !strings.Contains(err.Error(), ge.stderr) {
		t.Fatalf("want git error with stderr, got %v", err)
	}

	_, err = f.svc.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{ProjectId: "prj_nope", Name: "n"})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "prj_nope")
}

func TestCreateWorktreeFromRemoteBase(t *testing.T) {
	f := newFixture(t, Options{})
	upstream := newRepo(t, "upstream")
	clone := filepath.Join(canonical(t.TempDir()), "clone")
	run(t, filepath.Dir(clone), "clone", "-q", upstream, clone)
	// Only origin/main is left once the local main is gone.
	run(t, clone, "checkout", "-q", "-b", "work")
	run(t, clone, "branch", "-q", "-D", "main")
	p := f.add(t, clone)
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "topic"})
	if wt.HeadSha != run(t, clone, "rev-parse", "origin/main") {
		t.Fatalf("unexpected worktree: %v", wt)
	}
}

func TestRemoveWorktree(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t, Options{})
	repo := newRepo(t, "app")
	p := f.add(t, repo)
	main := f.list(t, p.Id)[0]

	err := f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: main.Id, Force: true})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "main checkout")

	// Clean worktree, keep branch.
	a := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a"})
	if err := f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: a.Id}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(a.Path); !os.IsNotExist(err) {
		t.Fatalf("directory still there: %v", err)
	}
	run(t, repo, "rev-parse", "--verify", "refs/heads/a")
	if len(f.list(t, p.Id)) != 1 {
		t.Fatal("worktree still listed")
	}
	err = f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: a.Id})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, a.Id)

	// Dirty: refused without force, removed with force.
	b := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "b"})
	write(t, filepath.Join(b.Path, "wip.txt"), "wip")
	err = f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: b.Id, DeleteBranch: true})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "uncommitted changes")
	if _, err := os.Stat(filepath.Join(b.Path, "wip.txt")); err != nil {
		t.Fatal("refused remove touched files")
	}
	if err := f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: b.Id, Force: true}); err != nil {
		t.Fatal(err)
	}

	// delete_branch on a merged branch.
	c := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "c"})
	if err := f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: c.Id, DeleteBranch: true}); err != nil {
		t.Fatal(err)
	}
	if out, _ := exec.Command("git", "-C", repo, "branch", "--list", "c").Output(); len(out) != 0 {
		t.Fatal("branch c not deleted")
	}

	// Unmerged branch: -d keeps it and says so; force deletes it.
	d := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "d"})
	write(t, filepath.Join(d.Path, "d.txt"), "d")
	run(t, d.Path, "add", ".")
	run(t, d.Path, "commit", "-q", "-m", "d")
	err = f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: d.Id, DeleteBranch: true})
	if err == nil || !strings.Contains(err.Error(), "branch d was kept") || !strings.Contains(err.Error(), "not fully merged") {
		t.Fatalf("want unmerged branch error, got %v", err)
	}
	e := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "e", Branch: "d"})
	if err := f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: e.Id, DeleteBranch: true, Force: true}); err != nil {
		t.Fatal(err)
	}
	if out, _ := exec.Command("git", "-C", repo, "branch", "--list", "d").Output(); len(out) != 0 {
		t.Fatal("branch d not deleted with force")
	}

	// Directory deleted by hand: remove forgets it.
	g := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "g"})
	if err := os.RemoveAll(g.Path); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: g.Id}); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(run(t, repo, "worktree", "list"), g.Path) {
		t.Fatal("git still lists the gone worktree")
	}
}

func TestRemoveProjectKeepsFiles(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t, Options{})
	repo := newRepo(t, "app")
	p := f.add(t, repo)
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a"})

	if err := f.svc.RemoveProject(ctx, &avenv1.RemoveProjectRequest{ProjectId: p.Id}); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{repo, wt.Path} {
		if _, err := os.Stat(filepath.Join(dir, "README.md")); err != nil {
			t.Fatalf("files deleted: %v", err)
		}
	}
	if list, _ := f.svc.ListProjects(ctx); len(list) != 0 {
		t.Fatalf("projects: %v", list)
	}
	if _, err := f.svc.WorktreePath(ctx, wt.Id); !errors.Is(err, ErrNotFound) {
		t.Fatalf("worktree id kept: %v", err)
	}
	err := f.svc.RemoveProject(ctx, &avenv1.RemoveProjectRequest{ProjectId: p.Id})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, p.Id)

	// Re-adding gives a new project; the worktree gets a new id.
	p2 := f.add(t, repo)
	if p2.Id == p.Id || byPath(f.list(t, p2.Id), wt.Path).Id == wt.Id {
		t.Fatal("ids reused after remove")
	}
}

func TestEvents(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	f := newFixture(t, Options{})
	ch := f.bus.Subscribe(ctx)
	next := func() *avenv1.Event {
		t.Helper()
		select {
		case e := <-ch:
			return e
		case <-time.After(5 * time.Second):
			t.Fatal("no event")
			return nil
		}
	}

	p := f.add(t, newRepo(t, "app"))
	if e := next(); e.GetProjectUpserted().GetId() != p.Id {
		t.Fatalf("event: %v", e)
	}
	f.add(t, p.Path) // idempotent: no event
	main := f.list(t, p.Id)[0]
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a"})
	if e := next(); e.GetWorktreeUpserted().GetId() != wt.Id {
		t.Fatalf("event: %v", e)
	}
	if err := f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: wt.Id}); err != nil {
		t.Fatal(err)
	}
	if e := next(); e.GetWorktreeRemoved() != wt.Id {
		t.Fatalf("event: %v", e)
	}
	if err := f.svc.RemoveProject(ctx, &avenv1.RemoveProjectRequest{ProjectId: p.Id}); err != nil {
		t.Fatal(err)
	}
	if e := next(); e.GetWorktreeRemoved() != main.Id {
		t.Fatalf("event: %v", e)
	}
	if e := next(); e.GetProjectRemoved() != p.Id {
		t.Fatalf("event: %v", e)
	}
	select {
	case e := <-ch:
		t.Fatalf("unexpected event: %v", e)
	default:
	}
}

func TestHandlers(t *testing.T) {
	f := newFixture(t, Options{})
	srv := rpc.NewTestServer(t)
	f.bus.Register(srv)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	repo := newRepo(t, "app")

	watch := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchEvents{WatchEvents: &avenv1.WatchEventsRequest{}}})

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddProject{AddProject: &avenv1.AddProjectRequest{Path: repo}}})
	p := r.GetProject()
	if p.GetPath() != repo {
		t.Fatalf("add_project: %v", r)
	}
	if e := c.Next(watch).GetEvent(); e.GetProjectUpserted().GetId() != p.Id {
		t.Fatalf("event: %v", e)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddProject{AddProject: &avenv1.AddProjectRequest{Path: canonical(t.TempDir())}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("add non-repo: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if len(r.GetProjectList().GetProjects()) != 1 {
		t.Fatalf("list_projects: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateWorktree{CreateWorktree: &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a"}}})
	wt := r.GetWorktree()
	if wt.GetBranch() != "a" {
		t.Fatalf("create_worktree: %v", r)
	}
	if e := c.Next(watch).GetEvent(); e.GetWorktreeUpserted().GetId() != wt.Id {
		t.Fatalf("event: %v", e)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListWorktrees{ListWorktrees: &avenv1.ListWorktreesRequest{}}})
	if len(r.GetWorktreeList().GetWorktrees()) != 2 {
		t.Fatalf("list_worktrees: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveWorktree{RemoveWorktree: &avenv1.RemoveWorktreeRequest{WorktreeId: wt.Id, DeleteBranch: true}}})
	if r.GetOk() == nil {
		t.Fatalf("remove_worktree: %v", r)
	}
	if e := c.Next(watch).GetEvent(); e.GetWorktreeRemoved() != wt.Id {
		t.Fatalf("event: %v", e)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveWorktree{RemoveWorktree: &avenv1.RemoveWorktreeRequest{WorktreeId: "wt_nope"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("remove unknown: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveProject{RemoveProject: &avenv1.RemoveProjectRequest{ProjectId: p.Id}}})
	if r.GetOk() == nil {
		t.Fatalf("remove_project: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListWorktrees{ListWorktrees: &avenv1.ListWorktreesRequest{ProjectId: p.Id}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("list removed project: %v", r)
	}

	// create_project: a new repository in the given folder.
	parent := canonical(t.TempDir())
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateProject{CreateProject: &avenv1.CreateProjectRequest{Name: "fresh", ParentDir: parent}}})
	if created := r.GetProject(); created.GetName() != "fresh" || created.GetPath() != filepath.Join(parent, "fresh") || created.GetDefaultBaseBranch() != "main" {
		t.Fatalf("create_project: %v", r)
	}
	upserted := func() *avenv1.Project {
		for {
			if p := c.Next(watch).GetEvent().GetProjectUpserted(); p != nil {
				return p
			}
		}
	}
	if e := upserted(); e.GetName() != "fresh" {
		t.Fatalf("event: %v", e)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateProject{CreateProject: &avenv1.CreateProjectRequest{Name: "fresh", ParentDir: parent}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS {
		t.Fatalf("create_project again: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateProject{CreateProject: &avenv1.CreateProjectRequest{Name: "a/b", ParentDir: parent}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("create_project a/b: %v", r)
	}
	// add_project with init_git: a plain folder becomes a repository.
	plain := canonical(t.TempDir())
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddProject{AddProject: &avenv1.AddProjectRequest{Path: plain, InitGit: true}}})
	if r.GetProject().GetPath() != plain {
		t.Fatalf("add_project init_git: %v", r)
	}
	if e := upserted(); e.GetPath() != plain {
		t.Fatalf("event: %v", e)
	}
}

func TestParseWorktreeList(t *testing.T) {
	out := "worktree /r\x00HEAD aaa\x00branch refs/heads/main\x00\x00" +
		"worktree /r/x\x00HEAD bbb\x00detached\x00locked reason\x00\x00" +
		"worktree /gone\x00HEAD ccc\x00branch refs/heads/feat/g\x00prunable gitdir file points to non-existent location\x00\x00"
	got := parseWorktreeList(out)
	want := []gitWorktree{
		{path: "/r", head: "aaa", branch: "main"},
		{path: "/r/x", head: "bbb"},
		{path: "/gone", head: "ccc", branch: "feat/g", prunable: true},
	}
	if len(got) != len(want) {
		t.Fatalf("got %+v", got)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("entry %d: got %+v, want %+v", i, got[i], want[i])
		}
	}
}

func TestWorktreeDirPerProject(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t, Options{})
	a := f.add(t, newRepo(t, "app"))
	b := f.add(t, newRepo(t, "app"))
	wa := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: a.Id, Name: "fix"})
	wb := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: b.Id, Name: "fix"})
	if wa.Path != filepath.Join(f.root, "app", "fix") {
		t.Fatalf("first project: %s", wa.Path)
	}
	bDir := "app-" + b.Id[len(b.Id)-6:]
	if wb.Path != filepath.Join(f.root, bDir, "fix") {
		t.Fatalf("second project: %s", wb.Path)
	}
	// Stable: later creates use the same directory.
	if wb2 := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: b.Id, Name: "two"}); filepath.Dir(wb2.Path) != filepath.Join(f.root, bDir) {
		t.Fatalf("second project moved: %s", wb2.Path)
	}

	// An explicit name taken by another project also gets the suffix.
	c, err := f.svc.AddProject(ctx, &avenv1.AddProjectRequest{Path: newRepo(t, "other"), Name: "app"})
	if err != nil {
		t.Fatal(err)
	}
	if wc := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: c.Id, Name: "fix"}); wc.Path != filepath.Join(f.root, "app-"+c.Id[len(c.Id)-6:], "fix") {
		t.Fatalf("named project: %s", wc.Path)
	}

	// Project a is removed but its worktree stays on disk: a different repo
	// named "app" must not move in, while re-adding a's repo reclaims it.
	for _, p := range []*avenv1.Project{a, b, c} {
		if err := f.svc.RemoveProject(ctx, &avenv1.RemoveProjectRequest{ProjectId: p.Id}); err != nil {
			t.Fatal(err)
		}
	}
	d := f.add(t, newRepo(t, "app"))
	if wd := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: d.Id, Name: "fix"}); wd.Path != filepath.Join(f.root, "app-"+d.Id[len(d.Id)-6:], "fix") {
		t.Fatalf("project over kept worktrees: %s", wd.Path)
	}
	if err := f.svc.RemoveProject(ctx, &avenv1.RemoveProjectRequest{ProjectId: d.Id}); err != nil {
		t.Fatal(err)
	}
	a2 := f.add(t, a.Path)
	if w := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: a2.Id, Name: "again"}); w.Path != filepath.Join(f.root, "app", "again") {
		t.Fatalf("re-added project: %s", w.Path)
	}
}

func TestWorktreeDirMigration(t *testing.T) {
	ctx := context.Background()
	db := store.OpenTest(t)
	// Database from before worktree_dir existed, with two "app" projects.
	if err := db.Migrate(ctx, "projects", schema[:2]); err != nil {
		t.Fatal(err)
	}
	for _, r := range [][]any{{"prj_old000aaaaaa", 1}, {"prj_new000bbbbbb", 2}} {
		if _, err := db.ExecContext(ctx, `INSERT INTO projects(id, name, path, default_base_branch, created_at) VALUES(?, 'app', ?, 'main', ?)`, r[0], "/r/"+r[0].(string), r[1]); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := New(ctx, db, events.New(), Options{}); err != nil {
		t.Fatal(err)
	}
	for id, want := range map[string]string{"prj_old000aaaaaa": "app", "prj_new000bbbbbb": "app-bbbbbb"} {
		var dir string
		if err := db.QueryRowContext(ctx, `SELECT worktree_dir FROM projects WHERE id = ?`, id).Scan(&dir); err != nil || dir != want {
			t.Fatalf("%s: dir %q (%v), want %q", id, dir, err, want)
		}
	}
}

package projects

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestValidProjectName(t *testing.T) {
	for name, ok := range map[string]bool{
		"app": true, "my-project": true, "aven desktop": true, "v1.2": true,
		"": false, ".": false, "..": false, "a/b": false, `a\b`: false, " lead": false, "trail ": false,
	} {
		if got := ValidProjectName(name) == ""; got != ok {
			t.Errorf("ValidProjectName(%q) ok = %v, want %v", name, got, ok)
		}
	}
}

func TestCreateProject(t *testing.T) {
	ctx := context.Background()
	home := canonical(t.TempDir())
	f := newFixture(t, Options{HomeDir: home})

	// Empty parent_dir: the projects_dir setting, created when missing.
	p, err := f.svc.CreateProject(ctx, &avenv1.CreateProjectRequest{Name: "my-project"})
	if err != nil {
		t.Fatal(err)
	}
	want := filepath.Join(home, "aven", "projects", "my-project")
	if p.Path != want || p.Name != "my-project" || p.DefaultBaseBranch != "main" || p.OriginUrl != "" {
		t.Fatalf("project: %v", p)
	}
	if b := run(t, want, "branch", "--show-current"); b != "main" {
		t.Fatalf("branch %q", b)
	}
	if n := run(t, want, "rev-list", "--count", "HEAD"); n != "1" {
		t.Fatalf("commits %q", n)
	}
	// Worktrees branch from the initial commit.
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "first"})
	if wt.Branch != "first" {
		t.Fatalf("worktree: %v", wt)
	}

	// Existing destination: refused, left alone.
	_, err = f.svc.CreateProject(ctx, &avenv1.CreateProjectRequest{Name: "my-project"})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS, "already exists")
	other := filepath.Join(home, "aven", "projects", "plain")
	write(t, filepath.Join(other, "notes.txt"), "x")
	_, err = f.svc.CreateProject(ctx, &avenv1.CreateProjectRequest{Name: "plain"})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS, "already exists")
	if _, err := os.Stat(filepath.Join(other, ".git")); err == nil {
		t.Fatal("existing folder was initialized")
	}

	// Bad names.
	for _, name := range []string{"", "a/b", "..", " x"} {
		_, err = f.svc.CreateProject(ctx, &avenv1.CreateProjectRequest{Name: name})
		wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "")
	}

	// An explicit parent with ~.
	p2, err := f.svc.CreateProject(ctx, &avenv1.CreateProjectRequest{Name: "two", ParentDir: "~/elsewhere"})
	if err != nil || p2.Path != filepath.Join(home, "elsewhere", "two") {
		t.Fatalf("create in ~/elsewhere: %v %v", p2, err)
	}
}

func TestCreateProjectWithoutIdentity(t *testing.T) {
	for _, k := range []string{"GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"} {
		old, had := os.LookupEnv(k)
		os.Unsetenv(k)
		if had {
			t.Cleanup(func() { os.Setenv(k, old) })
		}
	}
	f := newFixture(t, Options{})
	p, err := f.svc.CreateProject(context.Background(), &avenv1.CreateProjectRequest{Name: "anon", ParentDir: canonical(t.TempDir())})
	if err != nil {
		t.Fatal(err)
	}
	if a := run(t, p.Path, "log", "-1", "--format=%an <%ae>"); a != "Aven <aven@localhost>" {
		t.Fatalf("author %q", a)
	}
	// Nothing written to the repository's config.
	if out, _ := git(context.Background(), gitTimeout, p.Path, "config", "--get", "user.name"); out != "" {
		t.Fatalf("user.name written: %q", out)
	}
}

func TestAddProjectInitGit(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t, Options{})
	dir := canonical(t.TempDir())
	write(t, filepath.Join(dir, "main.go"), "package main\n")

	_, err := f.svc.AddProject(ctx, &avenv1.AddProjectRequest{Path: dir})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "not inside a git repository")

	p, err := f.svc.AddProject(ctx, &avenv1.AddProjectRequest{Path: dir, InitGit: true})
	if err != nil {
		t.Fatal(err)
	}
	if p.Path != dir || p.DefaultBaseBranch != "main" {
		t.Fatalf("project: %v", p)
	}
	// The empty commit leaves the user's files untracked.
	if st := run(t, dir, "status", "--porcelain"); st != "?? main.go" {
		t.Fatalf("status %q", st)
	}

	// Inside a repository init_git changes nothing.
	repo := newRepo(t, "r")
	write(t, filepath.Join(repo, "sub", "x"), "x")
	p2, err := f.svc.AddProject(ctx, &avenv1.AddProjectRequest{Path: filepath.Join(repo, "sub"), InitGit: true})
	if err != nil || p2.Path != repo {
		t.Fatalf("add sub with init_git: %v %v", p2, err)
	}
	if _, err := os.Stat(filepath.Join(repo, "sub", ".git")); err == nil {
		t.Fatal("init_git made a nested repository")
	}
}

func TestOriginURL(t *testing.T) {
	f := newFixture(t, Options{})
	repo := newRepo(t, "gh")
	run(t, repo, "remote", "add", "origin", "git@github.com:tiennt235/aven.git")
	p := f.add(t, repo)
	if p.OriginUrl != "git@github.com:tiennt235/aven.git" {
		t.Fatalf("origin %q", p.OriginUrl)
	}
	list, err := f.svc.ListProjects(context.Background())
	if err != nil || list[0].OriginUrl != p.OriginUrl {
		t.Fatalf("list: %v %v", list, err)
	}
}

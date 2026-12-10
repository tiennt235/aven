package projects

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// execSetup is a RunSetup that runs the command for real (no PTY) in the
// worktree, keeps its output, and reports its exit code.
type execSetup struct {
	mu    sync.Mutex
	calls []SetupCommand
	out   map[string]string // worktree id -> combined output
	// hold, when set, keeps every run from finishing until it is closed.
	hold chan struct{}
}

func (e *execSetup) run(_ context.Context, wt *avenv1.Worktree, cmd SetupCommand) (string, <-chan int, error) {
	e.mu.Lock()
	e.calls = append(e.calls, cmd)
	hold := e.hold
	e.mu.Unlock()
	done := make(chan int, 1)
	go func() {
		if hold != nil {
			<-hold
		}
		c := exec.Command(cmd.Argv[0], cmd.Argv[1:]...)
		c.Dir = wt.GetPath()
		c.Env = append(os.Environ(), cmd.Env...)
		out, _ := c.CombinedOutput()
		e.mu.Lock()
		if e.out == nil {
			e.out = map[string]string{}
		}
		e.out[wt.GetId()] = string(out)
		e.mu.Unlock()
		done <- c.ProcessState.ExitCode()
	}()
	return "ses_setup_" + wt.GetId(), done, nil
}

func (e *execSetup) count() int {
	e.mu.Lock()
	defer e.mu.Unlock()
	return len(e.calls)
}

func (e *execSetup) output(id string) string {
	e.mu.Lock()
	defer e.mu.Unlock()
	return e.out[id]
}

// waitSetup waits for the worktree's setup to end and returns its status.
func waitSetup(t *testing.T, f *fixture, wt *avenv1.Worktree) *avenv1.WorktreeSetup {
	t.Helper()
	if ch := f.svc.SetupWait(wt.Id); ch != nil {
		select {
		case st := <-ch:
			return st
		case <-time.After(20 * time.Second):
			t.Fatal("setup did not finish")
		}
	}
	return f.svc.setups.get(wt.Id)
}

func commitFile(t *testing.T, repo, rel, data string) {
	t.Helper()
	write(t, filepath.Join(repo, rel), data)
	run(t, repo, "add", ".")
	run(t, repo, "commit", "-q", "-m", "add "+rel)
}

func TestSetupNoneRepoAndRunSetupOff(t *testing.T) {
	ex := &execSetup{}
	f := newFixture(t, Options{RunSetup: ex.run})
	repo := newRepo(t, "app")
	p := f.add(t, repo)

	// No script anywhere: nothing runs, the worktree says so.
	a := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a", RunSetup: true})
	if a.GetSetup().GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_NONE || ex.count() != 0 {
		t.Fatalf("no script: setup %v, %d runs", a.GetSetup(), ex.count())
	}

	commitFile(t, repo, ".aven/setup.sh", "echo from-repo\n")
	// run_setup off (API and CLI callers): nothing runs, no status.
	b := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "b"})
	if b.GetSetup() != nil || ex.count() != 0 {
		t.Fatalf("run_setup off: setup %v, %d runs", b.GetSetup(), ex.count())
	}

	c := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "c", RunSetup: true})
	if c.GetSetup().GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_RUNNING ||
		c.GetSetup().GetSource() != avenv1.SetupSource_SETUP_SOURCE_REPO || c.GetSetup().GetSessionId() == "" {
		t.Fatalf("repo script: %v", c.GetSetup())
	}
	st := waitSetup(t, f, c)
	if st.GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_SUCCEEDED || st.GetExitCode() != 0 {
		t.Fatalf("final: %v", st)
	}
	if got := ex.output(c.Id); strings.TrimSpace(got) != "from-repo" {
		t.Fatalf("output %q", got)
	}
	// The list carries the final status.
	list := f.list(t, p.Id)
	i := slices.IndexFunc(list, func(w *avenv1.Worktree) bool { return w.Id == c.Id })
	if list[i].GetSetup().GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_SUCCEEDED {
		t.Fatalf("listed: %v", list[i].GetSetup())
	}
}

func TestSetupStoredScriptAndRepoWins(t *testing.T) {
	ctx := context.Background()
	ex := &execSetup{}
	f := newFixture(t, Options{RunSetup: ex.run})
	repo := newRepo(t, "app")
	p := f.add(t, repo)

	ps, err := f.svc.SetProjectSetupScript(ctx, &avenv1.SetProjectSetupScriptRequest{ProjectId: p.Id, Script: "echo stored\nexit 4\n"})
	if err != nil {
		t.Fatal(err)
	}
	if ps.GetSource() != avenv1.SetupSource_SETUP_SOURCE_STORED || ps.GetStoredScript() != "echo stored\nexit 4\n" {
		t.Fatalf("set: %v", ps)
	}
	// Returned on the project too.
	if got, _ := f.svc.project(ctx, p.Id); got.GetSetupScript() != "echo stored\nexit 4\n" {
		t.Fatalf("project: %v", got)
	}

	a := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a", RunSetup: true})
	if a.GetSetup().GetSource() != avenv1.SetupSource_SETUP_SOURCE_STORED {
		t.Fatalf("stored source: %v", a.GetSetup())
	}
	st := waitSetup(t, f, a)
	if st.GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_FAILED || st.GetExitCode() != 4 {
		t.Fatalf("stored final: %v", st)
	}
	if strings.TrimSpace(ex.output(a.Id)) != "stored" {
		t.Fatalf("stored output %q", ex.output(a.Id))
	}
	// The stored script is not written into the worktree.
	if _, err := os.Stat(filepath.Join(a.Path, ".aven")); !os.IsNotExist(err) {
		t.Fatalf(".aven in worktree: %v", err)
	}

	// A committed .aven/setup.sh wins over the stored one.
	commitFile(t, repo, ".aven/setup.sh", "echo repo\n")
	ps, err = f.svc.GetProjectSetup(ctx, &avenv1.GetProjectSetupRequest{ProjectId: p.Id})
	if err != nil {
		t.Fatal(err)
	}
	if ps.GetSource() != avenv1.SetupSource_SETUP_SOURCE_REPO || ps.GetRepoScript() != "echo repo\n" || ps.GetStoredScript() == "" {
		t.Fatalf("get with repo script: %v", ps)
	}
	b := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "b", RunSetup: true})
	waitSetup(t, f, b)
	if b.GetSetup().GetSource() != avenv1.SetupSource_SETUP_SOURCE_REPO || strings.TrimSpace(ex.output(b.Id)) != "repo" {
		t.Fatalf("repo wins: %v, output %q", b.GetSetup(), ex.output(b.Id))
	}

	// Blank clears it.
	ps, err = f.svc.SetProjectSetupScript(ctx, &avenv1.SetProjectSetupScriptRequest{ProjectId: p.Id, Script: "  \n"})
	if err != nil || ps.GetStoredScript() != "" {
		t.Fatalf("clear: %v, %v", ps, err)
	}
	_, err = f.svc.SetProjectSetupScript(ctx, &avenv1.SetProjectSetupScriptRequest{ProjectId: "prj_nope", Script: "x"})
	wantCode(t, err, avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "prj_nope")
}

func TestSetupEnvironment(t *testing.T) {
	ctx := context.Background()
	ex := &execSetup{}
	f := newFixture(t, Options{RunSetup: ex.run})
	repo := newRepo(t, "app")
	p := f.add(t, repo)
	script := `printf 'root=%s\nwt=%s\nname=%s\nbranch=%s\npwd=%s\n' "$AVEN_ROOT_PATH" "$AVEN_WORKTREE_PATH" "$AVEN_WORKTREE_NAME" "$AVEN_BRANCH" "$(pwd -P)"`
	if _, err := f.svc.SetProjectSetupScript(ctx, &avenv1.SetProjectSetupScriptRequest{ProjectId: p.Id, Script: script}); err != nil {
		t.Fatal(err)
	}
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "env-check", Branch: "feature/env", RunSetup: true})
	if st := waitSetup(t, f, wt); st.GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_SUCCEEDED {
		t.Fatalf("setup: %v", st)
	}
	want := strings.Join([]string{
		"root=" + repo,
		"wt=" + wt.Path,
		"name=env-check",
		"branch=feature/env",
		"pwd=" + wt.Path,
	}, "\n") + "\n"
	if got := ex.output(wt.Id); got != want {
		t.Fatalf("env:\n%s\nwant:\n%s", got, want)
	}
}

func TestSetupMarkers(t *testing.T) {
	ctx := context.Background()
	f := newFixture(t, Options{})
	repo := newRepo(t, "app")
	for _, m := range []string{"pnpm-lock.yaml", "go.mod", "pyproject.toml", "uv.lock", "Gemfile"} {
		write(t, filepath.Join(repo, m), "")
	}
	// A directory named like a marker is not one.
	if err := os.MkdirAll(filepath.Join(repo, "Cargo.toml"), 0o755); err != nil {
		t.Fatal(err)
	}
	p := f.add(t, repo)

	// .env not ignored: a committed or tracked-to-be .env is in every worktree.
	write(t, filepath.Join(repo, ".env"), "A=1\n")
	ps, err := f.svc.GetProjectSetup(ctx, &avenv1.GetProjectSetupRequest{ProjectId: p.Id})
	if err != nil {
		t.Fatal(err)
	}
	want := []string{"pnpm-lock.yaml", "go.mod", "pyproject.toml", "uv.lock", "Gemfile"}
	if !slices.Equal(ps.GetMarkers(), want) || ps.GetSource() != avenv1.SetupSource_SETUP_SOURCE_NONE {
		t.Fatalf("markers %v (source %v), want %v", ps.GetMarkers(), ps.GetSource(), want)
	}
	write(t, filepath.Join(repo, ".gitignore"), ".env\n")
	ps, _ = f.svc.GetProjectSetup(ctx, &avenv1.GetProjectSetupRequest{ProjectId: p.Id})
	if !slices.Equal(ps.GetMarkers(), append(want, ".env")) {
		t.Fatalf("ignored .env: %v", ps.GetMarkers())
	}
}

func TestSetupWaitAndRemove(t *testing.T) {
	ctx := context.Background()
	ex := &execSetup{hold: make(chan struct{})}
	f := newFixture(t, Options{RunSetup: ex.run})
	repo := newRepo(t, "app")
	commitFile(t, repo, ".aven/setup.sh", "exit 0\n")
	p := f.add(t, repo)

	a := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a", RunSetup: true})
	ch := f.svc.SetupWait(a.Id)
	if ch == nil {
		t.Fatal("no wait while running")
	}
	if f.svc.SetupWait("wt_other") != nil {
		t.Fatal("wait for a worktree without setup")
	}
	// Removing the worktree ends the wait as failed.
	if err := f.svc.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: a.Id, Force: true}); err != nil {
		t.Fatal(err)
	}
	select {
	case st := <-ch:
		if st.GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_FAILED {
			t.Fatalf("after remove: %v", st)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("wait not ended by remove")
	}
	close(ex.hold)
}

func TestSetupHandlers(t *testing.T) {
	f := newFixture(t, Options{})
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	repo := newRepo(t, "app")
	write(t, filepath.Join(repo, "go.mod"), "module x\n")
	p := f.add(t, repo)

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetProjectSetup{GetProjectSetup: &avenv1.GetProjectSetupRequest{ProjectId: p.Id}}})
	if ps := r.GetProjectSetup(); ps.GetSource() != avenv1.SetupSource_SETUP_SOURCE_NONE || !slices.Equal(ps.GetMarkers(), []string{"go.mod"}) {
		t.Fatalf("get_project_setup: %v", r)
	}
	// Subscribed on the bus before the call, so the event cannot be missed.
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	events := f.bus.Subscribe(ctx)
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetProjectSetupScript{SetProjectSetupScript: &avenv1.SetProjectSetupScriptRequest{ProjectId: p.Id, Script: "go mod download\n"}}})
	if ps := r.GetProjectSetup(); ps.GetSource() != avenv1.SetupSource_SETUP_SOURCE_STORED || ps.GetStoredScript() != "go mod download\n" {
		t.Fatalf("set_project_setup_script: %v", r)
	}
	for {
		e, ok := <-events
		if !ok {
			t.Fatal("no project_upserted event")
		}
		if pu := e.GetProjectUpserted(); pu != nil {
			if pu.GetSetupScript() != "go mod download\n" {
				t.Fatalf("project_upserted: %v", pu)
			}
			break
		}
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetProjectSetup{GetProjectSetup: &avenv1.GetProjectSetupRequest{ProjectId: "prj_nope"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown project: %v", r)
	}
}

// A hand-off carries setup runs over: a running one is followed through
// its carried-over session; one whose session is unknown counts as failed.
func TestSetupHandoff(t *testing.T) {
	ex := &execSetup{hold: make(chan struct{})}
	f := newFixture(t, Options{RunSetup: ex.run})
	repo := newRepo(t, "app")
	commitFile(t, repo, ".aven/setup.sh", "exit 0\n")
	p := f.add(t, repo)
	a := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a", RunSetup: true})
	b := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "b", RunSetup: true})
	runs := f.svc.HandoffSetups()
	close(ex.hold)

	g := newFixture(t, Options{})
	done := make(chan int, 1)
	lost := g.svc.ResumeSetups(runs, func(sessionID string) <-chan int {
		if sessionID == "ses_setup_"+a.Id {
			return done
		}
		return nil
	})
	if len(lost) != 1 || !strings.Contains(lost[0], b.Id) {
		t.Fatalf("lost %v", lost)
	}
	if st := g.svc.setups.get(b.Id); st.GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_FAILED {
		t.Fatalf("b: %v", st)
	}
	wait := g.svc.SetupWait(a.Id)
	if wait == nil {
		t.Fatal("a is not running after the hand-off")
	}
	done <- 0
	select {
	case st := <-wait:
		if st.GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_SUCCEEDED {
			t.Fatalf("a: %v", st)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("a's end not seen")
	}
}

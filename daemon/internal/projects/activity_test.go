package projects

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// fakeActivity drives an activity with a fake clock and timers.
type fakeActivity struct {
	*activity
	mu      sync.Mutex
	clock   time.Time
	timers  []fakeTimer
	flushes chan activityMark
}

type fakeTimer struct {
	d       time.Duration
	f       func()
	stopped *bool
}

func newFakeActivity() *fakeActivity {
	fa := &fakeActivity{clock: time.Unix(1_700_000_000, 0), flushes: make(chan activityMark, 16)}
	fa.activity = newActivity(func(_ string, m activityMark) { fa.flushes <- m })
	fa.now = func() time.Time { fa.mu.Lock(); defer fa.mu.Unlock(); return fa.clock }
	fa.after = func(d time.Duration, f func()) func() bool {
		fa.mu.Lock()
		defer fa.mu.Unlock()
		stopped := false
		fa.timers = append(fa.timers, fakeTimer{d, f, &stopped})
		return func() bool { stopped = true; return true }
	}
	return fa
}

func (fa *fakeActivity) advance(d time.Duration) {
	fa.mu.Lock()
	fa.clock = fa.clock.Add(d)
	fa.mu.Unlock()
}

// fire runs the oldest pending timer and returns its delay.
func (fa *fakeActivity) fire(t *testing.T) time.Duration {
	t.Helper()
	fa.mu.Lock()
	if len(fa.timers) == 0 {
		fa.mu.Unlock()
		t.Fatal("no timer scheduled")
	}
	tm := fa.timers[0]
	fa.timers = fa.timers[1:]
	fa.mu.Unlock()
	if !*tm.stopped {
		tm.f()
	}
	return tm.d
}

func (fa *fakeActivity) pendingTimers() int {
	fa.mu.Lock()
	defer fa.mu.Unlock()
	return len(fa.timers)
}

func (fa *fakeActivity) wantFlush(t *testing.T, at time.Time, kind ActivityKind) {
	t.Helper()
	select {
	case m := <-fa.flushes:
		if m.at != at.UnixMilli() || m.kind != kind {
			t.Fatalf("flush = %+v, want at %d kind %v", m, at.UnixMilli(), kind)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no flush")
	}
}

func (fa *fakeActivity) wantNoFlush(t *testing.T) {
	t.Helper()
	select {
	case m := <-fa.flushes:
		t.Fatalf("unexpected flush %+v", m)
	case <-time.After(50 * time.Millisecond):
	}
}

// waitIdle waits until the in-flight flush of id has finished.
func (fa *fakeActivity) waitIdle(t *testing.T, id string) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		fa.activity.mu.Lock()
		e := fa.entries[id]
		busy := e != nil && e.pending && e.stop == nil
		fa.activity.mu.Unlock()
		if !busy {
			return
		}
		time.Sleep(time.Millisecond)
	}
	t.Fatal("flush still running")
}

func TestActivityThrottle(t *testing.T) {
	fa := newFakeActivity()

	// First activity goes out at once.
	t0 := fa.now()
	fa.touch("wt1", ActivityTerminal, t0)
	fa.wantFlush(t, t0, ActivityTerminal)
	fa.waitIdle(t, "wt1")

	// A burst within the interval is held: one timer for the rest of the
	// 30 s, then a single flush with the latest mark.
	fa.advance(10 * time.Second)
	fa.touch("wt1", ActivityTerminal, fa.now())
	fa.advance(time.Second)
	t1 := fa.now()
	fa.touch("wt1", ActivityAgent, t1)
	fa.wantNoFlush(t)
	if n := fa.pendingTimers(); n != 1 {
		t.Fatalf("timers = %d, want 1", n)
	}
	if d := fa.fire(t); d != 20*time.Second {
		t.Fatalf("timer delay = %v, want 20s", d)
	}
	fa.wantFlush(t, t1, ActivityAgent)
	fa.waitIdle(t, "wt1")

	// Older activity never replaces newer.
	fa.touch("wt1", ActivityFiles, t0)
	fa.wantNoFlush(t)
	if n := fa.pendingTimers(); n != 0 {
		t.Fatalf("timers = %d, want 0", n)
	}

	// Crossing from idle (> 1 min quiet) is sent at once.
	fa.advance(2 * time.Minute)
	t2 := fa.now()
	fa.touch("wt1", ActivityFiles, t2)
	fa.wantFlush(t, t2, ActivityFiles)
	fa.waitIdle(t, "wt1")

	// Other worktrees are throttled on their own.
	fa.touch("wt2", ActivityTerminal, t2)
	fa.wantFlush(t, t2, ActivityTerminal)

	// Close returns marks not yet flushed and stops timers.
	fa.waitIdle(t, "wt2")
	fa.advance(time.Second)
	t3 := fa.now()
	fa.touch("wt1", ActivityTerminal, t3)
	left := fa.close()
	if m := left["wt1"]; m.at != t3.UnixMilli() || len(left) != 1 {
		t.Fatalf("close = %+v", left)
	}
	fa.fire(t) // stopped: no flush
	fa.wantNoFlush(t)
}

func commitAt(t *testing.T, dir string, when time.Time) {
	t.Helper()
	write(t, filepath.Join(dir, "f.txt"), when.String())
	run(t, dir, "add", ".")
	cmd := exec.Command("git", "-C", dir, "commit", "-q", "-m", "c")
	date := when.Format(time.RFC3339)
	cmd.Env = append(os.Environ(), "GIT_COMMITTER_DATE="+date, "GIT_AUTHOR_DATE="+date)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("commit: %v\n%s", err, out)
	}
}

func TestWorktreeLastActivity(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	f := newFixture(t, Options{})
	p := f.add(t, newRepo(t, "app"))
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a"})

	// HEAD commit time (committer date) when nothing else happened.
	when := time.Date(2024, 3, 1, 12, 0, 0, 0, time.UTC)
	commitAt(t, wt.Path, when)
	got := byPath(f.list(t, p.Id), wt.Path)
	if got.LastActivityUnixMs != when.UnixMilli() || got.LastActivityKind != ActivityCommit {
		t.Fatalf("after commit: %d %v", got.LastActivityUnixMs, got.LastActivityKind)
	}

	ch := f.bus.Subscribe(ctx)
	// Terminal activity is newer than the commit, and is published.
	before := time.Now().UnixMilli()
	f.svc.TouchWorktree(wt.Id, ActivityTerminal)
	select {
	case e := <-ch:
		up := e.GetWorktreeUpserted()
		if up.GetId() != wt.Id || up.GetLastActivityKind() != ActivityTerminal || up.GetLastActivityUnixMs() < before {
			t.Fatalf("event: %v", e)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no worktree_upserted for activity")
	}

	// File changes map to the worktree holding the path; .git is ignored,
	// and the linked worktree wins over the main checkout around it.
	f.svc.TouchPath(filepath.Join(p.Path, ".git", "index"))
	f.svc.TouchPath(filepath.Join(t.TempDir(), "elsewhere.txt"))
	if id := f.svc.worktreeIDFor(filepath.Join(wt.Path, "src", "x.go")); id != wt.Id {
		t.Fatalf("worktreeIDFor = %q, want %q", id, wt.Id)
	}
	main := f.list(t, p.Id)[0]
	if id := f.svc.worktreeIDFor(filepath.Join(main.Path, "README.md")); id != main.Id {
		t.Fatalf("worktreeIDFor(main) = %q, want %q", id, main.Id)
	}
	if got := byPath(f.list(t, p.Id), p.Path); got.LastActivityKind == ActivityFiles {
		t.Fatalf(".git change counted: %v", got)
	}
	time.Sleep(2 * time.Millisecond)
	f.svc.TouchPath(filepath.Join(wt.Path, "f.txt"))
	if got := byPath(f.list(t, p.Id), wt.Path); got.LastActivityKind != ActivityFiles {
		t.Fatalf("after file change: %v", got.LastActivityKind)
	}
}

func TestActivityFromAgents(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	f := newFixture(t, Options{})
	p := f.add(t, newRepo(t, "app"))
	wt := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: "a"})
	go f.svc.RunActivity(ctx)
	time.Sleep(20 * time.Millisecond) // let RunActivity subscribe

	at := time.Now().Add(time.Hour) // newer than anything else
	agent := func(status avenv1.AgentStatus, ms int64, restart bool) {
		f.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentUpserted{AgentUpserted: &avenv1.Agent{
			Id: "ag1", WorktreeId: wt.Id, Status: status, UpdatedAtUnixMs: ms, EndedByRestart: restart,
		}}})
	}
	wait := func(want int64) {
		t.Helper()
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if m, _ := f.svc.activity.get(wt.Id); m.at == want && m.kind == ActivityAgent {
				return
			}
			time.Sleep(5 * time.Millisecond)
		}
		m, _ := f.svc.activity.get(wt.Id)
		t.Fatalf("activity = %+v, want agent at %d", m, want)
	}
	agent(avenv1.AgentStatus_AGENT_STATUS_WORKING, at.UnixMilli(), false)
	wait(at.UnixMilli())
	// Same status again: not a status update.
	agent(avenv1.AgentStatus_AGENT_STATUS_WORKING, at.Add(time.Minute).UnixMilli(), false)
	// Restart bookkeeping is not activity.
	agent(avenv1.AgentStatus_AGENT_STATUS_DONE, at.Add(2*time.Minute).UnixMilli(), true)
	// A real change is.
	agent(avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, at.Add(3*time.Minute).UnixMilli(), false)
	wait(at.Add(3 * time.Minute).UnixMilli())
}

func TestActivityPersists(t *testing.T) {
	path := filepath.Join(t.TempDir(), "aven.db")
	open := func() (*store.DB, *Service) {
		db, err := store.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := New(context.Background(), db, events.New(), Options{WorktreeRoot: filepath.Join(filepath.Dir(path), "wt")})
		if err != nil {
			t.Fatal(err)
		}
		return db, svc
	}
	db, svc := open()
	p, err := svc.AddProject(context.Background(), &avenv1.AddProjectRequest{Path: newRepo(t, "app")})
	if err != nil {
		t.Fatal(err)
	}
	list, err := svc.ListWorktrees(context.Background(), &avenv1.ListWorktreesRequest{ProjectId: p.Id})
	if err != nil {
		t.Fatal(err)
	}
	id := list[0].Id
	// Two marks: the first flushes at once, the second waits for the
	// throttle and is saved by Close.
	svc.TouchWorktree(id, ActivityTerminal)
	time.Sleep(20 * time.Millisecond)
	last := time.Now().Add(time.Hour)
	svc.activity.touch(id, ActivityAgent, last)
	svc.Close()
	db.Close()

	db, svc = open()
	defer db.Close()
	list, err = svc.ListWorktrees(context.Background(), &avenv1.ListWorktreesRequest{ProjectId: p.Id})
	if err != nil {
		t.Fatal(err)
	}
	if got := list[0]; got.LastActivityUnixMs != last.UnixMilli() || got.LastActivityKind != ActivityAgent {
		t.Fatalf("after restart: %d %v, want %d agent", got.LastActivityUnixMs, got.LastActivityKind, last.UnixMilli())
	}
}

//go:build !windows

package sessions

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func TestEchoOutputAndEnv(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "sh", "-c", `echo "hello $AVEN_SESSION_ID $TERM $COLORTERM"`)
	outs := drain(t, watch(t, m, s.Id, 0))
	want := fmt.Sprintf("hello %s xterm-256color truecolor", s.Id)
	if got := string(data(outs)); !strings.Contains(got, want) {
		t.Fatalf("output %q, want %q", got, want)
	}
	if e := exit(t, outs); e.ExitCode != 0 {
		t.Fatalf("exit code %d", e.ExitCode)
	}
	got, err := m.Get(s.Id)
	if err != nil {
		t.Fatal(err)
	}
	if got.State != avenv1.SessionState_SESSION_STATE_EXITED || got.Pid == 0 || got.Cols != 80 || got.Rows != 24 {
		t.Fatalf("session %+v", got)
	}
}

func TestExitCode(t *testing.T) {
	m, _ := newManager(t, nil)
	for _, tc := range []struct {
		script string
		code   int
	}{
		{"exit 7", 7},
		{"kill -TERM $$", 128 + 15},
	} {
		s := create(t, m, "sh", "-c", tc.script)
		if e := exit(t, drain(t, watch(t, m, s.Id, 0))); e.ExitCode != tc.code {
			t.Errorf("%s: exit code %d, want %d", tc.script, e.ExitCode, tc.code)
		}
		if got, _ := m.Get(s.Id); got.ExitCode != int32(tc.code) {
			t.Errorf("%s: recorded exit code %d", tc.script, got.ExitCode)
		}
	}
}

func TestAttachAfterExitReplays(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "sh", "-c", "echo one; echo two; exit 3")
	first := drain(t, watch(t, m, s.Id, 0))
	again := drain(t, watch(t, m, s.Id, 0))
	if !bytes.Equal(data(first), data(again)) || !bytes.Contains(data(again), []byte("one\r\ntwo")) {
		t.Fatalf("replay %q, first %q", data(again), data(first))
	}
	if e := exit(t, again); e.ExitCode != 3 {
		t.Fatalf("exit code %d", e.ExitCode)
	}
}

func TestResumeAfterSeqHasNoDuplicates(t *testing.T) {
	m, _ := newManager(t, nil)
	// Pauses split the output into several chunks.
	s := create(t, m, "sh", "-c", "for i in 1 2 3 4 5 6; do echo line$i; sleep 0.05; done")
	outs := drain(t, watch(t, m, s.Id, 0))
	exit(t, outs)
	if len(outs) < 4 {
		t.Fatalf("want several chunks, got %d", len(outs))
	}
	for i := 1; i < len(outs)-1; i++ {
		if outs[i].Seq <= outs[i-1].Seq {
			t.Fatalf("seq not increasing: %d then %d", outs[i-1].Seq, outs[i].Seq)
		}
	}
	mid := len(outs) / 2
	resumed := drain(t, watch(t, m, s.Id, outs[mid-1].Seq))
	if want := data(outs[mid:]); !bytes.Equal(data(resumed), want) {
		t.Fatalf("resumed %q, want %q", data(resumed), want)
	}
	exit(t, resumed)
}

func TestScrollbackCapDropsOldest(t *testing.T) {
	m, _ := newManager(t, nil)
	m.scrollback = 64 << 10
	s := create(t, m, "seq", "1", "200000") // ~1.2 MB
	waitExit(t, m, s.Id)

	outs := drain(t, watch(t, m, s.Id, 0))
	exit(t, outs)
	got := data(outs)
	if len(got) > m.scrollback {
		t.Fatalf("replayed %d bytes, cap %d", len(got), m.scrollback)
	}
	if !bytes.HasSuffix(got, []byte("199999\r\n200000\r\n")) {
		t.Fatalf("replay does not end with the newest output: %q", got[max(0, len(got)-40):])
	}
	if bytes.HasPrefix(got, []byte("1\r\n2\r\n")) || outs[0].Seq <= 1 {
		t.Fatal("oldest output was not dropped")
	}
	// A resume point older than the buffer starts at the oldest kept chunk.
	if old := drain(t, watch(t, m, s.Id, 1)); !bytes.Equal(data(old), got) {
		t.Fatal("stale after_seq did not replay from the oldest chunk")
	}
}

func TestConcurrentWatchersGetEverything(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "sh", "-c", "sleep 0.2; seq 1 20000")
	a, b := watch(t, m, s.Id, 0), watch(t, m, s.Id, 0)
	done := make(chan []Output)
	go func() { done <- drain(t, b) }()
	outsA := drain(t, a)
	outsB := <-done
	exit(t, outsA)
	exit(t, outsB)
	if !bytes.Equal(data(outsA), data(outsB)) {
		t.Fatal("watchers saw different output")
	}
	if !bytes.HasPrefix(data(outsA), []byte("1\r\n2\r\n")) || !bytes.HasSuffix(data(outsA), []byte("\r\n20000\r\n")) {
		t.Fatal("output incomplete")
	}
}

func TestStalledWatcherIsDropped(t *testing.T) {
	m, _ := newManager(t, nil)
	m.scrollback = 256 << 10
	s := create(t, m, "sh", "-c", "sleep 0.2; seq 1 500000") // ~3.4 MB
	stalled := watch(t, m, s.Id, 0)

	// The active client reads everything; if it is itself dropped it
	// re-attaches from its last seq, as a real client would.
	var last uint64
	var tail []byte
	for exited := false; !exited; {
		outs := drain(t, watch(t, m, s.Id, last))
		for _, o := range outs {
			tail = append(tail, o.Data...)
			last = o.Seq
			exited = o.Exited
		}
	}
	if !bytes.HasSuffix(tail, []byte("\r\n500000\r\n")) {
		t.Fatal("active watcher missed the end of the output")
	}
	// The stalled watcher never read; its channel closed without an exit.
	outs := drain(t, stalled)
	if len(outs) > 2 {
		t.Fatalf("stalled watcher buffered %d outputs", len(outs))
	}
	for _, o := range outs {
		if o.Exited {
			t.Fatal("stalled watcher was not dropped")
		}
	}
}

func TestWriteReadsBackFromCat(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "cat")
	ch := watch(t, m, s.Id, 0)
	if err := m.Write(s.Id, []byte("ping\n")); err != nil {
		t.Fatal(err)
	}
	// Terminal echo, then cat's copy.
	readUntil(t, ch, "ping\r\nping\r\n")
	if err := m.Write(s.Id, []byte{4}); err != nil { // ^D ends cat
		t.Fatal(err)
	}
	exit(t, drain(t, ch))
	if err := m.Write(s.Id, []byte("x")); !errors.Is(err, ErrExited) {
		t.Fatalf("write after exit: %v", err)
	}
}

func TestResizeVisibleToStty(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "sh", "-c", "stty size; read x; stty size")
	ch := watch(t, m, s.Id, 0)
	readUntil(t, ch, "24 80")
	if err := m.Resize(s.Id, 132, 40); err != nil {
		t.Fatal(err)
	}
	if err := m.Write(s.Id, []byte("\n")); err != nil {
		t.Fatal(err)
	}
	readUntil(t, ch, "40 132")
	if got, _ := m.Get(s.Id); got.Cols != 132 || got.Rows != 40 {
		t.Fatalf("recorded size %dx%d", got.Cols, got.Rows)
	}
}

func TestKillEndsSleep(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "sleep", "100")
	ch := watch(t, m, s.Id, 0)
	if err := m.Kill(s.Id); err != nil {
		t.Fatal(err)
	}
	if e := exit(t, drain(t, ch)); e.ExitCode != 128+1 {
		t.Fatalf("exit code %d, want SIGHUP", e.ExitCode)
	}
	if err := m.Kill(s.Id); err != nil {
		t.Fatalf("kill after exit: %v", err)
	}
}

func TestKillEscalatesToSIGKILL(t *testing.T) {
	m, _ := newManager(t, nil)
	m.killGrace = 200 * time.Millisecond
	s := create(t, m, "sh", "-c", `trap "" HUP; echo ready; sleep 100`)
	ch := watch(t, m, s.Id, 0)
	readUntil(t, ch, "ready")
	if err := m.Kill(s.Id); err != nil {
		t.Fatal(err)
	}
	if e := exit(t, drain(t, ch)); e.ExitCode != 128+9 {
		t.Fatalf("exit code %d, want SIGKILL", e.ExitCode)
	}
}

func TestForgetRemoves(t *testing.T) {
	m, bus := newManager(t, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := bus.Subscribe(ctx)

	s := create(t, m, "true")
	exit(t, drain(t, watch(t, m, s.Id, 0)))
	if len(m.List("")) != 1 {
		t.Fatal("exited session not listed")
	}
	if err := m.Forget(s.Id); err != nil {
		t.Fatal(err)
	}
	if len(m.List("")) != 0 {
		t.Fatal("forgotten session still listed")
	}
	if _, err := m.Get(s.Id); !errors.Is(err, ErrNotFound) {
		t.Fatalf("get: %v", err)
	}
	if _, err := m.Watch(ctx, s.Id, 0); !errors.Is(err, ErrNotFound) {
		t.Fatalf("watch: %v", err)
	}

	// Events: running, exited, removed.
	var states []string
	for len(states) < 3 {
		select {
		case e := <-evs:
			switch {
			case e.GetSessionUpserted() != nil:
				states = append(states, e.GetSessionUpserted().State.String())
			case e.GetSessionRemoved() == s.Id:
				states = append(states, "removed")
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("events so far: %v", states)
		}
	}
	want := []string{"SESSION_STATE_RUNNING", "SESSION_STATE_EXITED", "removed"}
	if fmt.Sprint(states) != fmt.Sprint(want) {
		t.Fatalf("events %v, want %v", states, want)
	}
}

// Forget landing while a session exits must not let the exited upsert
// follow session_removed: a client would re-add the row the user forgot.
func TestForgetDuringExitPublishesNoUpsertAfterRemoved(t *testing.T) {
	m, bus := newManager(t, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := bus.Subscribe(ctx)

	forgot := make(chan error, 1)
	var sess *session
	m.beforeExitPublish = func(id string) {
		sess, _ = m.get(id)
		// Forget deletes the session, then blocks on the session lock this
		// exit holds; wait for the delete, then let the exit go on.
		go func() { forgot <- m.Forget(id) }()
		for {
			if _, err := m.get(id); errors.Is(err, ErrNotFound) {
				return
			}
			time.Sleep(time.Millisecond)
		}
	}
	s := create(t, m, "true")
	select {
	case err := <-forgot:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("forget did not finish")
	}
	// done closes after the exit's publish, so every event is out now.
	<-sess.done

	var got []string
	for done := false; !done; {
		select {
		case e := <-evs:
			switch {
			case e.GetSessionUpserted().GetId() == s.Id:
				got = append(got, e.GetSessionUpserted().State.String())
			case e.GetSessionRemoved() == s.Id:
				got = append(got, "removed")
			}
		default:
			done = true
		}
	}
	want := []string{"SESSION_STATE_RUNNING", "removed"}
	if fmt.Sprint(got) != fmt.Sprint(want) {
		t.Fatalf("events %v, want %v", got, want)
	}
}

func TestWorktreeCwd(t *testing.T) {
	dir := t.TempDir()
	m, _ := newManager(t, fakeLocator{"wt_1": dir})
	s, err := m.Create(context.Background(), CreateOptions{WorktreeID: "wt_1", Argv: []string{"pwd", "-P"}})
	if err != nil {
		t.Fatal(err)
	}
	real, _ := filepath.EvalSymlinks(dir)
	if got := string(data(drain(t, watch(t, m, s.Id, 0)))); !strings.Contains(got, real) {
		t.Fatalf("pwd %q, want %q", got, real)
	}
	if got := m.List("wt_1"); len(got) != 1 || got[0].Cwd != dir {
		t.Fatalf("list by worktree: %v", got)
	}
	if got := m.List("wt_other"); len(got) != 0 {
		t.Fatalf("list other worktree: %v", got)
	}

	_, err = m.Create(context.Background(), CreateOptions{WorktreeID: "wt_missing"})
	var re *rpc.Error
	if !errors.As(err, &re) || re.Code != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown worktree: %v", err)
	}
}

func TestDefaultCwdIsHome(t *testing.T) {
	m, _ := newManager(t, nil)
	s, err := m.Create(context.Background(), CreateOptions{Argv: []string{"true"}})
	if err != nil {
		t.Fatal(err)
	}
	home, _ := os.UserHomeDir()
	if s.Cwd != home {
		t.Fatalf("cwd %q, want %q", s.Cwd, home)
	}
}

func TestLoginShellByDefault(t *testing.T) {
	t.Setenv("SHELL", "/bin/sh")
	m, _ := newManager(t, nil)
	s, err := m.Create(context.Background(), CreateOptions{Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Join(s.Argv, " ") != "/bin/sh -l" {
		t.Fatalf("argv %v", s.Argv)
	}
	ch := watch(t, m, s.Id, 0)
	if err := m.Write(s.Id, []byte("echo shell-$((6*7)); exit 5\n")); err != nil {
		t.Fatal(err)
	}
	outs := drain(t, ch)
	if !bytes.Contains(data(outs), []byte("shell-42")) {
		t.Fatalf("output %q", data(outs))
	}
	if e := exit(t, outs); e.ExitCode != 5 {
		t.Fatalf("exit code %d", e.ExitCode)
	}
}

func TestCloseKillsSessions(t *testing.T) {
	m := New(events.New(), nil)
	s, err := m.Create(context.Background(), CreateOptions{Argv: []string{"sleep", "100"}, Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	m.Close()
	if got, _ := m.Get(s.Id); got.State != avenv1.SessionState_SESSION_STATE_EXITED {
		t.Fatalf("state after Close: %v", got.State)
	}
}

func TestExitWhileBackgroundChildHoldsTerminal(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "sh", "-c", `(trap "" HUP; exec sleep 100) & echo "bg=$!"`)
	ch := watch(t, m, s.Id, 0)
	out := readUntil(t, ch, "\r\n")
	var pid int
	if _, err := fmt.Sscanf(string(out[bytes.Index(out, []byte("bg=")):]), "bg=%d", &pid); err != nil {
		t.Fatalf("parse %q: %v", out, err)
	}
	t.Cleanup(func() { _ = syscall.Kill(pid, syscall.SIGKILL) })
	start := time.Now()
	if e := exit(t, drain(t, ch)); e.ExitCode != 0 {
		t.Fatalf("exit code %d", e.ExitCode)
	}
	if d := time.Since(start); d > drainTimeout+2*time.Second {
		t.Fatalf("exit took %v", d)
	}
}

func TestSessionDoesNotInheritParentMarkers(t *testing.T) {
	t.Setenv("CLAUDECODE", "1")
	t.Setenv("CLAUDE_CODE_CHILD_SESSION", "1")
	t.Setenv("ORCA_TERMINAL_HANDLE", "term_parent")
	t.Setenv("CLAUDE_CODE_USE_BEDROCK", "1")
	m, _ := newManager(t, nil)
	s := create(t, m, "sh", "-c", `echo "[${CLAUDECODE-unset}|${CLAUDE_CODE_CHILD_SESSION-unset}|${ORCA_TERMINAL_HANDLE-unset}|${CLAUDE_CODE_USE_BEDROCK-unset}]"`)
	got := string(data(drain(t, watch(t, m, s.Id, 0))))
	if !strings.Contains(got, "[unset|unset|unset|1]") {
		t.Fatalf("output %q", got)
	}
}

// Output of a process that exits at once must not be lost (macOS used to
// discard it when the child's exit closed the PTY slave).
func TestFastExitKeepsOutput(t *testing.T) {
	m, _ := newManager(t, nil)
	for i := range 50 {
		want := fmt.Sprintf("out-%d", i)
		s := create(t, m, "echo", want)
		outs := drain(t, watch(t, m, s.Id, 0))
		exit(t, outs)
		if !bytes.Contains(data(outs), []byte(want)) {
			t.Fatalf("run %d: output %q", i, data(outs))
		}
	}
}

func TestWaitReturnsExitCode(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "/bin/sh", "-c", "exit 3")
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	code, err := m.Wait(ctx, s.Id)
	if err != nil || code != 3 {
		t.Fatalf("Wait = %d, %v; want 3", code, err)
	}
	if _, err := m.Wait(ctx, "nope"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown session: %v", err)
	}
}

func TestOnActivityForWorktreeSessions(t *testing.T) {
	dir := t.TempDir()
	m, _ := newManager(t, fakeLocator{"wt1": dir})
	seen := make(chan string, 1000)
	m.OnActivity(func(id string) { seen <- id })

	// A session without a worktree reports nothing.
	plain := create(t, m, "cat")
	if err := m.Write(plain.Id, []byte("x\n")); err != nil {
		t.Fatal(err)
	}

	s, err := m.Create(context.Background(), CreateOptions{WorktreeID: "wt1", Argv: []string{"cat"}})
	if err != nil {
		t.Fatal(err)
	}
	ch := watch(t, m, s.Id, 0)
	if err := m.Write(s.Id, []byte("ping\n")); err != nil {
		t.Fatal(err)
	}
	readUntil(t, ch, "ping\r\nping\r\n")
	// Input once, output at least once; all for wt1.
	n := 0
	for len(seen) > 0 {
		if id := <-seen; id != "wt1" {
			t.Fatalf("activity for %q", id)
		}
		n++
	}
	if n < 2 {
		t.Fatalf("activity calls = %d, want input and output", n)
	}
}

// A parent is kept only when it is a live session of the same worktree.
func TestParentSessionValidated(t *testing.T) {
	dir := t.TempDir()
	m, _ := newManager(t, fakeLocator{"wt_a": dir, "wt_b": dir})
	ctx := context.Background()
	mk := func(wt, parent string, argv ...string) *avenv1.Session {
		t.Helper()
		s, err := m.Create(ctx, CreateOptions{WorktreeID: wt, Argv: argv, ParentSessionID: parent})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	p := mk("wt_a", "", "sleep", "30")
	if c := mk("wt_a", p.Id, "sleep", "30"); c.ParentSessionId != p.Id {
		t.Fatalf("same worktree: parent %q", c.ParentSessionId)
	}
	if c := mk("wt_b", p.Id, "sleep", "30"); c.ParentSessionId != "" {
		t.Fatalf("other worktree: parent %q", c.ParentSessionId)
	}
	if c := mk("wt_a", "ses_gone", "sleep", "30"); c.ParentSessionId != "" {
		t.Fatalf("unknown parent kept: %q", c.ParentSessionId)
	}
	ended := mk("wt_a", "", "true")
	exit(t, drain(t, watch(t, m, ended.Id, 0)))
	if c := mk("wt_a", ended.Id, "sleep", "30"); c.ParentSessionId != "" {
		t.Fatalf("exited parent kept: %q", c.ParentSessionId)
	}
	if got, _ := m.Get(p.Id); got.ParentSessionId != "" {
		t.Fatalf("parent has a parent: %q", got.ParentSessionId)
	}
}

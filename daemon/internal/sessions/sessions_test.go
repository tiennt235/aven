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

type fakeLocator map[string]string

func (f fakeLocator) WorktreePath(_ context.Context, id string) (string, error) {
	if p, ok := f[id]; ok {
		return p, nil
	}
	return "", errors.New("not found")
}

func newManager(t *testing.T, loc Locator) (*Manager, *events.Bus) {
	t.Helper()
	bus := events.New()
	m := New(bus, loc)
	t.Cleanup(m.Close)
	return m, bus
}

func create(t *testing.T, m *Manager, argv ...string) *avenv1.Session {
	t.Helper()
	s, err := m.Create(context.Background(), CreateOptions{Argv: argv, Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func watch(t *testing.T, m *Manager, id string, after uint64) <-chan Output {
	t.Helper()
	ch, err := m.Watch(context.Background(), id, after)
	if err != nil {
		t.Fatal(err)
	}
	return ch
}

// drain reads ch until it closes and returns every Output.
func drain(t *testing.T, ch <-chan Output) []Output {
	t.Helper()
	var outs []Output
	timeout := time.After(20 * time.Second)
	for {
		select {
		case o, ok := <-ch:
			if !ok {
				return outs
			}
			outs = append(outs, o)
		case <-timeout:
			t.Fatal("timed out waiting for the watch channel to close")
		}
	}
}

// readUntil reads ch until the output so far contains want.
func readUntil(t *testing.T, ch <-chan Output, want string) []byte {
	t.Helper()
	var buf []byte
	timeout := time.After(10 * time.Second)
	for !bytes.Contains(buf, []byte(want)) {
		select {
		case o, ok := <-ch:
			if !ok {
				t.Fatalf("channel closed before %q; got %q", want, buf)
			}
			buf = append(buf, o.Data...)
		case <-timeout:
			t.Fatalf("timed out waiting for %q; got %q", want, buf)
		}
	}
	return buf
}

// waitExit polls until the session has exited. Unlike draining a watcher,
// it cannot be outpaced by the PTY reader.
func waitExit(t *testing.T, m *Manager, id string) {
	t.Helper()
	for i := 0; i < 2000; i++ {
		if s, err := m.Get(id); err == nil && s.State == avenv1.SessionState_SESSION_STATE_EXITED {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("session did not exit")
}

func data(outs []Output) []byte {
	var b []byte
	for _, o := range outs {
		b = append(b, o.Data...)
	}
	return b
}

// exit returns the final Output, failing if the stream did not end with one.
func exit(t *testing.T, outs []Output) Output {
	t.Helper()
	if len(outs) == 0 || !outs[len(outs)-1].Exited {
		t.Fatalf("stream did not end with an exit: %+v", outs)
	}
	for _, o := range outs[:len(outs)-1] {
		if o.Exited {
			t.Fatal("exit before the last output")
		}
	}
	return outs[len(outs)-1]
}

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

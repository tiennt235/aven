//go:build !windows

package sessions

import (
	"context"
	"errors"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// A child session (one with a parent) that closes by itself is forgotten
// shortly after it exits 0, with session_removed after its exited upsert;
// a non-zero exit keeps it; without a parent there is no auto_close.
func TestAutoCloseOnCleanExit(t *testing.T) {
	dir := t.TempDir()
	m, bus := newManager(t, fakeLocator{"wt_a": dir})
	// Long enough that Wait below is called before the clean child is
	// forgotten, even on a loaded runner (the creates that follow take time).
	m.closeDelay = 400 * time.Millisecond
	ctx := context.Background()
	sub, cancel := context.WithCancel(ctx)
	defer cancel()
	events := bus.Subscribe(sub)
	parent, err := m.Create(ctx, CreateOptions{WorktreeID: "wt_a", Argv: []string{"sleep", "30"}})
	if err != nil {
		t.Fatal(err)
	}
	mk := func(autoClose bool, parentID string, argv ...string) *avenv1.Session {
		t.Helper()
		s, err := m.Create(ctx, CreateOptions{WorktreeID: "wt_a", Argv: argv, ParentSessionID: parentID, AutoClose: autoClose})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}

	ok := mk(true, parent.Id, "sh", "-c", "exit 0")
	if !ok.AutoClose {
		t.Fatal("a child without --keep has no auto_close")
	}
	failed := mk(true, parent.Id, "sh", "-c", "exit 1")
	kept := mk(false, parent.Id, "sh", "-c", "exit 0")
	if kept.AutoClose {
		t.Fatal("--keep child has auto_close")
	}
	orphan := mk(true, "", "sh", "-c", "exit 0")
	if orphan.AutoClose {
		t.Fatal("a session without a parent has auto_close")
	}

	// The exit is seen (Wait, watchers) before the session goes.
	if code, err := m.Wait(ctx, ok.Id); err != nil || code != 0 {
		t.Fatalf("Wait = %d, %v", code, err)
	}
	gone := func(id string) bool { _, err := m.Get(id); return errors.Is(err, ErrNotFound) }
	deadline := time.Now().Add(5 * time.Second)
	for !gone(ok.Id) {
		if time.Now().After(deadline) {
			t.Fatal("clean child not forgotten")
		}
		time.Sleep(10 * time.Millisecond)
	}
	exitedSeen := false
	for !exitedSeen {
		select {
		case e := <-events:
			if u := e.GetSessionUpserted(); u.GetId() == ok.Id && u.GetState() == avenv1.SessionState_SESSION_STATE_EXITED {
				exitedSeen = true
			}
			if e.GetSessionRemoved() == ok.Id {
				t.Fatal("session_removed before the exited upsert")
			}
		case <-time.After(time.Second):
			t.Fatal("no exited upsert")
		}
	}
	for removed := false; !removed; {
		select {
		case e := <-events:
			removed = e.GetSessionRemoved() == ok.Id
		case <-time.After(time.Second):
			t.Fatal("no session_removed")
		}
	}

	for _, s := range []*avenv1.Session{failed, kept, orphan} {
		if _, err := m.Wait(ctx, s.Id); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(4 * m.closeDelay)
	for _, s := range []*avenv1.Session{failed, kept, orphan} {
		if gone(s.Id) {
			t.Fatalf("%s (%v) was forgotten", s.Id, s.Argv)
		}
	}
	if got, _ := m.Get(failed.Id); got.ExitCode != 1 || got.State != avenv1.SessionState_SESSION_STATE_EXITED {
		t.Fatalf("failed child = %v", got)
	}
}

// The app's Stop (kill_session without forget) and CloseWhenExited before
// a kill record ended_by CLOSED and forget the session whatever the signal's
// exit code; a crash of its own (exit 1) is EXITED and stays.
func TestStoppedOnPurposeCloses(t *testing.T) {
	m, bus := newManager(t, nil)
	m.closeDelay = 20 * time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	events := bus.Subscribe(ctx)
	stopped := create(t, m, "sleep", "30")
	crashed := create(t, m, "sh", "-c", "exit 1")
	if err := m.CloseWhenExited(stopped.Id); err != nil {
		t.Fatal(err)
	}
	if err := m.Kill(stopped.Id); err != nil {
		t.Fatal(err)
	}
	var ended *avenv1.Session
	for ended == nil {
		select {
		case e := <-events:
			if u := e.GetSessionUpserted(); u.GetId() == stopped.Id && u.GetState() == avenv1.SessionState_SESSION_STATE_EXITED {
				ended = u
			}
		case <-time.After(10 * time.Second):
			t.Fatal("no exit")
		}
	}
	if ended.GetEndedBy() != avenv1.SessionEndReason_SESSION_END_REASON_CLOSED || ended.GetExitCode() == 0 {
		t.Fatalf("stopped: ended_by %v code %d", ended.GetEndedBy(), ended.GetExitCode())
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := m.Get(stopped.Id); errors.Is(err, ErrNotFound) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("stopped session not forgotten")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := m.Wait(context.Background(), crashed.Id); err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * m.closeDelay)
	got, err := m.Get(crashed.Id)
	if err != nil || got.GetEndedBy() != avenv1.SessionEndReason_SESSION_END_REASON_EXITED || got.GetExitCode() != 1 {
		t.Fatalf("crashed = %v %v", got, err)
	}
}

// CloseWhenExited forgets a session after it exits whatever the code, and
// at once (after the delay) when it has already exited.
func TestCloseWhenExited(t *testing.T) {
	m, _ := newManager(t, nil)
	m.closeDelay = 20 * time.Millisecond
	ctx := context.Background()
	gone := func(id string) bool {
		deadline := time.Now().Add(5 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := m.Get(id); errors.Is(err, ErrNotFound) {
				return true
			}
			time.Sleep(10 * time.Millisecond)
		}
		return false
	}

	running := create(t, m, "sleep", "30")
	if err := m.CloseWhenExited(running.Id); err != nil {
		t.Fatal(err)
	}
	time.Sleep(4 * m.closeDelay)
	if _, err := m.Get(running.Id); err != nil {
		t.Fatal("a running session was forgotten before it exited")
	}
	if err := m.Kill(running.Id); err != nil {
		t.Fatal(err)
	}
	if !gone(running.Id) {
		t.Fatal("killed session not forgotten")
	}

	exited := create(t, m, "sh", "-c", "exit 2")
	if _, err := m.Wait(ctx, exited.Id); err != nil {
		t.Fatal(err)
	}
	if err := m.CloseWhenExited(exited.Id); err != nil {
		t.Fatal(err)
	}
	if !gone(exited.Id) {
		t.Fatal("exited session not forgotten")
	}
	if err := m.CloseWhenExited("ses_nope"); !errors.Is(err, ErrNotFound) {
		t.Fatalf("unknown: %v", err)
	}
}

// KeepWhenExited: ended_by CLOSED, but the session stays, auto_close or
// not; a CloseWhenExited on either side of it wins.
func TestKeepWhenExited(t *testing.T) {
	m, _ := newManager(t, nil)
	m.closeDelay = 20 * time.Millisecond
	ctx := context.Background()
	end := func(id string) {
		t.Helper()
		if err := m.Kill(id); err != nil {
			t.Fatal(err)
		}
		if _, err := m.Wait(ctx, id); err != nil && !errors.Is(err, ErrNotFound) {
			t.Fatal(err)
		}
		time.Sleep(10 * m.closeDelay)
	}

	kept := create(t, m, "sh", "-c", "trap 'exit 0' HUP; while :; do sleep 0.05; done")
	s, err := m.get(kept.Id)
	if err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	s.info.AutoClose = true
	s.mu.Unlock()
	if err := m.KeepWhenExited(kept.Id); err != nil {
		t.Fatal(err)
	}
	end(kept.Id)
	got, err := m.Get(kept.Id)
	if err != nil || got.GetEndedBy() != avenv1.SessionEndReason_SESSION_END_REASON_CLOSED {
		t.Fatalf("kept = %v %v", got, err)
	}

	for name, calls := range map[string][]func(string) error{
		"close then keep": {m.CloseWhenExited, m.KeepWhenExited},
		"keep then close": {m.KeepWhenExited, m.CloseWhenExited},
	} {
		x := create(t, m, "sleep", "30")
		for _, call := range calls {
			if err := call(x.Id); err != nil {
				t.Fatal(err)
			}
		}
		end(x.Id)
		if _, err := m.Get(x.Id); !errors.Is(err, ErrNotFound) {
			t.Errorf("%s: still there (%v)", name, err)
		}
	}
}

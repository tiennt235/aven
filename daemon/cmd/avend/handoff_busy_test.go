//go:build !windows

package main

import (
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// A hand-off while the database is busy: every worktree's terminal
// prints, so the new build's first activity writes race the schema
// checks of the modules it starts after taking the terminals over.
// v0.5.55 died there on SQLITE_BUSY (a read transaction upgraded to a
// write one does not wait on busy_timeout) and the terminals with it.
func TestHandoffWhileDatabaseBusy(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs avend")
	}
	oldBin, newBin := avendBuild(t, "v0.0.1"), avendBuild(t, "v0.0.2")
	d := startAvend(t, oldBin)
	c := dialClient(t, d.sock)
	root := t.TempDir()
	const worktrees = 12
	for i := 0; i < worktrees; i++ {
		dir := filepath.Join(root, "p"+strconv.Itoa(i))
		if err := os.Mkdir(dir, 0o700); err != nil {
			t.Fatal(err)
		}
		r := c.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddProject{AddProject: &avenv1.AddProjectRequest{Path: dir, InitGit: true}}})
		if r.GetError() != nil {
			t.Fatalf("add_project: %v", r.GetError())
		}
	}
	wts := c.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListWorktrees{ListWorktrees: &avenv1.ListWorktreesRequest{}}}).GetWorktreeList().GetWorktrees()
	if len(wts) != worktrees {
		t.Fatalf("%d worktrees", len(wts))
	}
	var shells []int
	for _, wt := range wts {
		r := c.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
			WorktreeId: wt.Id, Argv: []string{"/bin/sh", "-c", `while :; do echo busy; sleep 0.002; done`},
		}}})
		if r.GetError() != nil {
			t.Fatalf("create_session: %v", r.GetError())
		}
		shells = append(shells, int(r.GetSession().Pid))
	}
	pid := d.cmd.Process.Pid
	for i := 0; i < 15; i++ {
		if r := c.upgrade(t, newBin); r.GetUpgradeDaemonResult() == nil {
			t.Fatalf("upgrade %d: %v", i, r)
		}
		var info *avenv1.GetInfoResponse
		done := make(chan struct{})
		go func() {
			defer close(done)
			c, info = reconnectQuiet(d.sock, 30*time.Second)
		}()
		select {
		case <-d.exited:
			t.Fatalf("upgrade %d: the daemon exited", i)
		case <-done:
		}
		if info == nil || int(info.Pid) != pid {
			t.Fatalf("upgrade %d: %v", i, info)
		}
	}
	for _, p := range shells {
		if err := syscallKill0(p); err != nil {
			t.Fatalf("shell %d: %v", p, err)
		}
	}
}

// reconnectQuiet is reconnect without t, for a goroutine: nil when no
// daemon answers get_info within timeout.
func reconnectQuiet(sock string, timeout time.Duration) (*client, *avenv1.GetInfoResponse) {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		c, err := dialClientErr(sock, time.Second)
		if err != nil {
			time.Sleep(20 * time.Millisecond)
			continue
		}
		c.nextID++
		f := &avenv1.ClientFrame{Id: c.nextID, Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}
		if err := c.send(f); err == nil {
			if r, err := c.next(f.Id, 10*time.Second); err == nil {
				return c, r.GetGetInfo()
			}
		}
		c.ws.CloseNow()
	}
	return nil, nil
}

func syscallKill0(pid int) error { return syscall.Kill(pid, 0) }

// A build that fails to start after taking the terminals over keeps them:
// it starts again from them, and the shells live on, their output whole.
func TestStartFailureAfterTakeoverKeepsTerminals(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs avend")
	}
	oldBin, newBin := avendBuild(t, "v0.0.1"), avendBuild(t, "v0.0.2")
	d := startAvend(t, oldBin, "AVEN_TEST_FAIL_AFTER_TAKEOVER=2")
	c := dialClient(t, d.sock)
	sess := createSession(t, c, tickScript)
	a := c.attach(t, sess.Id, 0)
	a.until(t, "tick 3\r")
	if r := c.upgrade(t, newBin); r.GetUpgradeDaemonResult() == nil {
		t.Fatalf("upgrade_daemon: %v", r)
	}
	for a.until(t, "never printed") {
	}
	c2, info := reconnect(t, d.sock)
	if info.Version != "v0.0.2" || int(info.Pid) != d.cmd.Process.Pid {
		t.Fatalf("after: %v", info)
	}
	if h := info.LastHandoff; h.GetFromVersion() != "v0.0.1" || len(h.GetLost()) != 0 {
		t.Fatalf("last_handoff: %v", h)
	}
	if n := strings.Count(d.log.String(), "start-up failed; keeping the terminals"); n != 2 {
		t.Fatalf("%d failed starts logged:\n%s", n, d.log.String())
	}
	if !strings.Contains(d.log.String(), "taking over: failing after the takeover (test)") {
		t.Fatalf("the failed step is not named:\n%s", d.log.String())
	}
	list := c2.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}}).GetSessionList().GetSessions()
	if len(list) != 1 || list[0].Pid != sess.Pid || list[0].State != avenv1.SessionState_SESSION_STATE_RUNNING {
		t.Fatalf("sessions after: %v", list)
	}
	if err := syscall.Kill(int(sess.Pid), 0); err != nil {
		t.Fatalf("shell: %v", err)
	}
	b := c2.attach(t, sess.Id, a.seq)
	c2.write(t, sess.Id, "still\n")
	if !b.until(t, "got:still") {
		t.Fatal("connection dropped")
	}
	last := ticks(t, append(clone(a.out), b.out...))
	b.until(t, fmt.Sprintf("tick %d\r", last+3))
	ticks(t, append(clone(a.out), b.out...))
}

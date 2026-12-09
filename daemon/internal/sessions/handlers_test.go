//go:build !windows

package sessions

import (
	"bytes"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func TestHandlersEndToEnd(t *testing.T) {
	m, _ := newManager(t, fakeLocator{"wt_1": t.TempDir()})
	srv := rpc.NewTestServer(t)
	m.Register(srv)
	c := rpc.StartTest(t, srv)

	resp := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		WorktreeId: "wt_1",
		Argv:       []string{"cat"},
		Cols:       100,
		Rows:       30,
		Title:      "cat",
	}}})
	s := resp.GetSession()
	if s == nil || s.State != avenv1.SessionState_SESSION_STATE_RUNNING || s.Cols != 100 || s.Title != "cat" {
		t.Fatalf("create: %v", resp)
	}

	attach := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{SessionId: s.Id}}})
	// Input order is preserved across separate write calls.
	for _, part := range []string{"a", "b", "c", "\n"} {
		r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteSession{WriteSession: &avenv1.WriteSessionRequest{SessionId: s.Id, Data: []byte(part)}}})
		if r.GetOk() == nil {
			t.Fatalf("write: %v", r)
		}
	}
	var out []byte
	var lastSeq uint64
	for !bytes.Contains(out, []byte("abc\r\nabc\r\n")) {
		f := c.Next(attach)
		if f.End {
			t.Fatalf("attach ended early: %v (output %q)", f, out)
		}
		out = append(out, f.GetSessionOutput().GetData()...)
		lastSeq = f.GetSessionOutput().GetSeq()
	}

	tail := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionTail{ReadSessionTail: &avenv1.ReadSessionTailRequest{SessionId: s.Id, MaxBytes: 5}}}).GetSessionOutput()
	if string(tail.GetData()) != "abc\r\n" {
		t.Fatalf("tail: %q (output %q)", tail.GetData(), out)
	}
	if tail.GetSeq() < lastSeq || tail.GetExited() {
		t.Fatalf("tail seq %d exited %v, attach seq %d", tail.GetSeq(), tail.GetExited(), lastSeq)
	}
	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionTail{ReadSessionTail: &avenv1.ReadSessionTailRequest{SessionId: "nope"}}}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("tail of unknown session: %v", r)
	}

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ResizeSession{ResizeSession: &avenv1.ResizeSessionRequest{SessionId: s.Id, Cols: 120, Rows: 40}}})
	if r.GetOk() == nil {
		t.Fatalf("resize: %v", r)
	}
	list := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{WorktreeId: "wt_1"}}}).GetSessionList()
	if len(list.GetSessions()) != 1 || list.Sessions[0].Cols != 120 {
		t.Fatalf("list: %v", list)
	}

	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: s.Id}}}); r.GetOk() == nil {
		t.Fatalf("kill: %v", r)
	}
	// The stream ends with an exited frame, then the closing frame.
	var final *avenv1.SessionOutput
	for {
		f := c.Next(attach)
		if f.End {
			if f.GetError() != nil {
				t.Fatalf("attach error: %v", f.GetError())
			}
			break
		}
		final = f.GetSessionOutput()
	}
	if !final.GetExited() || final.GetExitCode() != 128+1 {
		t.Fatalf("final frame %v", final)
	}

	// Re-attaching from the last seen seq gives no duplicate data.
	re := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{SessionId: s.Id, AfterSeq: lastSeq}}})
	var again []byte
	for f := c.Next(re); !f.End; f = c.Next(re) {
		again = append(again, f.GetSessionOutput().GetData()...)
	}
	if bytes.Contains(again, []byte("abc")) {
		t.Fatalf("resume repeated data: %q", again)
	}

	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: s.Id, Forget: true}}}); r.GetOk() == nil {
		t.Fatalf("forget: %v", r)
	}
	if n := len(c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}}).GetSessionList().GetSessions()); n != 0 {
		t.Fatalf("%d sessions after forget", n)
	}

	// Unknown ids are NOT_FOUND on every call.
	for _, f := range []*avenv1.ClientFrame{
		{Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{SessionId: s.Id}}},
		{Call: &avenv1.ClientFrame_WriteSession{WriteSession: &avenv1.WriteSessionRequest{SessionId: s.Id, Data: []byte("x")}}},
		{Call: &avenv1.ClientFrame_ResizeSession{ResizeSession: &avenv1.ResizeSessionRequest{SessionId: s.Id, Cols: 1, Rows: 1}}},
		{Call: &avenv1.ClientFrame_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: s.Id}}},
		{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{WorktreeId: "wt_missing"}}},
	} {
		if r := c.Call(f); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
			t.Errorf("%T: %v", f.Call, r)
		}
	}
}

// Instant sessions run in the given cwd with no worktree, and list_sessions
// can return only them.
func TestHandlersInstantSessions(t *testing.T) {
	m, _ := newManager(t, fakeLocator{"wt_1": t.TempDir()})
	srv := rpc.NewTestServer(t)
	m.Register(srv)
	c := rpc.StartTest(t, srv)

	dir := t.TempDir()
	inst := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		Cwd: dir, Instant: true, Argv: []string{"sh", "-c", "pwd; sleep 30"},
	}}}).GetSession()
	if inst == nil || !inst.Instant || inst.WorktreeId != "" || inst.Cwd != dir {
		t.Fatalf("instant create: %v", inst)
	}
	plain := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		WorktreeId: "wt_1", Argv: []string{"sleep", "30"},
	}}}).GetSession()
	if plain == nil || plain.Instant {
		t.Fatalf("worktree create: %v", plain)
	}

	// The process runs in cwd.
	attach := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{SessionId: inst.Id}}})
	var out []byte
	for !bytes.Contains(out, []byte(dir)) {
		f := c.Next(attach)
		if f.End {
			t.Fatalf("attach ended: %v (output %q)", f, out)
		}
		out = append(out, f.GetSessionOutput().GetData()...)
	}

	list := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{Instant: true}}}).GetSessionList()
	if len(list.GetSessions()) != 1 || list.Sessions[0].Id != inst.Id {
		t.Fatalf("instant list: %v", list)
	}
	if n := len(c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}}).GetSessionList().GetSessions()); n != 2 {
		t.Fatalf("unfiltered list has %d sessions, want 2", n)
	}

	// An instant session cannot belong to a worktree.
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{WorktreeId: "wt_1", Instant: true}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("instant with worktree: %v", r)
	}
}

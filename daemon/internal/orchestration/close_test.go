package orchestration

import (
	"context"
	"errors"
	"slices"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func closeTerm(id string) *avenv1.AgentCommandRequest {
	return &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: id}}}
}

func stopAgentCmd(id string) *avenv1.AgentCommandRequest {
	return &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: id}}}
}

func stopDispatchCmd(id string) *avenv1.AgentCommandRequest {
	return &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StopDispatch{StopDispatch: &avenv1.StopDispatchRequest{DispatchId: id}}}
}

// startChildAgent starts an agent for who through agent start and gives it
// a session the way sessions.Manager would (parent kept in the same
// worktree).
func (f *fixture) startChildAgent(t *testing.T, who *avenv1.AgentCaller, keep bool) *avenv1.AgentCaller {
	t.Helper()
	a := f.mustCmd(t, who, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StartAgent{StartAgent: &avenv1.StartAgentRequest{Kind: "codex", Keep: keep}}}).GetAgent()
	f.terms.mu.Lock()
	f.terms.sessions[a.GetSessionId()] = &avenv1.Session{Id: a.GetSessionId(), WorktreeId: a.GetWorktreeId(), AgentId: a.GetId(), ParentSessionId: who.GetSessionId(), AutoClose: !keep}
	f.terms.mu.Unlock()
	return &avenv1.AgentCaller{SessionId: a.GetSessionId(), AgentId: a.GetId()}
}

func isDenied(err error) bool {
	var re *rpc.Error
	return errors.As(err, &re) && re.Code == avenv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED
}

func (f *fixture) closingHas(id string) bool {
	f.terms.mu.Lock()
	defer f.terms.mu.Unlock()
	return slices.Contains(f.terms.closing, id)
}

func (f *fixture) killedHas(id string) bool {
	f.terms.mu.Lock()
	defer f.terms.mu.Unlock()
	return slices.Contains(f.terms.killed, id)
}

func (f *fixture) stoppedHas(id string) bool {
	f.ag.mu.Lock()
	defer f.ag.mu.Unlock()
	return slices.Contains(f.ag.stopped, id)
}

// Close only your own: the caller, its children and grandchildren (by
// terminal, starting agent or dispatch); never a sibling, the user's
// terminal or another agent's child.
func TestCloseOwnership(t *testing.T) {
	f := newFixture(t, Options{})
	childTerm := f.mustCmd(t, coord, openTerm(&avenv1.OpenTerminal{})).GetSession()
	child := f.startChildAgent(t, coord, false)
	grandTerm := f.mustCmd(t, child, openTerm(&avenv1.OpenTerminal{})).GetSession()
	if grandTerm.GetParentSessionId() != child.GetSessionId() {
		t.Fatalf("grandchild parent = %q", grandTerm.GetParentSessionId())
	}
	grand := f.startChildAgent(t, child, false)

	// Another agent the user started, and its child.
	f.ag.add(&avenv1.Agent{Id: "agt_other", Kind: "claude-code", WorktreeId: "wt_coord", SessionId: "ses_other", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE})
	f.terms.sessions["ses_other"] = &avenv1.Session{Id: "ses_other", WorktreeId: "wt_coord", AgentId: "agt_other"}
	other := &avenv1.AgentCaller{SessionId: "ses_other", AgentId: "agt_other"}
	otherTerm := f.mustCmd(t, other, openTerm(&avenv1.OpenTerminal{})).GetSession()

	deny := []struct {
		name string
		who  *avenv1.AgentCaller
		req  *avenv1.AgentCommandRequest
	}{
		{"sibling terminal", child, closeTerm(childTerm.GetId())},
		{"parent terminal", child, closeTerm("ses_coord")},
		{"parent agent", child, stopAgentCmd("agt_coord")},
		{"user terminal", coord, closeTerm("ses_shell")},
		{"user terminal from a child", child, closeTerm("ses_shell")},
		{"another agent's child terminal", coord, closeTerm(otherTerm.GetId())},
		{"another agent", coord, stopAgentCmd("agt_other")},
		{"another agent by terminal", coord, closeTerm("agt_other")},
		{"another agent's terminal from a shell", &avenv1.AgentCaller{SessionId: "ses_shell"}, closeTerm("ses_coord")},
	}
	for _, c := range deny {
		_, err := f.cmd(t, c.who, c.req)
		if !isDenied(err) {
			t.Errorf("%s: err = %v, want permission denied", c.name, err)
		}
	}
	if _, err := f.cmd(t, coord, closeTerm("ses_shell")); err == nil || err.Error() != "this terminal was not opened by you; close it in Aven" {
		t.Errorf("message = %v", err)
	}
	if f.killedHas("ses_shell") || f.killedHas(otherTerm.GetId()) || f.stoppedHas("agt_other") || f.stoppedHas("agt_coord") {
		t.Fatal("a refused close still closed something")
	}

	// Allowed: a child terminal, a grandchild terminal and agent, a child agent.
	f.mustCmd(t, coord, closeTerm(childTerm.GetId()))
	f.mustCmd(t, coord, closeTerm(grandTerm.GetId()))
	f.mustCmd(t, coord, stopAgentCmd(grand.GetAgentId()))
	f.mustCmd(t, coord, closeTerm(child.GetAgentId()))
	if !f.killedHas(childTerm.GetId()) || !f.killedHas(grandTerm.GetId()) {
		t.Fatal("child terminals not killed")
	}
	if !f.stoppedHas(grand.GetAgentId()) || !f.stoppedHas(child.GetAgentId()) {
		t.Fatal("child agents not stopped")
	}
	// The terminals' tabs go once they exit; the agents' stay, with who
	// stopped them, and a second close does not take them away.
	for _, id := range []string{childTerm.GetId(), grandTerm.GetId()} {
		if !f.closingHas(id) {
			t.Errorf("%s not closed on exit", id)
		}
	}
	for _, a := range []*avenv1.AgentCaller{grand, child} {
		if f.closingHas(a.GetSessionId()) || f.ag.stoppedBy[a.GetAgentId()] != "agt_coord" {
			t.Errorf("%s: closing %v, stopped by %q", a.GetAgentId(), f.terms.closing, f.ag.stoppedBy[a.GetAgentId()])
		}
		if _, err := f.cmd(t, coord, closeTerm(a.GetSessionId())); err == nil || !strings.Contains(err.Error(), "its tab stays") {
			t.Errorf("closing a stopped agent's tab: %v", err)
		}
		if f.closingHas(a.GetSessionId()) || f.killedHas(a.GetSessionId()) {
			t.Errorf("%s's tab was closed", a.GetAgentId())
		}
	}
}

// --keep only stops a child closing by itself after a clean exit: one its
// parent closes on purpose goes away like any other.
func TestCloseKeptChild(t *testing.T) {
	f := newFixture(t, Options{})
	kept := f.mustCmd(t, coord, openTerm(&avenv1.OpenTerminal{Keep: true})).GetSession()
	if kept.GetAutoClose() {
		t.Fatal("--keep terminal has auto_close")
	}
	plain := f.mustCmd(t, coord, openTerm(&avenv1.OpenTerminal{})).GetSession()
	if !plain.GetAutoClose() {
		t.Fatal("terminal without --keep has no auto_close")
	}
	f.mustCmd(t, coord, closeTerm(kept.GetId()))
	if !f.killedHas(kept.GetId()) || !f.closingHas(kept.GetId()) {
		t.Fatalf("kept: killed %v closing %v", f.terms.killed, f.terms.closing)
	}

	f.startChildAgent(t, coord, true)
	if !f.ag.started[0].GetKeep() {
		t.Fatal("agent start --keep not passed on")
	}
	f.mustCmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s", Worktree: "current", Keep: true}))
	if !f.ag.started[1].GetKeep() {
		t.Fatal("worker-start --keep not passed on")
	}
}

// Close self: the reply comes back first, the terminal ends after
// SelfCloseDelay and is forgotten once exited.
func TestCloseSelf(t *testing.T) {
	f := newFixture(t, Options{SelfCloseDelay: 200 * time.Millisecond})
	// A plain shell closing itself.
	shell := &avenv1.AgentCaller{SessionId: "ses_shell"}
	f.mustCmd(t, shell, closeTerm("current"))
	if f.killedHas("ses_shell") {
		t.Fatal("killed before the reply")
	}
	if !f.closingHas("ses_shell") {
		t.Fatal("own terminal not marked to close on exit")
	}
	eventually(t, "self kill", func() bool { return f.killedHas("ses_shell") })

	// An agent stopping itself, by "current" and by its id through terminal close.
	child := f.startChildAgent(t, coord, true)
	f.mustCmd(t, child, stopAgentCmd("current"))
	if f.stoppedHas(child.GetAgentId()) {
		t.Fatal("stopped before the reply")
	}
	if !f.closingHas(child.GetSessionId()) {
		t.Fatal("own --keep terminal not closed on exit: closing yourself always closes")
	}
	eventually(t, "self stop", func() bool { return f.stoppedHas(child.GetAgentId()) })

	f.mustCmd(t, coord, closeTerm("agt_coord"))
	eventually(t, "coordinator self stop", func() bool { return f.stoppedHas("agt_coord") })

	if _, err := f.cmd(t, shell, stopAgentCmd("current")); err == nil {
		t.Fatal("agent stop current from a plain shell accepted")
	}
}

// An empty selector is InvalidArgument, never the caller's own terminal.
func TestEmptySelectorIsNotCurrent(t *testing.T) {
	f := newFixture(t, Options{})
	shell := &avenv1.AgentCaller{SessionId: "ses_shell"}
	for name, cmd := range map[string]*avenv1.AgentCommandRequest{
		"close":       closeTerm(""),
		"close blank": closeTerm("  "),
		"stop":        stopAgentCmd(""),
		"send":        {Command: &avenv1.AgentCommandRequest_TerminalSend{TerminalSend: &avenv1.TerminalSend{Text: "x"}}},
	} {
		for _, who := range []*avenv1.AgentCaller{shell, coord} {
			_, err := f.cmd(t, who, cmd)
			var re *rpc.Error
			if !errors.As(err, &re) || re.Code != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT || !strings.Contains(re.Message, "name a") {
				t.Errorf("%s from %s: err = %v", name, who.GetSessionId(), err)
			}
		}
	}
	if f.closingHas("ses_shell") || f.killedHas("ses_shell") || len(f.terms.written("ses_shell")) != 0 || len(f.ag.stopped) != 0 {
		t.Fatalf("an empty selector acted: closing %v killed %v stopped %v", f.terms.closing, f.terms.killed, f.ag.stopped)
	}
}

// orchestration stop: only dispatches the caller coordinates (or whose
// worker is its own); a worker stopping itself makes its dispatch STOPPED.
func TestStopDispatchOwnership(t *testing.T) {
	f := newFixture(t, Options{})
	d, worker := f.startWorker(t, coord, "Task one")
	f.ag.add(&avenv1.Agent{Id: "agt_other", Kind: "claude-code", WorktreeId: "wt_coord", SessionId: "ses_other", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE})
	f.terms.sessions["ses_other"] = &avenv1.Session{Id: "ses_other", WorktreeId: "wt_coord", AgentId: "agt_other"}
	other := &avenv1.AgentCaller{SessionId: "ses_other", AgentId: "agt_other"}
	if _, err := f.cmd(t, other, stopDispatchCmd(d.GetId())); !isDenied(err) {
		t.Fatalf("other agent: err = %v", err)
	}
	if _, err := f.cmd(t, other, stopAgentCmd(worker.GetAgentId())); !isDenied(err) {
		t.Fatalf("other agent stops worker: err = %v", err)
	}
	got := f.mustCmd(t, coord, stopDispatchCmd(d.GetId())).GetDispatch()
	if got.GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_STOPPED || !f.stoppedHas(worker.GetAgentId()) {
		t.Fatalf("coordinator stop: %v", got)
	}
	if f.closingHas(worker.GetSessionId()) || f.ag.stoppedBy[worker.GetAgentId()] != "agt_coord" {
		t.Fatalf("the stopped worker's tab: closing %v stopped by %v", f.terms.closing, f.ag.stoppedBy)
	}

	// A worker that stops itself before worker-done: STOPPED, then it ends.
	d2, w2 := f.startWorker(t, coord, "Task two")
	f.mustCmd(t, w2, stopAgentCmd("current"))
	if st, _ := f.s.dispatch(context.Background(), d2.GetId()); st.GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_STOPPED {
		t.Fatalf("self-stopped worker's dispatch = %v", st.GetStatus())
	}
	if f.stoppedHas(w2.GetAgentId()) {
		t.Fatal("worker stopped before its reply")
	}
	eventually(t, "worker self stop", func() bool { return f.stoppedHas(w2.GetAgentId()) })
	if !f.closingHas(w2.GetSessionId()) || f.ag.stoppedBy[w2.GetAgentId()] != "" {
		t.Fatal("a worker that stopped itself keeps its tab")
	}
}

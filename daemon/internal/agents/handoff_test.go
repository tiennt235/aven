package agents

import (
	"context"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// A hand-off keeps live agents attached: not "ended by restart", flags
// kept, and their session's later exit still ends them. An agent whose
// terminal was not carried over is marked as after a restart, and named.
func TestHandoffKeepsLiveAgents(t *testing.T) {
	fakeCLIs(t, "claude", "codex")
	f := newFixture(t)
	ctx := context.Background()
	kept := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	_ = f.svc.ReportHook(ctx, kept.Id, "SessionStart", []byte(`{"session_id":"s-1"}`))
	_ = f.svc.ReportHook(ctx, kept.Id, "UserPromptSubmit", []byte(`{}`))
	f.waitStatus(t, kept.Id, avenv1.AgentStatus_AGENT_STATUS_WORKING)
	gone := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindCodex})
	done := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindCodex})
	f.terms.exit(done.SessionId, 0)
	f.waitStatus(t, done.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)

	f.svc.Shutdown()
	h, err := f.svc.Handoff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(h.Live) != 2 || h.Live[kept.Id] != kept.SessionId || h.Live[gone.Id] != gone.SessionId {
		t.Fatalf("live %v", h.Live)
	}
	if len(h.Hooked) != 1 || h.Hooked[0] != kept.Id {
		t.Fatalf("hooked %v", h.Hooked)
	}

	// The new daemon's terminals carried over kept's session only.
	terms := newFakeTerms()
	terms.outs[kept.SessionId] = make(chan sessions.Output, 16)
	svc, err := New(ctx, f.db, f.bus, terms, Options{DataDir: f.data, Resume: h})
	if err != nil {
		t.Fatal(err)
	}
	a, _ := svc.Get(ctx, kept.Id)
	if a.EndedByRestart || a.Status != avenv1.AgentStatus_AGENT_STATUS_WORKING || a.SessionId != kept.SessionId {
		t.Fatalf("kept agent after hand-off: %v", a)
	}
	if !svc.hasHooked(kept.Id) {
		t.Fatal("hooked flag lost")
	}
	b, _ := svc.Get(ctx, gone.Id)
	if !b.EndedByRestart || b.Status != avenv1.AgentStatus_AGENT_STATUS_ERROR {
		t.Fatalf("agent without its terminal: %v", b)
	}
	if lost := svc.Lost(); len(lost) != 1 {
		t.Fatalf("lost %v", lost)
	}
	if c, _ := svc.Get(ctx, done.Id); c.Status != avenv1.AgentStatus_AGENT_STATUS_DONE {
		t.Fatalf("finished agent changed: %v", c)
	}
	// Hooks and the exit reach the kept agent through the new service.
	if err := svc.ReportHook(ctx, kept.Id, "Stop", []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	waitFor(t, svc, kept.Id, avenv1.AgentStatus_AGENT_STATUS_IDLE)
	terms.exit(kept.SessionId, 0)
	waitFor(t, svc, kept.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
}

// A launch waiting for setup is carried over and starts when setup ends.
func TestHandoffKeepsLaunchWaitingForSetup(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	setups := &fakeSetups{}
	f.svc.opts.Setups = setups
	setups.begin("wt")
	ctx := context.Background()
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode, Cols: 90, Rows: 30})
	if a.SetupWait != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_WAITING {
		t.Fatalf("not waiting: %v", a)
	}
	f.svc.Shutdown()
	h, err := f.svc.Handoff(ctx)
	if err != nil || len(h.Pending) != 1 {
		t.Fatalf("pending %v %v", h, err)
	}
	f.svc.takePending(a.Id) // the old daemon is gone: its waiter must not start it
	terms := newFakeTerms()
	svc, err := New(ctx, f.db, f.bus, terms, Options{DataDir: f.data, Resume: h, Setups: setups})
	if err != nil {
		t.Fatal(err)
	}
	if got, _ := svc.Get(ctx, a.Id); got.SetupWait != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_WAITING || got.EndedByRestart {
		t.Fatalf("after hand-off: %v", got)
	}
	setups.finish("wt", 0)
	var got *avenv1.Agent
	for i := 0; i < 500; i++ {
		if got, _ = svc.Get(ctx, a.Id); got.SessionId != "" {
			break
		}
		time.Sleep(10 * time.Millisecond)
	}
	if got.SessionId == "" || terms.last().Cols != 90 {
		t.Fatalf("started %v, %+v", got, terms.last())
	}
}

func waitFor(t *testing.T, svc *Service, id string, st avenv1.AgentStatus) *avenv1.Agent {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		a, err := svc.Get(context.Background(), id)
		if err == nil && a.Status == st {
			return a
		}
		if time.Now().After(deadline) {
			t.Fatalf("agent %s: status %v, want %v", id, a.GetStatus(), st)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

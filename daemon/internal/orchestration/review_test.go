package orchestration

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func startAgent(r *avenv1.StartAgentRequest) *avenv1.AgentCommandRequest {
	return &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StartAgent{StartAgent: r}}
}

// agentStart starts an agent through `aven agent start` as who and
// returns it as a caller.
func (f *fixture) agentStart(t *testing.T, who *avenv1.AgentCaller) *avenv1.AgentCaller {
	t.Helper()
	a := f.mustCmd(t, who, startAgent(&avenv1.StartAgentRequest{Kind: "claude-code", Prompt: "hi"})).GetAgent()
	f.terms.mu.Lock()
	f.terms.sessions[a.GetSessionId()] = &avenv1.Session{Id: a.GetSessionId(), WorktreeId: a.GetWorktreeId(), AgentId: a.GetId()}
	f.terms.mu.Unlock()
	return &avenv1.AgentCaller{SessionId: a.GetSessionId(), AgentId: a.GetId()}
}

func TestAgentStartFollowsTheLimits(t *testing.T) {
	f := newFixture(t, Options{})
	ctx := context.Background()

	// Depth follows parent_agent_id: agent start counts like worker-start.
	a1 := f.agentStart(t, coord)
	a2 := f.agentStart(t, a1)
	if _, err := f.cmd(t, a2, startAgent(&avenv1.StartAgentRequest{Kind: "codex"})); err == nil || !strings.Contains(err.Error(), "2 deep") {
		t.Fatalf("agent start at depth 3: %v", err)
	}
	if _, err := f.cmd(t, a2, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s"})); err == nil || !strings.Contains(err.Error(), "2 deep") {
		t.Fatalf("worker-start at depth 3: %v", err)
	}
	d, _ := f.startWorker(t, a1, "from a started agent")
	if d.GetDepth() != 2 {
		t.Fatalf("depth = %d, want 2", d.GetDepth())
	}

	// Free memory applies to agent start too.
	f.free = 1 << 30
	if _, err := f.cmd(t, coord, startAgent(&avenv1.StartAgentRequest{Kind: "codex"})); err == nil || !strings.Contains(err.Error(), "below the 2.0 GB threshold") {
		t.Fatalf("memory: %v", err)
	}
	f.free = 8 << 30

	// A hand-built frame cannot choose argv or skip permission prompts.
	for _, r := range []*avenv1.StartAgentRequest{
		{Kind: "claude-code", SkipPermissions: proto.Bool(true)},
		{Kind: "claude-code", SkipPermissions: proto.Bool(false)},
		{Kind: "shell", Argv: []string{"sh", "-c", "x"}},
		{Kind: "claude-code", Instant: true},
		{Kind: "claude-code", Cwd: "/"},
	} {
		if _, err := f.cmd(t, coord, startAgent(r)); err == nil {
			t.Errorf("accepted %v", r)
		}
	}
	for _, r := range f.ag.started {
		if r.SkipPermissions != nil || len(r.Argv) > 0 {
			t.Fatalf("started with %v", r)
		}
	}

	// The cap counts the caller's live agents, started either way.
	if _, err := f.s.SetSettings(ctx, &avenv1.SetOrchestrationSettingsRequest{MaxWorkers: proto.Uint32(2)}); err != nil {
		t.Fatal(err)
	}
	f.agentStart(t, coord) // coord now has a1 and this one
	if _, err := f.cmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s"})); err == nil || !strings.Contains(err.Error(), "2 of at most 2") {
		t.Fatalf("cap: %v", err)
	}
	f.ag.set(a1.AgentId, avenv1.AgentStatus_AGENT_STATUS_DONE, "")
	f.startWorker(t, coord, "room again")
}

func TestMaxWorkersHoldsUnderConcurrentStarts(t *testing.T) {
	f := newFixture(t, Options{})
	if _, err := f.s.SetSettings(context.Background(), &avenv1.SetOrchestrationSettingsRequest{MaxWorkers: proto.Uint32(1)}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	var mu sync.Mutex
	ok := 0
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := f.cmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s"})); err == nil {
				mu.Lock()
				ok++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if ok != 1 {
		t.Fatalf("%d starts passed a cap of 1", ok)
	}
}

func TestRestartSettlesOrphanedDispatches(t *testing.T) {
	f := newFixture(t, Options{})
	ctx := context.Background()
	gone, _ := f.startWorker(t, coord, "Gone")
	kept, _ := f.startWorker(t, coord, "Kept")
	// The restart: agents.New marked the first worker ERROR, without an
	// event; the second survived (an in-place hand-off).
	f.ag.mu.Lock()
	f.ag.agents[gone.GetWorkerAgentId()].Status = avenv1.AgentStatus_AGENT_STATUS_ERROR
	f.ag.agents[gone.GetWorkerAgentId()].StatusDetail = "ended by restart"
	f.ag.agents[kept.GetWorkerAgentId()].Status = avenv1.AgentStatus_AGENT_STATUS_WORKING
	f.ag.mu.Unlock()

	s2, err := New(ctx, f.s.db, f.bus, f.proj, f.ag, f.terms, f.s.opts)
	if err != nil {
		t.Fatal(err)
	}
	d, _ := s2.dispatch(ctx, gone.GetId())
	if d.GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_FAILED || !strings.HasPrefix(d.GetSummary(), "Ended by restart") {
		t.Fatalf("orphan = %v", d)
	}
	if d, _ := s2.dispatch(ctx, kept.GetId()); d.GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_RUNNING {
		t.Fatalf("live worker's dispatch = %v", d)
	}
	msgs, _ := s2.ListMessages(ctx, "agt_coord", 0)
	if len(msgs) != 1 || msgs[0].GetType() != avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_SYSTEM ||
		msgs[0].GetSubject() != "Ended by restart: Gone" || msgs[0].GetDispatchId() != gone.GetId() {
		t.Fatalf("messages = %v", msgs)
	}
	// Out of the cap: one running dispatch counts, the settled one not.
	n, _ := s2.running(ctx, &caller{sessionID: "ses_coord"})
	if n != 0 { // a session caller counts its dispatches; ses_coord has none of its own
		t.Fatalf("running = %d", n)
	}
	if n, _ := s2.running(ctx, &caller{agentID: "agt_coord"}); n != 1 {
		t.Fatalf("running = %d, want 1", n)
	}
}

func TestMessagesFollowDispatchRelations(t *testing.T) {
	f := newFixture(t, Options{})
	f.ag.add(&avenv1.Agent{Id: "agt_other", Kind: "claude-code", WorktreeId: "wt_coord", SessionId: "ses_other", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE})
	f.terms.sessions["ses_other"] = &avenv1.Session{Id: "ses_other", WorktreeId: "wt_coord", AgentId: "agt_other"}
	other := &avenv1.AgentCaller{SessionId: "ses_other", AgentId: "agt_other"}
	d, worker := f.startWorker(t, coord, "Task")
	child := f.agentStart(t, coord)
	msg := func(who *avenv1.AgentCaller, to string) error {
		_, err := f.cmd(t, who, sendMsg(&avenv1.SendOrchestrationMessage{To: to, Body: "hi"}))
		return err
	}
	for _, c := range []struct {
		who *avenv1.AgentCaller
		to  string
		ok  bool
	}{
		{coord, worker.AgentId, true},
		{coord, worker.SessionId, true},
		{coord, d.GetId(), true},
		{coord, child.AgentId, true},
		{worker, "agt_coord", true},
		{worker, d.GetId(), true},
		{child, "ses_coord", true},
		{coord, "agt_other", false},
		{coord, "ses_other", false},
		{worker, "agt_other", false},
		{worker, child.AgentId, false},
		{other, worker.AgentId, false},
		{other, d.GetId(), false},
		{other, "agt_coord", false},
	} {
		if err := msg(c.who, c.to); (err == nil) != c.ok {
			t.Errorf("%s → %s: err = %v, want ok %v", c.who.AgentId, c.to, err, c.ok)
		}
	}
	// Replies only to one's own messages.
	q := f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_QUESTION, Body: "Which?"})).GetOrchestrationMessage()
	if _, err := f.cmd(t, other, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_REPLY, ReplyTo: q.GetId(), Body: "x"})); err == nil {
		t.Fatal("replied to someone else's message")
	}
	// A claimed agent id must match the terminal's agent.
	if _, err := f.cmd(t, &avenv1.AgentCaller{SessionId: "ses_other", AgentId: "agt_coord"}, check()); err == nil {
		t.Fatal("caller claimed another terminal's agent")
	}

	// The switch: directing a worker stops; answers and reports go on.
	if _, err := f.s.SetSettings(context.Background(), &avenv1.SetOrchestrationSettingsRequest{AllowAgentActions: proto.Bool(false)}); err != nil {
		t.Fatal(err)
	}
	if err := msg(coord, worker.AgentId); err == nil || !strings.Contains(err.Error(), "Settings › Agents") {
		t.Fatalf("directed a worker with the switch off: %v", err)
	}
	if err := msg(coord, d.GetId()); err == nil {
		t.Fatal("directed a worker by dispatch with the switch off")
	}
	f.mustCmd(t, coord, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_REPLY, ReplyTo: q.GetId(), Body: "That one."}))
	if err := msg(worker, "agt_coord"); err != nil {
		t.Fatal(err)
	}
	f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE, Body: "done"}))
}

func TestNoticeWaitsForTheUser(t *testing.T) {
	f := newFixture(t, Options{TypingQuiet: 150 * time.Millisecond})
	_, worker := f.startWorker(t, coord, "Task")

	// The user typed a moment ago: no notice until they stop for a while.
	f.terms.userTyped("ses_coord", time.Now(), false)
	f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Body: "one"}))
	time.Sleep(60 * time.Millisecond)
	if w := f.terms.written("ses_coord"); len(w) != 0 {
		t.Fatalf("typed while the user typed: %q", w)
	}
	eventually(t, "notice after typing stops", func() bool { return len(f.terms.written("ses_coord")) == 2 })

	// A draft in the input line: never typed over, until it is gone.
	f.mustCmd(t, coord, check())
	f.terms.userTyped("ses_coord", time.Now().Add(-time.Hour), true)
	f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Body: "two"}))
	time.Sleep(400 * time.Millisecond)
	if w := f.terms.written("ses_coord"); len(w) != 2 {
		t.Fatalf("typed over a draft: %q", w)
	}
	f.terms.userTyped("ses_coord", time.Now().Add(-time.Hour), false)
	eventually(t, "notice once the draft is gone", func() bool { return len(f.terms.written("ses_coord")) == 4 })
}

func TestQuietIdleAgentsGetNoticesLater(t *testing.T) {
	f := newFixture(t, Options{QuietIdleGrace: 200 * time.Millisecond})
	f.ag.add(&avenv1.Agent{Id: "agt_codex", Kind: "codex", WorktreeId: "wt_coord", SessionId: "ses_codex", Status: avenv1.AgentStatus_AGENT_STATUS_WORKING})
	f.terms.sessions["ses_codex"] = &avenv1.Session{Id: "ses_codex", WorktreeId: "wt_coord", AgentId: "agt_codex"}
	cx := &avenv1.AgentCaller{SessionId: "ses_codex", AgentId: "agt_codex"}
	_, worker := f.startWorker(t, cx, "Task")
	f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Body: "hi"}))
	f.ag.set("agt_codex", avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
	time.Sleep(80 * time.Millisecond)
	if w := f.terms.written("ses_codex"); len(w) != 0 {
		t.Fatalf("typed into codex as soon as its output went quiet: %q", w)
	}
	eventually(t, "notice after the grace", func() bool { return len(f.terms.written("ses_codex")) == 2 })
}

func TestRemoveWorktreeLeavesLiveWorkAlone(t *testing.T) {
	f := newFixture(t, Options{})
	f.proj.wts = append(f.proj.wts,
		&avenv1.Worktree{Id: "wt_term", ProjectId: "prj_1", Path: "/w/term", Branch: "term"},
		&avenv1.Worktree{Id: "wt_agent", ProjectId: "prj_1", Path: "/w/agent", Branch: "agent"},
		&avenv1.Worktree{Id: "wt_closed", ProjectId: "prj_1", Path: "/w/closed", Branch: "closed"},
	)
	f.terms.sessions["ses_term"] = &avenv1.Session{Id: "ses_term", WorktreeId: "wt_term"}
	f.terms.sessions["ses_closed"] = &avenv1.Session{Id: "ses_closed", WorktreeId: "wt_closed", State: avenv1.SessionState_SESSION_STATE_EXITED}
	f.ag.add(&avenv1.Agent{Id: "agt_there", WorktreeId: "wt_agent", Status: avenv1.AgentStatus_AGENT_STATUS_WORKING})
	f.ag.add(&avenv1.Agent{Id: "agt_old", WorktreeId: "wt_closed", Status: avenv1.AgentStatus_AGENT_STATUS_DONE})
	rm := func(who *avenv1.AgentCaller, sel string) error {
		_, err := f.cmd(t, who, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_RemoveWorktree{RemoveWorktree: &avenv1.AgentRemoveWorktree{WorktreeId: sel, Force: true}}})
		return err
	}
	if err := rm(coord, "term"); err == nil || !strings.Contains(err.Error(), "open terminal") {
		t.Fatalf("live terminal: %v", err)
	}
	if err := rm(coord, "agent"); err == nil || !strings.Contains(err.Error(), "agt_there") {
		t.Fatalf("live agent: %v", err)
	}
	// A worker in a worktree of its own cannot remove its coordinator's.
	_, worker := f.startWorker(t, coord, "Task")
	f.terms.mu.Lock()
	delete(f.terms.sessions, "ses_coord")
	f.terms.mu.Unlock()
	f.ag.set("agt_coord", avenv1.AgentStatus_AGENT_STATUS_DONE, "")
	if err := rm(worker, "coord"); err == nil || !strings.Contains(err.Error(), "coordinator's worktree") {
		t.Fatalf("coordinator's worktree: %v", err)
	}
	if err := rm(coord, "closed"); err != nil {
		t.Fatal(err)
	}
}

func TestSettingsAndSkillsAreLocalOnly(t *testing.T) {
	f := newFixture(t, Options{})
	srv := rpc.NewTestServer(t)
	f.s.Register(srv)
	remote := rpc.Origin{Remote: true}
	ctx := context.Background()
	for _, fr := range []*avenv1.ClientFrame{
		{Call: &avenv1.ClientFrame_SetOrchestrationSettings{SetOrchestrationSettings: &avenv1.SetOrchestrationSettingsRequest{AllowAgentActions: proto.Bool(false)}}},
		{Call: &avenv1.ClientFrame_InstallAgentSkill{InstallAgentSkill: &avenv1.InstallAgentSkillRequest{Target: avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CODEX}}},
	} {
		if _, err := srv.CallAs(ctx, remote, fr); err == nil {
			t.Errorf("remote %T accepted", fr.GetCall())
		}
	}
	if st, _ := f.s.Settings(context.Background()); !st.GetAllowAgentActions() {
		t.Fatal("a remote call changed the switch")
	}
	if _, err := srv.CallAs(ctx, remote, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetOrchestrationSettings{GetOrchestrationSettings: &avenv1.GetOrchestrationSettingsRequest{}}}); err != nil {
		t.Fatalf("reading settings remotely: %v", err)
	}
}

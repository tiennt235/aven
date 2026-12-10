package agents

import (
	"context"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// fakeSetups holds running setups per worktree; finish ends one.
type fakeSetups struct {
	mu      sync.Mutex
	running map[string][]chan *avenv1.WorktreeSetup
}

func (f *fakeSetups) begin(wt string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.running == nil {
		f.running = map[string][]chan *avenv1.WorktreeSetup{}
	}
	f.running[wt] = []chan *avenv1.WorktreeSetup{}
}

func (f *fakeSetups) SetupWait(wt string) <-chan *avenv1.WorktreeSetup {
	f.mu.Lock()
	defer f.mu.Unlock()
	ws, ok := f.running[wt]
	if !ok {
		return nil
	}
	ch := make(chan *avenv1.WorktreeSetup, 1)
	f.running[wt] = append(ws, ch)
	return ch
}

func (f *fakeSetups) finish(wt string, code int) {
	f.mu.Lock()
	ws := f.running[wt]
	delete(f.running, wt)
	f.mu.Unlock()
	st := &avenv1.WorktreeSetup{State: avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_SUCCEEDED, ExitCode: int32(code)}
	if code != 0 {
		st.State = avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_FAILED
	}
	for _, ch := range ws {
		ch <- st
	}
}

func newSetupFixture(t *testing.T) (*fixture, *fakeSetups) {
	t.Helper()
	f := newFixture(t)
	fs := &fakeSetups{}
	f.svc.opts.Setups = fs
	return f, fs
}

func (f *fixture) created() int {
	f.terms.mu.Lock()
	defer f.terms.mu.Unlock()
	return len(f.terms.created)
}

// waitAgent polls until cond holds for the agent.
func (f *fixture) waitAgent(t *testing.T, id string, cond func(*avenv1.Agent) bool) *avenv1.Agent {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		a, err := f.svc.Get(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		if cond(a) {
			return a
		}
		if time.Now().After(deadline) {
			t.Fatalf("agent %s: condition not met: %v", id, a)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestStartWaitsForSetupThenStarts(t *testing.T) {
	fakeCLIs(t, "claude")
	f, fs := newSetupFixture(t)
	fs.begin("wt_1")

	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_1", Kind: KindClaudeCode, Prompt: "go", Cols: 100, Rows: 30})
	if a.SetupWait != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_WAITING || a.SessionId != "" ||
		a.Status != avenv1.AgentStatus_AGENT_STATUS_STARTING || a.StatusDetail != setupWaitDetail {
		t.Fatalf("waiting agent = %v", a)
	}
	if f.created() != 0 {
		t.Fatal("CLI started before setup ended")
	}
	fs.finish("wt_1", 0)
	got := f.waitAgent(t, a.Id, func(a *avenv1.Agent) bool { return a.SessionId != "" })
	if got.SetupWait != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_UNSPECIFIED || got.StatusDetail != "" {
		t.Fatalf("started agent = %v", got)
	}
	o := f.terms.last()
	if o.AgentID != a.Id || o.Cols != 100 || o.Rows != 30 || o.Argv[len(o.Argv)-1] != "go" {
		t.Fatalf("create options = %+v", o)
	}
}

func TestStartWithoutSetupStartsAtOnce(t *testing.T) {
	fakeCLIs(t, "claude")
	f, _ := newSetupFixture(t)
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_1", Kind: KindClaudeCode})
	if a.SessionId == "" || a.SetupWait != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_UNSPECIFIED {
		t.Fatalf("agent = %v", a)
	}
}

func TestSetupFailureLeavesAgentUnstarted(t *testing.T) {
	fakeCLIs(t, "claude")
	f, fs := newSetupFixture(t)
	fs.begin("wt_1")
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_1", Kind: KindClaudeCode, Prompt: "go"})
	fs.finish("wt_1", 2)

	got := f.waitAgent(t, a.Id, func(a *avenv1.Agent) bool { return a.SetupWait == avenv1.AgentSetupWait_AGENT_SETUP_WAIT_FAILED })
	if got.Status != avenv1.AgentStatus_AGENT_STATUS_ERROR || got.SessionId != "" || !strings.Contains(got.StatusDetail, "exit code 2") {
		t.Fatalf("failed agent = %v", got)
	}
	if f.created() != 0 {
		t.Fatal("CLI started after a failed setup")
	}

	// Start anyway.
	now, err := f.svc.StartNow(context.Background(), &avenv1.StartAgentNowRequest{AgentId: a.Id})
	if err != nil {
		t.Fatal(err)
	}
	if now.SessionId == "" || now.SetupWait != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_UNSPECIFIED || now.Status != avenv1.AgentStatus_AGENT_STATUS_STARTING {
		t.Fatalf("started anyway = %v", now)
	}
	if o := f.terms.last(); o.Argv[len(o.Argv)-1] != "go" {
		t.Fatalf("prompt lost: %q", o.Argv)
	}
	// Not waiting any more: refused.
	_, err = f.svc.StartNow(context.Background(), &avenv1.StartAgentNowRequest{AgentId: a.Id})
	if e, ok := err.(*rpc.Error); !ok || e.Code != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("second start_agent_now: %v", err)
	}
}

func TestStartNowWhileWaitingAndStop(t *testing.T) {
	fakeCLIs(t, "claude")
	f, fs := newSetupFixture(t)
	fs.begin("wt_1")
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_1", Kind: KindClaudeCode})
	b := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_1", Kind: KindClaudeCode})

	// a starts now, before setup ends; its later end starts nothing twice.
	if _, err := f.svc.StartNow(context.Background(), &avenv1.StartAgentNowRequest{AgentId: a.Id}); err != nil {
		t.Fatal(err)
	}
	// b is stopped while waiting: it never starts.
	if err := f.svc.Stop(context.Background(), b.Id); err != nil {
		t.Fatal(err)
	}
	got := f.waitStatus(t, b.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	if got.SetupWait != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_UNSPECIFIED || got.StatusDetail != "stopped" {
		t.Fatalf("stopped = %v", got)
	}
	fs.finish("wt_1", 0)
	time.Sleep(50 * time.Millisecond)
	if n := f.created(); n != 1 {
		t.Fatalf("%d sessions created, want 1", n)
	}
}

func TestStartAgentNowHandler(t *testing.T) {
	fakeCLIs(t, "claude")
	f, fs := newSetupFixture(t)
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	fs.begin("wt_1")
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{WorktreeId: "wt_1", Kind: KindClaudeCode}}})
	a := r.GetAgent()
	if a.GetSetupWait() != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_WAITING {
		t.Fatalf("start_agent: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgentNow{StartAgentNow: &avenv1.StartAgentNowRequest{AgentId: a.GetId()}}})
	if r.GetAgent().GetSessionId() == "" {
		t.Fatalf("start_agent_now: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgentNow{StartAgentNow: &avenv1.StartAgentNowRequest{AgentId: "agt_nope"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown agent: %v", r)
	}
}

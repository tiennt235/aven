package rpc_test

import (
	"context"
	"path/filepath"
	"regexp"
	"runtime"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/orchestration"
	"github.com/tiennt235/aven/daemon/internal/projects"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/store"
)

var tokenLine = regexp.MustCompile(`token=([A-Za-z0-9_-]+)`)

// An agent stopped over agent_command by the agent that started it records
// who stopped it and stays listed; one the user stops (stop_agent) goes.
func TestStoppedByAgentKeepsSession(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell agents")
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	db, bus, dir := store.OpenTest(t), events.New(), t.TempDir()
	proj, err := projects.New(ctx, db, bus, projects.Options{WorktreeRoot: filepath.Join(dir, "wt")})
	if err != nil {
		t.Fatal(err)
	}
	terms := sessions.New(bus, proj)
	t.Cleanup(terms.Close)
	ag, err := agents.New(ctx, db, bus, terms, agents.Options{AvendPath: "/bin/true", DataDir: filepath.Join(dir, "data"), Worktrees: proj, Setups: proj})
	if err != nil {
		t.Fatal(err)
	}
	orch, err := orchestration.New(ctx, db, bus, proj, ag, terms, orchestration.Options{})
	if err != nil {
		t.Fatal(err)
	}
	srv := rpc.NewTestServer(t)
	terms.Register(srv)
	ag.Register(srv)
	orch.Register(srv)
	c := rpc.StartTest(t, srv)

	call := func(f *avenv1.ClientFrame) *avenv1.ServerFrame {
		t.Helper()
		r := c.Call(f)
		if r.GetError() != nil {
			t.Fatal(r.GetError())
		}
		return r
	}
	start := func(parent string) *avenv1.Agent {
		t.Helper()
		return call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{
			Kind: "shell", Instant: true, Cwd: dir, ParentAgentId: parent, Argv: []string{"/bin/sh", "-c", `echo "token=$AVEN_SESSION_TOKEN"; exec sleep 60`},
		}}}).GetAgent()
	}
	done := func(id string) *avenv1.Agent {
		t.Helper()
		for end := time.Now().Add(10 * time.Second); time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
			if a, err := ag.Get(ctx, id); err == nil && a.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_DONE {
				return a
			}
		}
		t.Fatalf("%s did not end", id)
		return nil
	}

	coord := start("")
	var token string
	for end := time.Now().Add(10 * time.Second); token == "" && time.Now().Before(end); time.Sleep(20 * time.Millisecond) {
		out, err := terms.Tail(coord.GetSessionId(), 4096)
		if err != nil {
			t.Fatal(err)
		}
		if m := tokenLine.FindSubmatch(out.Data); m != nil {
			token = string(m[1])
		}
	}
	child, mine := start(coord.GetId()), start(coord.GetId())
	call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AgentCommand{AgentCommand: &avenv1.AgentCommandRequest{
		Caller:  &avenv1.AgentCaller{SessionId: coord.GetSessionId(), SessionToken: token},
		Command: &avenv1.AgentCommandRequest_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: child.GetId()}},
	}}})
	call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: mine.GetId()}}})

	if a := done(child.GetId()); a.GetStoppedByAgentId() != coord.GetId() || a.GetStoppedAtUnixMs() == 0 || !a.GetEndedOnPurpose() {
		t.Fatalf("stopped by an agent: %v", a)
	}
	if a := done(mine.GetId()); a.GetStoppedByAgentId() != "" || a.GetStoppedAtUnixMs() != 0 {
		t.Fatalf("stopped by the user: %v", a)
	}
	// The user's goes about a second after its exit; by then the other would have too.
	listed := func(id string) *avenv1.Session {
		for _, s := range call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{Instant: true}}}).GetSessionList().GetSessions() {
			if s.GetId() == id {
				return s
			}
		}
		return nil
	}
	for end := time.Now().Add(10 * time.Second); listed(mine.GetSessionId()) != nil; time.Sleep(50 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the session of an agent the user stopped is still listed")
		}
	}
	if s := listed(child.GetSessionId()); s.GetState() != avenv1.SessionState_SESSION_STATE_EXITED || s.GetEndedBy() != avenv1.SessionEndReason_SESSION_END_REASON_CLOSED {
		t.Fatalf("session of the agent an agent stopped = %v", s)
	}
}

package orchestration

import (
	"context"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/interactions"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// newRecordingFixture is newFixture with an interaction recorder that
// resolves through the fixture's fakes.
func newRecordingFixture(t *testing.T) (*fixture, *interactions.Recorder) {
	t.Helper()
	var f *fixture
	rec := interactions.New(nil, interactions.Lookup{
		SessionWorktree: func(id string) string {
			if s, err := f.terms.Get(id); err == nil {
				return s.GetWorktreeId()
			}
			return ""
		},
		AgentWorktree: func(ctx context.Context, id string) string {
			if a, err := f.ag.Get(ctx, id); err == nil {
				return a.GetWorktreeId()
			}
			return ""
		},
		WorktreeProject: func(ctx context.Context, id string) string {
			list, _ := f.proj.ListWorktrees(ctx, nil)
			for _, wt := range list {
				if wt.GetId() == id {
					return wt.GetProjectId()
				}
			}
			return ""
		},
	})
	f = newFixture(t, Options{Interactions: rec})
	return f, rec
}

func verbs(list []*avenv1.Interaction) []avenv1.InteractionVerb {
	out := make([]avenv1.InteractionVerb, len(list))
	for i, it := range list {
		out[i] = it.GetVerb()
	}
	return out
}

func TestCommandsRecordInteractions(t *testing.T) {
	f, rec := newRecordingFixture(t)

	// Opened: a worker (dispatch, agent, its session, the task title).
	d, worker := f.startWorker(t, coord, "Fix the login page")
	// Opened: a terminal beside the coordinator.
	sess := f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_OpenTerminal{OpenTerminal: &avenv1.OpenTerminal{Title: "pnpm dev"}}}).GetSession()
	// Typed into the shell; the text is never kept.
	f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_TerminalSend{TerminalSend: &avenv1.TerminalSend{SessionId: "ses_shell", Text: "export TOKEN=hunter2", Enter: true}}})
	// Messaged: the worker asks its coordinator.
	f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_QUESTION, Subject: "Run the full\nauth suite?", Body: "secret body"}))
	// Not interactions: a check, and a list.
	f.mustCmd(t, coord, check())
	// Closed: the terminal it opened.
	f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: sess.GetId()}}})
	// Stopped: the worker's dispatch.
	f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StopDispatch{StopDispatch: &avenv1.StopDispatchRequest{DispatchId: d.GetId()}}})

	list := rec.List("prj_1", 0)
	want := []avenv1.InteractionVerb{
		avenv1.InteractionVerb_INTERACTION_VERB_OPENED,
		avenv1.InteractionVerb_INTERACTION_VERB_OPENED,
		avenv1.InteractionVerb_INTERACTION_VERB_TYPED,
		avenv1.InteractionVerb_INTERACTION_VERB_MESSAGED,
		avenv1.InteractionVerb_INTERACTION_VERB_CLOSED,
		avenv1.InteractionVerb_INTERACTION_VERB_STOPPED,
	}
	got := verbs(list)
	if len(got) != len(want) {
		t.Fatalf("verbs %v, want %v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("verbs %v, want %v", got, want)
		}
	}
	for _, it := range list {
		if it.GetSource() != avenv1.InteractionSource_INTERACTION_SOURCE_AGENT || it.GetProjectId() != "prj_1" {
			t.Fatalf("source/project: %v", it)
		}
	}
	w := list[0]
	if w.GetCallerAgentId() != "agt_coord" || w.GetTargetDispatchId() != d.GetId() || w.GetTargetAgentId() != d.GetWorkerAgentId() || w.GetTargetSessionId() == "" || w.GetPreview() != "Fix the login page" {
		t.Fatalf("worker start: %v", w)
	}
	if list[1].GetTargetSessionId() != sess.GetId() || list[1].GetCallerWorktreeId() != "wt_coord" {
		t.Fatalf("open terminal: %v", list[1])
	}
	if list[2].GetTargetSessionId() != "ses_shell" || list[2].GetPreview() != "" {
		t.Fatalf("typed: %v", list[2])
	}
	m := list[3]
	if m.GetMessageType() != avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_QUESTION || m.GetCallerAgentId() != worker.GetAgentId() ||
		m.GetTargetAgentId() != "agt_coord" || m.GetTargetDispatchId() != d.GetId() || m.GetPreview() != "Run the full auth suite?" || m.GetMessageId() == "" {
		t.Fatalf("message: %v", m)
	}
	if list[5].GetTargetDispatchId() != d.GetId() {
		t.Fatalf("stop dispatch: %v", list[5])
	}
}

func TestCommandOnItselfOrFailedIsNotRecorded(t *testing.T) {
	f, rec := newRecordingFixture(t)
	// Typing into its own terminal: no edge.
	f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_TerminalSend{TerminalSend: &avenv1.TerminalSend{SessionId: "current", Text: "x"}}})
	// A refused command: nothing happened.
	if _, err := f.cmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_TerminalSend{TerminalSend: &avenv1.TerminalSend{SessionId: "ses_nope", Text: "x"}}}); err == nil {
		t.Fatal("typing into a missing terminal worked")
	}
	if got := rec.List("", 0); len(got) != 0 {
		t.Fatalf("recorded: %v", got)
	}
}

// The handler over the wire: agent_command records, list_interactions
// returns it.
func TestInteractionsOverRPC(t *testing.T) {
	f, rec := newRecordingFixture(t)
	srv := rpc.NewTestServer(t)
	f.s.Register(srv)
	rec.Register(srv)
	f.bus.Register(srv)
	c := rpc.StartTest(t, srv)
	c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AgentCommand{AgentCommand: &avenv1.AgentCommandRequest{
		Caller:  coordFromTerminal,
		Command: &avenv1.AgentCommandRequest_TerminalSend{TerminalSend: &avenv1.TerminalSend{SessionId: "ses_shell", Text: "ls", Enter: true}},
	}}})
	resp := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListInteractions{ListInteractions: &avenv1.ListInteractionsRequest{ProjectId: "prj_1"}}})
	list := resp.GetInteractionList().GetInteractions()
	if len(list) != 1 || list[0].GetVerb() != avenv1.InteractionVerb_INTERACTION_VERB_TYPED || list[0].GetCallerSessionId() != "ses_coord" || list[0].GetTargetSessionId() != "ses_shell" {
		t.Fatalf("list_interactions: %v", resp)
	}
}

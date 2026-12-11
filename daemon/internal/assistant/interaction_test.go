package assistant

import (
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestActionInteraction(t *testing.T) {
	start := actionInteraction(
		&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{WorktreeId: "wt_1"}}},
		&avenv1.ServerFrame{Body: &avenv1.ServerFrame_Agent{Agent: &avenv1.Agent{Id: "agt_1", SessionId: "ses_1"}}},
	)
	if start.GetVerb() != avenv1.InteractionVerb_INTERACTION_VERB_OPENED || start.GetTargetAgentId() != "agt_1" || start.GetTargetSessionId() != "ses_1" ||
		start.GetSource() != avenv1.InteractionSource_INTERACTION_SOURCE_ASSISTANT {
		t.Fatalf("start: %v", start)
	}
	typed := actionInteraction(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteSession{WriteSession: &avenv1.WriteSessionRequest{SessionId: "ses_1", Data: []byte("secret\r")}}}, &avenv1.ServerFrame{})
	if typed.GetVerb() != avenv1.InteractionVerb_INTERACTION_VERB_TYPED || typed.GetTargetSessionId() != "ses_1" || typed.GetPreview() != "" {
		t.Fatalf("typed: %v", typed)
	}
	stop := actionInteraction(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: "agt_1"}}}, &avenv1.ServerFrame{})
	if stop.GetVerb() != avenv1.InteractionVerb_INTERACTION_VERB_STOPPED || stop.GetTargetAgentId() != "agt_1" {
		t.Fatalf("stop: %v", stop)
	}
	if it := actionInteraction(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateWorktree{CreateWorktree: &avenv1.CreateWorktreeRequest{}}}, &avenv1.ServerFrame{}); it != nil {
		t.Fatalf("worktree: %v", it)
	}
}

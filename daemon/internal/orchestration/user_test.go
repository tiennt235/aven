package orchestration

import (
	"context"
	"errors"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// user is `aven` run outside an Aven terminal.
var user = &avenv1.AgentCaller{User: true}

const typeReply = avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_REPLY

func codeOf(err error) avenv1.ErrorCode {
	var re *rpc.Error
	if errors.As(err, &re) {
		return re.Code
	}
	return avenv1.ErrorCode_ERROR_CODE_UNSPECIFIED
}

// The user messages an agent from a plain terminal: the message is from
// the user, the agent's notice says so, and its check shows it.
func TestUserMessagesAnAgent(t *testing.T) {
	f, rec := newRecordingFixture(t)
	m := f.mustCmd(t, user, sendMsg(&avenv1.SendOrchestrationMessage{To: "agt_coord", Subject: "Updater", Body: "The updater never retries; see the note."})).GetOrchestrationMessage()
	if !m.GetFromUser() || m.GetFromAgentId() != "" || m.GetFromSessionId() != "" || m.GetToAgentId() != "agt_coord" || m.GetToUser() || m.GetDispatchId() != "" {
		t.Fatalf("message %v", m)
	}
	eventually(t, "the notice", func() bool { return len(f.terms.written("ses_coord")) == 2 })
	if w := f.terms.written("ses_coord"); w[0] != NoticeText(1, 1) || !strings.Contains(w[0], "from the user") {
		t.Fatalf("notice %q", w)
	}
	got := f.mustCmd(t, coord, check()).GetOrchestrationMessageList().GetMessages()
	if len(got) != 1 || got[0].GetId() != m.GetId() || !got[0].GetFromUser() {
		t.Fatalf("coordinator's check: %v", got)
	}
	// For the project graph: the user messaged the agent.
	list := rec.List("prj_1", 0)
	if len(list) != 1 || list[0].GetSource() != avenv1.InteractionSource_INTERACTION_SOURCE_USER || list[0].GetVerb() != avenv1.InteractionVerb_INTERACTION_VERB_MESSAGED ||
		list[0].GetTargetAgentId() != "agt_coord" || list[0].GetCallerSessionId() != "" || list[0].GetCallerAgentId() != "" || list[0].GetMessageId() != m.GetId() {
		t.Fatalf("interactions: %v", list)
	}
	// Logged as the user's.
	var n int
	if err := f.s.db.QueryRow(`SELECT COUNT(*) FROM agent_actions WHERE caller_user = 1 AND command = 'send_message'`).Scan(&n); err != nil || n != 1 {
		t.Fatalf("agent_actions: %d, %v", n, err)
	}
}

// Mixed unread messages: the notice counts the user's.
func TestNoticeCountsTheUsersMessages(t *testing.T) {
	if got := NoticeText(3, 1); got != "You have 3 orchestration messages, 1 from the user. Run `aven orchestration check`." {
		t.Fatal(got)
	}
	if got := NoticeText(2, 2); got != "You have 2 orchestration messages from the user. Run `aven orchestration check`." {
		t.Fatal(got)
	}
	if got := NoticeText(1, 0); got != "You have 1 orchestration message. Run `aven orchestration check`." {
		t.Fatal(got)
	}
}

// The agent replies; the reply goes to the user (the app's inbox), never
// typed into a terminal, and `aven orchestration check` outside a terminal
// reads it.
func TestUserReadsReplies(t *testing.T) {
	f := newFixture(t, Options{})
	m := f.mustCmd(t, user, sendMsg(&avenv1.SendOrchestrationMessage{To: "ses_coord", Body: "Which branch?"})).GetOrchestrationMessage()
	if m.GetToAgentId() != "agt_coord" || m.GetToSessionId() != "ses_coord" {
		t.Fatalf("to a terminal running an agent: %v", m)
	}
	f.mustCmd(t, coord, check())
	r := f.mustCmd(t, coord, sendMsg(&avenv1.SendOrchestrationMessage{Type: typeReply, ReplyTo: m.GetId(), Body: "master"})).GetOrchestrationMessage()
	if !r.GetToUser() || r.GetToAgentId() != "" || r.GetToSessionId() != "" || r.GetFromAgentId() != "agt_coord" {
		t.Fatalf("reply %v", r)
	}
	// Not the coordinator's, nor a shell's.
	if got := f.mustCmd(t, coord, check()).GetOrchestrationMessageList().GetMessages(); len(got) != 0 {
		t.Fatalf("the coordinator got the reply: %v", got)
	}
	got := f.mustCmd(t, user, check()).GetOrchestrationMessageList().GetMessages()
	if len(got) != 1 || got[0].GetId() != r.GetId() || got[0].GetBody() != "master" {
		t.Fatalf("user's check: %v", got)
	}
	if got := f.mustCmd(t, user, check()).GetOrchestrationMessageList().GetMessages(); len(got) != 0 {
		t.Fatalf("read twice: %v", got)
	}
	// The user answers the reply in turn: back to the agent.
	back := f.mustCmd(t, user, sendMsg(&avenv1.SendOrchestrationMessage{Type: typeReply, ReplyTo: r.GetId(), Body: "thanks"})).GetOrchestrationMessage()
	if back.GetToAgentId() != "agt_coord" || !back.GetFromUser() {
		t.Fatalf("user's reply %v", back)
	}
	// The user replies only to its own messages, agents only to theirs.
	if _, err := f.cmd(t, user, sendMsg(&avenv1.SendOrchestrationMessage{Type: typeReply, ReplyTo: m.GetId(), Body: "x"})); err == nil {
		t.Fatal("the user replied to its own message")
	}
	if _, err := f.cmd(t, &avenv1.AgentCaller{SessionId: "ses_shell"}, sendMsg(&avenv1.SendOrchestrationMessage{Type: typeReply, ReplyTo: r.GetId(), Body: "x"})); err == nil {
		t.Fatal("a shell replied to the user's message")
	}
	// Nothing is typed into a terminal for a message to the user.
	if w := f.terms.written("ses_shell"); len(w) != 0 {
		t.Fatalf("typed into the shell: %q", w)
	}
	// The app's listing carries to_user and from_user.
	list, err := f.s.ListMessages(context.Background(), "", 0)
	if err != nil {
		t.Fatal(err)
	}
	var toUser, fromUser int
	for _, m := range list {
		if m.GetToUser() {
			toUser++
		}
		if m.GetFromUser() {
			fromUser++
		}
	}
	if toUser != 1 || fromUser != 2 {
		t.Fatalf("listed %d to and %d from the user", toUser, fromUser)
	}
}

// A dispatch means its worker; any agent or terminal of the machine is the
// user's to message, without the agents' switch.
func TestUserMessagesWorkersAndTerminals(t *testing.T) {
	f := newFixture(t, Options{})
	d, _ := f.startWorker(t, coord, "Task")
	if _, err := f.s.SetSettings(context.Background(), &avenv1.SetOrchestrationSettingsRequest{AllowAgentActions: new(bool)}); err != nil {
		t.Fatal(err)
	}
	m := f.mustCmd(t, user, sendMsg(&avenv1.SendOrchestrationMessage{To: d.GetId(), Body: "Also update the docs."})).GetOrchestrationMessage()
	if m.GetToAgentId() != d.GetWorkerAgentId() || m.GetDispatchId() != "" {
		t.Fatalf("to a dispatch: %v", m)
	}
	m = f.mustCmd(t, user, sendMsg(&avenv1.SendOrchestrationMessage{To: "ses_shell", Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_QUESTION, Body: "Done?"})).GetOrchestrationMessage()
	if m.GetToSessionId() != "ses_shell" || m.GetToAgentId() != "" {
		t.Fatalf("to a shell: %v", m)
	}
	// Outside a terminal, list is every dispatch.
	if l := f.mustCmd(t, user, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_ListDispatches{ListDispatches: &avenv1.ListDispatchesRequest{}}}).GetDispatchList().GetDispatches(); len(l) != 1 {
		t.Fatalf("list: %v", l)
	}
	for name, r := range map[string]*avenv1.SendOrchestrationMessage{
		"no --to":     {Body: "x"},
		"worker-done": {Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE, Body: "x"},
		"escalation":  {Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_ESCALATION, To: "agt_coord", Body: "x"},
		"missing":     {To: "agt_nope", Body: "x"},
		"empty":       {To: "agt_coord"},
	} {
		if _, err := f.cmd(t, user, sendMsg(r)); err == nil {
			t.Errorf("%s: sent", name)
		}
	}
}

// Outside a terminal, nothing that starts, stops or types into things.
func TestUserMayNotChangeThings(t *testing.T) {
	f := newFixture(t, Options{})
	d, _ := f.startWorker(t, coord, "Task")
	created := len(f.proj.created)
	for name, req := range map[string]*avenv1.AgentCommandRequest{
		"worker-start":    workerStart(&avenv1.WorkerStart{TaskTitle: "x", Spec: "y", Worktree: "wt_coord"}),
		"terminal send":   {Command: &avenv1.AgentCommandRequest_TerminalSend{TerminalSend: &avenv1.TerminalSend{SessionId: "ses_shell", Text: "rm -rf /", Enter: true}}},
		"terminal open":   {Command: &avenv1.AgentCommandRequest_OpenTerminal{OpenTerminal: &avenv1.OpenTerminal{WorktreeId: "wt_coord"}}},
		"terminal close":  {Command: &avenv1.AgentCommandRequest_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: "ses_shell"}}},
		"agent start":     {Command: &avenv1.AgentCommandRequest_StartAgent{StartAgent: &avenv1.StartAgentRequest{WorktreeId: "wt_coord", Kind: "claude-code"}}},
		"agent stop":      {Command: &avenv1.AgentCommandRequest_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: "agt_coord"}}},
		"worktree create": {Command: &avenv1.AgentCommandRequest_CreateWorktree{CreateWorktree: &avenv1.CreateWorktreeRequest{ProjectId: "prj_1", Name: "x"}}},
		"worktree remove": {Command: &avenv1.AgentCommandRequest_RemoveWorktree{RemoveWorktree: &avenv1.AgentRemoveWorktree{WorktreeId: "wt_coord", Force: true}}},
		"dispatch stop":   {Command: &avenv1.AgentCommandRequest_StopDispatch{StopDispatch: &avenv1.StopDispatchRequest{DispatchId: d.GetId()}}},
	} {
		_, err := f.cmd(t, user, req)
		if codeOf(err) != avenv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED || !strings.Contains(err.Error(), "inside an Aven terminal, or use the app") {
			t.Errorf("%s: %v", name, err)
		}
	}
	if w := f.terms.written("ses_shell"); len(w) != 0 {
		t.Fatalf("typed: %q", w)
	}
	if len(f.ag.started) != 1 || len(f.ag.stopped) != 0 || len(f.proj.created) != created || len(f.proj.removed) != 0 || len(f.terms.killed) != 0 {
		t.Fatal("the user caller changed something")
	}
}

func TestUserCallerIsLocalAndClaimsNothing(t *testing.T) {
	f := newFixture(t, Options{})
	remote := rpc.WithOrigin(context.Background(), rpc.Origin{Remote: true, DeviceID: "dev_phone"})
	req := sendMsg(&avenv1.SendOrchestrationMessage{To: "agt_coord", Body: "x"})
	req.Caller = user
	if _, err := f.s.Command(remote, req); codeOf(err) != avenv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED {
		t.Fatalf("from a paired device: %v", err)
	}
	req.Caller = &avenv1.AgentCaller{User: true, SessionId: "ses_coord", SessionToken: tokenOf("ses_coord")}
	if _, err := f.s.Command(context.Background(), req); err == nil {
		t.Fatal("a user caller that also names a terminal")
	}
	// No caller at all (an `aven` before the user caller): the old error.
	req.Caller = &avenv1.AgentCaller{}
	if _, err := f.s.Command(context.Background(), req); err == nil || !strings.Contains(err.Error(), "AVEN_SESSION_ID is not set") {
		t.Fatalf("no caller: %v", err)
	}
}

// A terminal or agent identity needs the terminal's token: a claim with a
// missing or wrong one is refused, not taken for the user.
func TestCallerIdentityNeedsTheToken(t *testing.T) {
	f := newFixture(t, Options{})
	_, worker := f.startWorker(t, coord, "Task")
	run := func(who *avenv1.AgentCaller) error {
		req := check()
		req.Caller = who
		_, err := f.s.Command(context.Background(), req)
		return err
	}
	for name, who := range map[string]*avenv1.AgentCaller{
		"session, no token":               {SessionId: "ses_coord"},
		"session and agent, no token":     {SessionId: "ses_coord", AgentId: "agt_coord"},
		"agent alone, no token":           {AgentId: "agt_coord"},
		"wrong token":                     {SessionId: "ses_coord", AgentId: "agt_coord", SessionToken: "guess"},
		"another terminal's token":        {SessionId: "ses_coord", SessionToken: tokenOf("ses_shell")},
		"agent alone, another's token":    {AgentId: "agt_coord", SessionToken: tokenOf(worker.GetSessionId())},
		"a terminal that is gone":         {SessionId: "ses_gone", SessionToken: tokenOf("ses_gone")},
		"the worker's agent from coord's": {SessionId: "ses_coord", AgentId: worker.GetAgentId(), SessionToken: tokenOf("ses_coord")},
	} {
		if err := run(who); err == nil {
			t.Errorf("%s: believed", name)
		}
	}
	if err := run(&avenv1.AgentCaller{SessionId: "ses_coord"}); codeOf(err) != avenv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED || !strings.Contains(err.Error(), "AVEN_SESSION_TOKEN") {
		t.Fatalf("no token: %v", err)
	}
	// The right one, with or without the agent named.
	for _, who := range []*avenv1.AgentCaller{
		{SessionId: "ses_coord", AgentId: "agt_coord", SessionToken: tokenOf("ses_coord")},
		{SessionId: "ses_coord", SessionToken: tokenOf("ses_coord")},
		{AgentId: "agt_coord", SessionToken: tokenOf("ses_coord")},
	} {
		if err := run(who); err != nil {
			t.Errorf("%v: %v", who, err)
		}
	}
	// A refused claim does not become the user: a reply to the user is
	// not readable with the coordinator's id and no token.
	m := f.mustCmd(t, user, sendMsg(&avenv1.SendOrchestrationMessage{To: "agt_coord", Body: "q"})).GetOrchestrationMessage()
	f.mustCmd(t, coord, sendMsg(&avenv1.SendOrchestrationMessage{Type: typeReply, ReplyTo: m.GetId(), Body: "a"}))
	if err := run(&avenv1.AgentCaller{AgentId: "agt_coord"}); err == nil {
		t.Fatal("no token: believed")
	}
}

// Terminals handed over from a daemon before tokens have none in their
// environment: their claim is believed as before, until they end.
func TestLegacyTerminalWithoutToken(t *testing.T) {
	f := newFixture(t, Options{})
	f.terms.legacy["ses_coord"] = true
	f.terms.legacy["ses_shell"] = true
	for _, who := range []*avenv1.AgentCaller{{SessionId: "ses_coord", AgentId: "agt_coord"}, {AgentId: "agt_coord"}, {SessionId: "ses_shell"}} {
		req := check()
		req.Caller = who
		if _, err := f.s.Command(context.Background(), req); err != nil {
			t.Errorf("legacy %v: %v", who, err)
		}
	}
	// Still one agent per terminal, and no token where there is none.
	for _, who := range []*avenv1.AgentCaller{{SessionId: "ses_shell", AgentId: "agt_coord"}, {SessionId: "ses_coord", SessionToken: "x"}} {
		req := check()
		req.Caller = who
		if _, err := f.s.Command(context.Background(), req); err == nil {
			t.Errorf("legacy %v: believed", who)
		}
	}
	// A legacy coordinator still starts workers, whose terminals have tokens.
	d, worker := f.startWorker(t, coord, "Task")
	if d.GetCoordinatorAgentId() != "agt_coord" {
		t.Fatalf("dispatch %v", d)
	}
	f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Body: "hi"}))
	req := check()
	req.Caller = &avenv1.AgentCaller{SessionId: worker.GetSessionId(), AgentId: worker.GetAgentId()}
	if _, err := f.s.Command(context.Background(), req); err == nil {
		t.Fatal("a new terminal without its token: believed")
	}
}

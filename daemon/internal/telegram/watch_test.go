package telegram

import (
	"context"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
)

// replyTo is the message a sent message answers (0: none).
func (c call) replyTo() int64 {
	rp, _ := c.p["reply_parameters"].(map[string]any)
	v, _ := rp["message_id"].(float64)
	return int64(v)
}

// sentID is the id the fake gave the sendMessage call c (every
// sendMessage in these tests succeeds; ids count from 101).
func (h *harness) sentID(c call) int64 {
	h.t.Helper()
	for i, x := range h.tg.callsOf("sendMessage") {
		if x.str("text") == c.str("text") && x.replyTo() == c.replyTo() {
			return 101 + int64(i)
		}
	}
	h.t.Fatal("not sent")
	return 0
}

// sendInputCard has Ask Aven propose typing into agentID and returns the
// card's Run callback data.
func (h *harness) sendInputCard(actionID, agentID, sessionID string) string {
	h.t.Helper()
	h.aven.mu.Lock()
	if h.aven.actions == nil {
		h.aven.actions = map[string]*avenv1.AssistantAction{}
	}
	act := &avenv1.AssistantAction{Id: actionID, Tool: "send_agent_input", Title: "Send input to agent " + shortID(agentID),
		ParamsJson: `{"agent":"` + shortID(agentID) + `","agent_id":"` + agentID + `","session_id":"` + sessionID + `","text":"run the tests","submit":true}`}
	h.aven.actions[actionID] = act
	h.aven.mu.Unlock()
	h.asst.setReply(func(req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: act}})
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: &avenv1.AssistantMessage{Text: "Proposed."}}})
		return nil
	})
	h.tg.push(Update{Message: privateMsg(owner, "tell "+shortID(agentID)+" to run the tests")})
	card := h.tg.wait("sendMessage", textHas("Send input to agent "+shortID(agentID)))
	return card.button("Run")
}

// pressRun presses Run on the card with id msgID and waits for its result.
func (h *harness) pressRun(data string, msgID int64, want string) {
	h.t.Helper()
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "run" + shortID(data), From: owner, Data: data, Message: &Message{MessageID: msgID, Chat: Chat{ID: owner.ID, Type: "private"}}}})
	h.tg.wait("editMessageText", func(c call) bool { return c.num("message_id") == msgID && strings.Contains(c.str("text"), want) })
}

// agentSays publishes a state with a title and the CLI's last message.
func (h *harness) agentSays(a *avenv1.Agent, st avenv1.AgentStatus, detail, last string, onPurpose bool) {
	b := &avenv1.Agent{Id: a.Id, Kind: a.Kind, Title: "Fix login", WorktreeId: a.WorktreeId, SessionId: a.SessionId, Status: st,
		StatusDetail: detail, LastMessage: last, EndedOnPurpose: onPurpose, UpdatedAtUnixMs: time.Now().UnixMilli()}
	h.aven.setAgent(b)
	h.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentUpserted{AgentUpserted: b}})
}

func replyHarness(t *testing.T, edit ...func(*Options)) (*harness, *avenv1.Agent) {
	h := newHarness(t, append([]func(*Options){func(o *Options) { o.Settle = 60 * time.Millisecond }}, edit...)...)
	h.pair()
	a := newAgent("agt_rrrrrrrr1111", "wt_auth", "ses_r1")
	a.Status = avenv1.AgentStatus_AGENT_STATUS_IDLE
	h.aven.setAgent(a)
	h.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentUpserted{AgentUpserted: a}})
	return h, a
}

func TestReplyAfterRunGoesToTheCard(t *testing.T) {
	h, a := replyHarness(t)
	run := h.sendInputCard("act_in1", a.Id, a.SessionId)
	h.pressRun(run, 7, "The agent's reply will follow here.")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "**All 42 tests pass.**\n\nexport API_TOKEN=sk-livesecretsecretsecret123", false)
	r := h.tg.wait("sendMessage", textHas("Fix login replied"))
	text := r.str("text")
	if r.replyTo() != 7 {
		t.Fatalf("not a reply to the card: %v", r.p)
	}
	for _, want := range []string{"<b>Fix login replied</b> · <code>auth-fix</code>", "<b>All 42 tests pass.</b>", "[redacted]"} {
		if !strings.Contains(text, want) {
			t.Errorf("reply lacks %q:\n%s", want, text)
		}
	}
	if strings.Contains(text, "sk-livesecret") {
		t.Fatal("reply leaks the secret")
	}
	// Notifications are on: the Finished notice for the same change is not sent.
	h.tg.none("sendMessage", textHas("<b>Finished</b>"), "duplicate notice")
	if n := len(h.tg.callsOf("sendMessage")); n != 4 { // Paired, "…", the card, the reply
		t.Fatalf("%d messages", n)
	}
	// A reply to the reply types into the agent.
	h.tg.push(Update{Message: &Message{MessageID: 901, From: &owner, Chat: Chat{ID: owner.ID, Type: "private"}, Text: "thanks",
		ReplyToMessage: &Message{MessageID: h.sentID(r), Chat: Chat{ID: owner.ID}}}})
	h.tg.wait("sendMessage", textHas("Typed into the agent. Its reply will follow here."))
}

func TestReplyQuotesTheScreenWithoutALastMessage(t *testing.T) {
	h, a := replyHarness(t)
	h.aven.tails[a.SessionId] = "ran 3 tests\nok\n"
	h.pressRun(h.sendInputCard("act_in2", a.Id, a.SessionId), 7, "will follow")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "", false)
	r := h.tg.wait("sendMessage", textHas("Fix login replied"))
	if !strings.Contains(r.str("text"), "<pre>ran 3 tests\nok</pre>") || r.replyTo() != 7 {
		t.Fatalf("reply %v", r.p)
	}
}

func TestReplyNeedsInputHasTheOptions(t *testing.T) {
	h, a := replyHarness(t)
	h.aven.tails[a.SessionId] = "Do you want to run npm test?\r\n\x1b[36m❯\x1b[0m 1. Yes\r\n  2. No\r\n"
	h.pressRun(h.sendInputCard("act_in3", a.Id, a.SessionId), 7, "will follow")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "Run npm test?", "", false)
	r := h.tg.wait("sendMessage", textHas("Fix login needs input"))
	for _, want := range []string{"Run npm test?", "<pre>", "Reply to this message"} {
		if !strings.Contains(r.str("text"), want) {
			t.Errorf("lacks %q: %s", want, r.str("text"))
		}
	}
	if r.button("1. Yes") == "" || r.button("2. No") == "" || r.replyTo() != 7 {
		t.Fatalf("buttons %v", r.buttons())
	}
	h.tg.none("sendMessage", textHas("<b>Needs input</b>"), "duplicate notice")
}

func TestReplyFlapSendsNothingThenTheSettledState(t *testing.T) {
	h, a := replyHarness(t, func(o *Options) { o.Settle = 150 * time.Millisecond })
	h.pressRun(h.sendInputCard("act_in4", a.Id, a.SessionId), 7, "will follow")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "half", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "half", false)
	h.tg.none("sendMessage", textHas("Fix login"), "flap")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "all of it", false)
	r := h.tg.wait("sendMessage", textHas("Fix login replied"))
	if !strings.Contains(r.str("text"), "all of it") {
		t.Fatalf("reply %s", r.str("text"))
	}
}

func TestReplyTooFastToShowWorking(t *testing.T) {
	h, a := replyHarness(t)
	h.pressRun(h.sendInputCard("act_in5", a.Id, a.SessionId), 7, "will follow")
	// Idle before and after; only the last message changed.
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "Yes.", false)
	r := h.tg.wait("sendMessage", textHas("Fix login replied"))
	if !strings.Contains(r.str("text"), "Yes.") {
		t.Fatalf("reply %s", r.str("text"))
	}
}

func TestReplyTimeoutOnce(t *testing.T) {
	h, a := replyHarness(t, func(o *Options) { o.ReplyTimeout = 300 * time.Millisecond })
	h.pressRun(h.sendInputCard("act_in6", a.Id, a.SessionId), 7, "will follow")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	r := h.tg.wait("sendMessage", textHas("Still working after 300ms; stopped watching. /read r1111 shows its screen."))
	if r.replyTo() != 7 {
		t.Fatalf("timeout %v", r.p)
	}
	time.Sleep(400 * time.Millisecond)
	n := 0
	for _, c := range h.tg.callsOf("sendMessage") {
		if strings.Contains(c.str("text"), "Still working") {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("%d timeout messages", n)
	}
	// Not watched any more: settling is a plain notice.
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "late", false)
	h.tg.wait("sendMessage", textHas("<b>Finished</b>"))
	h.tg.none("sendMessage", textHas("Fix login replied"), "after the timeout")
}

func TestReplyNewerWatchReplacesTheOlder(t *testing.T) {
	h, a := replyHarness(t)
	run := h.sendInputCard("act_in7", a.Id, a.SessionId)
	h.pressRun(run, 7, "will follow")
	h.pressRun(run, 8, "will follow")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "done", false)
	r := h.tg.wait("sendMessage", textHas("Fix login replied"))
	if r.replyTo() != 8 {
		t.Fatalf("reply to %d, want the newer card", r.replyTo())
	}
	h.tg.none("sendMessage", func(c call) bool { return c.replyTo() == 7 }, "the older watch")
}

func TestRepliesWithNotificationsOff(t *testing.T) {
	h, a := replyHarness(t)
	off := true
	if _, err := h.s.SetSettings(context.Background(), true, false, &off, nil); err != nil {
		t.Fatal(err)
	}
	h.pressRun(h.sendInputCard("act_in8", a.Id, a.SessionId), 7, "will follow")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "done", false)
	h.tg.wait("sendMessage", textHas("Fix login replied"))
}

func TestRepliesSwitchOff(t *testing.T) {
	h, a := replyHarness(t)
	off := true
	st, err := h.s.SetSettings(context.Background(), true, false, nil, &off)
	if err != nil || !st.GetRepliesOff() || st.GetNotificationsOff() {
		t.Fatalf("%v %v", st, err)
	}
	run := h.sendInputCard("act_in9", a.Id, a.SessionId)
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "r9", From: owner, Data: run, Message: &Message{MessageID: 7, Chat: Chat{ID: owner.ID}}}})
	done := h.tg.wait("editMessageText", textHas("Done."))
	if strings.Contains(done.str("text"), "will follow") {
		t.Fatalf("promises a reply: %s", done.str("text"))
	}
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "done", false)
	// Notifications are on: the ordinary notice, not a reply.
	h.tg.wait("sendMessage", textHas("<b>Finished</b>"))
	h.tg.none("sendMessage", textHas("Fix login replied"), "replies off")
	// Turning replies off drops a pending watch.
	on := false
	if _, err := h.s.SetSettings(context.Background(), true, false, nil, &on); err != nil {
		t.Fatal(err)
	}
	h.pressRun(run, 8, "will follow")
	if _, err := h.s.SetSettings(context.Background(), true, false, nil, &off); err != nil {
		t.Fatal(err)
	}
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "again", false)
	h.tg.none("sendMessage", textHas("Fix login replied"), "replies turned off")
	// It survives a restart.
	h.stop()
	time.Sleep(50 * time.Millisecond)
	h.start()
	if !h.s.Status(context.Background()).GetRepliesOff() {
		t.Fatal("replies_off lost on restart")
	}
}

func TestReplyToAnAgentMessageIsWatched(t *testing.T) {
	h, a := replyHarness(t)
	h.aven.tails[a.SessionId] = "Which file?\n"
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "Which file?", "", false)
	notice := h.tg.wait("sendMessage", textHas("<b>Needs input</b>"))
	h.tg.push(Update{Message: &Message{MessageID: 900, From: &owner, Chat: Chat{ID: owner.ID, Type: "private"}, Text: "main.go",
		ReplyToMessage: &Message{MessageID: h.sentID(notice), Chat: Chat{ID: owner.ID}}}})
	h.tg.wait("sendMessage", textHas("Typed into the agent. Its reply will follow here."))
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", "Fixed main.go.", false)
	r := h.tg.wait("sendMessage", textHas("Fix login replied"))
	if r.replyTo() != 900 || !strings.Contains(r.str("text"), "Fixed main.go.") {
		t.Fatalf("reply %v", r.p)
	}
	// Within the edit window, the Finished edit of the notice is not made either.
	h.tg.none("editMessageText", textHas("<b>Finished</b>"), "duplicate notice")
}

func TestReplyStoppedOnPurposeSendsNothing(t *testing.T) {
	h, a := replyHarness(t)
	h.pressRun(h.sendInputCard("act_in10", a.Id, a.SessionId), 7, "will follow")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_DONE, "", "", true)
	h.tg.none("sendMessage", textHas("Fix login"), "stopped on purpose")
	// Not watched any more.
	h.s.notes.mu.Lock()
	n := len(h.s.notes.watches)
	h.s.notes.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d watches", n)
	}
}

// An interrupted turn has no reply: the last message is an older turn's.
func TestReplyInterruptedSendsNothing(t *testing.T) {
	h, a := replyHarness(t)
	h.pressRun(h.sendInputCard("act_in12", a.Id, a.SessionId), 7, "will follow")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "Older reply.", false)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, agents.InterruptedDetail, "Older reply.", false)
	h.tg.none("sendMessage", textHas("Older reply"), "interrupted")
}

func TestReplyForRemovedAgentStops(t *testing.T) {
	h, a := replyHarness(t)
	h.pressRun(h.sendInputCard("act_in11", a.Id, a.SessionId), 7, "will follow")
	h.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentRemoved{AgentRemoved: a.Id}})
	deadline := time.Now().Add(2 * time.Second)
	for {
		h.s.notes.mu.Lock()
		n := len(h.s.notes.watches)
		h.s.notes.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("watch kept after the agent went")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestReplyMessageSplitsLongReplies(t *testing.T) {
	h, a := replyHarness(t)
	h.pressRun(h.sendInputCard("act_in12", a.Id, a.SessionId), 7, "will follow")
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_WORKING, "", "", false)
	long := strings.Repeat("A line of the reply that goes on.\n", 200)
	h.agentSays(a, avenv1.AgentStatus_AGENT_STATUS_IDLE, "", long, false)
	h.tg.wait("sendMessage", textHas("Fix login replied"))
	time.Sleep(200 * time.Millisecond)
	var parts []call
	for _, c := range h.tg.callsOf("sendMessage") {
		if c.replyTo() == 7 {
			parts = append(parts, c)
		}
	}
	if len(parts) < 2 {
		t.Fatalf("%d parts", len(parts))
	}
	for _, p := range parts {
		if n := len([]rune(p.str("text"))); n > maxMessage {
			t.Fatalf("part of %d characters", n)
		}
	}
	if len(parts[len(parts)-1].buttons()) == 0 || len(parts[0].buttons()) != 0 {
		t.Fatal("buttons not on the last part only")
	}
}

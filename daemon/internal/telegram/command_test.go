package telegram

import (
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// A command card shows the command in full or has no Run, and settles with
// the output.
func TestCommandCard(t *testing.T) {
	h := newHarness(t)
	h.pair()
	long := strings.Repeat("x", 1600)
	h.asst.setReply(func(_ *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
		for id, c := range map[string]string{"act_cmd": "make test", "act_long": long} {
			_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: &avenv1.AssistantAction{Id: id, Tool: "run_command", Title: "Run a command " + id, ParamsJson: `{"command":"` + c + `","cwd":"~"}`}}})
		}
		_ = emit(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: &avenv1.AssistantMessage{Text: "Proposed."}}})
		return nil
	})
	h.aven.mu.Lock()
	h.aven.actions = map[string]*avenv1.AssistantAction{"act_cmd": {Tool: "run_command", ResultJson: `{"summary":"Exit code 2","output":"<boom>\n"}`}}
	h.aven.mu.Unlock()
	h.tg.push(Update{Message: privateMsg(owner, "test it")})
	if c := h.tg.wait("sendMessage", textHas("act_long")); len(c.buttons()) != 0 || !strings.Contains(c.str("text"), "too long to show") {
		t.Errorf("long command: %v", c)
	}
	card := h.tg.wait("sendMessage", textHas("act_cmd"))
	if !strings.Contains(card.str("text"), "make test") {
		t.Errorf("card %s", card.str("text"))
	}
	h.tg.push(Update{CallbackQuery: &CallbackQuery{ID: "o", From: owner, Data: card.button("Run"), Message: &Message{MessageID: 7, Chat: Chat{ID: owner.ID}}}})
	h.tg.wait("editMessageText", textHas("Exit code 2.\n<pre>&lt;boom&gt;</pre>"))
}

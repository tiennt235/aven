package rpc_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

const (
	takenLine = `{"parentUuid":null,"type":"user","uuid":"a","message":{"role":"user","content":"say QUICKSTOP"}}` + "\n"
	sentLine  = `{"parentUuid":null,"type":"user","uuid":"b","message":{"role":"user","content":"say hi"}}` + "\n"
	takenIn   = "────\n❯ say QUICKSTOP\n────\n  ⏵⏵ auto mode on"
	emptyIn   = "────\n❯ \n────\n  ⏵⏵ auto mode on"
)

func interruptedClaude(t *testing.T, id string) *avenv1.Agent {
	t.Helper()
	path := filepath.Join(t.TempDir(), "s1.jsonl")
	if err := os.WriteFile(path, []byte(takenLine), 0o600); err != nil {
		t.Fatal(err)
	}
	a := idleClaude(id)
	a.TranscriptPath, a.StatusDetail = path, "Interrupted"
	return a
}

func takeBack(agent string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_TakeBackAgentChat{TakeBackAgentChat: &avenv1.TakeBackAgentChatRequest{AgentId: agent}}}
}

// take_back_agent_chat clears the message from the terminal's input line
// with Esc Esc and answers its text; watch_agent_chat names the message and
// where it is, and keeps it out until the next one replaces it.
func TestTakeBackAgentChat(t *testing.T) {
	a := interruptedClaude(t, "agt_1")
	terms := &chatTerms{screen: takenIn, draft: true}
	escs := 0
	terms.onWrite = func(data string) string {
		if escs++; data == keyEsc && escs == 2 {
			return emptyIn
		}
		return takenIn
	}
	c, _ := panelService(t, terms, a)
	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
	st := nextChat(t, c, id).State
	if st.TakenBackIndex == nil || st.GetTakenBackIndex() != 0 || st.TakenBackInput != avenv1.TakenBackInput_TAKEN_BACK_INPUT_TEXT {
		t.Fatalf("state %v", st)
	}
	call := c.Send(takeBack("agt_1"))
	if r := c.Next(call); r.GetChatTakenBack().GetText() != "say QUICKSTOP" {
		t.Fatalf("take_back_agent_chat: %v", r)
	}
	if got := strings.Join(terms.took(), ","); got != "write:\x1b,write:\x1b" {
		t.Fatalf("typed %q", got)
	}
	st = nextChat(t, c, id).State
	if st.TakenBackIndex == nil || st.TakenBackInput != avenv1.TakenBackInput_TAKEN_BACK_INPUT_UNSPECIFIED || st.Draft {
		t.Fatalf("state once moved %v", st)
	}
	// The line is empty: Esc Esc there would open the rewind list.
	if r := c.Call(takeBack("agt_1")); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("second take back: %v", r)
	}
	if got := terms.took(); len(got) != 0 {
		t.Fatalf("typed %q", got)
	}
	f, err := os.OpenFile(a.TranscriptPath, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(sentLine); err != nil {
		t.Fatal(err)
	}
	f.Close()
	fr := nextChat(t, c, id)
	if !fr.Replace || len(fr.Messages) != 1 || fr.Messages[0].Text != "say hi" {
		t.Fatalf("after the next message: %v", fr)
	}
}

// Nothing is typed unless the agent is idle after an interrupt and its
// input line shows exactly the message.
func TestTakeBackAgentChatRefusals(t *testing.T) {
	for name, c := range map[string]struct {
		screen string
		edit   func(*avenv1.Agent)
	}{
		"edited since": {"────\n❯ say QUICKSTOP twice\n────", func(*avenv1.Agent) {}},
		"folded paste": {"────\n❯ [Pasted text #1 +11 lines]\n────", func(*avenv1.Agent) {}},
		"working":      {takenIn, func(a *avenv1.Agent) { a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_WORKING, "" }},
		"finished":     {takenIn, func(a *avenv1.Agent) { a.StatusDetail = "" }},
		"ended":        {takenIn, func(a *avenv1.Agent) { a.Status = avenv1.AgentStatus_AGENT_STATUS_DONE }},
	} {
		t.Run(name, func(t *testing.T) {
			a := interruptedClaude(t, "agt_1")
			c.edit(a)
			terms := &chatTerms{screen: c.screen, draft: true}
			cl, _ := panelService(t, terms, a)
			if r := cl.Call(takeBack("agt_1")); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
				t.Fatalf("take back: %v", r)
			}
			time.Sleep(10 * time.Millisecond)
			if got := terms.took(); len(got) != 0 {
				t.Fatalf("typed %q", got)
			}
		})
	}
}

package chat

import (
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

const rejected = `"The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed."`

// A stop during a tool call: the call reads as stopped, without the
// instructions Claude Code gives the model; one that finished stays as it
// was. The record becomes a notice, unless the user typed those words.
func TestClaudeStopped(t *testing.T) {
	msgs, _, _ := readAll(t, kindClaude, writeLines(t,
		`{"parentUuid":null,"type":"user","uuid":"u1","message":{"role":"user","content":"look"}}`,
		`{"parentUuid":"u1","type":"assistant","uuid":"a1","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"false"}}]}}`,
		`{"parentUuid":"a1","type":"user","uuid":"r1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"Exit code 1"}]}}`,
		`{"parentUuid":"r1","type":"assistant","uuid":"a2","message":{"id":"m2","role":"assistant","content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"sleep 60"}}]}}`,
		`{"parentUuid":"a2","type":"assistant","uuid":"a3","message":{"id":"m2","role":"assistant","content":[{"type":"tool_use","id":"t3","name":"Bash","input":{"command":"sleep 61"}}]}}`,
		`{"parentUuid":"a3","type":"user","uuid":"r2","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","is_error":true,"content":`+rejected+`}]}}`,
		`{"parentUuid":"r2","type":"user","uuid":"i1","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}`,
		`{"parentUuid":"i1","type":"user","uuid":"u2","promptSource":"typed","message":{"role":"user","content":"[Request interrupted by user]"}}`,
	)).Since(0, 0)
	equal(t, lines(msgs), []string{
		"user: look", "tool: Ran false [done] [failed]", "tool: Ran sleep 60 [done] [stopped]", "tool: Ran sleep 61 [done] [stopped]",
		"system: You stopped Claude Code", "user: [Request interrupted by user]",
	})
	if o := msgs[2].Tool.Output; o != "" {
		t.Fatalf("output %q", o)
	}
}

func TestInputOf(t *testing.T) {
	const rule = "\n────────\n  ⏵⏵ auto mode on"
	msg := &avenv1.ChatMessage{Text: "first line of the message\n    second, indented"}
	for _, c := range []struct {
		name, screen string
		m            *avenv1.ChatMessage
		want         avenv1.TakenBackInput
	}{
		{"all of it", "❯ old\n────────\n❯ first line of the message\n      second, indented" + rule, msg, avenv1.TakenBackInput_TAKEN_BACK_INPUT_TEXT},
		{"wrapped", "────────\n❯ first line of the\n  message\n      second, inden\n  ted" + rule, msg, avenv1.TakenBackInput_TAKEN_BACK_INPUT_TEXT},
		{"more typed after it", "❯ first line of the message\n      second, indented and more" + rule, msg, avenv1.TakenBackInput_TAKEN_BACK_INPUT_UNSPECIFIED},
		{"part of it", "❯ first line of the message" + rule, msg, avenv1.TakenBackInput_TAKEN_BACK_INPUT_UNSPECIFIED},
		{"empty", "❯ " + rule, msg, avenv1.TakenBackInput_TAKEN_BACK_INPUT_UNSPECIFIED},
		{"no input line", "Settings", msg, avenv1.TakenBackInput_TAKEN_BACK_INPUT_UNSPECIFIED},
		{"folded paste", "❯ [Pasted text #2 +11 lines]" + rule, msg, avenv1.TakenBackInput_TAKEN_BACK_INPUT_FOLDED},
		{"image", "❯ [Image #1] look" + rule, &avenv1.ChatMessage{Text: "[Image #1] look", Images: []*avenv1.ChatImage{{}}}, avenv1.TakenBackInput_TAKEN_BACK_INPUT_FOLDED},
	} {
		if got := inputOf(c.screen, c.m); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

package agents

import (
	"context"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Payloads below follow the hook input Claude Code 2.1.335 builds.
func TestClaudeHookEvents(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})

	W, N, I := avenv1.AgentStatus_AGENT_STATUS_WORKING, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, avenv1.AgentStatus_AGENT_STATUS_IDLE
	steps := []struct {
		event, payload string
		status         avenv1.AgentStatus
		detail         string
		subagents      uint32
	}{
		{"UserPromptSubmit", `{"prompt":"go"}`, W, "", 0},
		{"SubagentStart", `{"hook_event_name":"SubagentStart","agent_id":"a1","agent_type":"Explore"}`, W, "", 1},
		{"SubagentStart", `{"agent_id":"a2","agent_type":"general-purpose"}`, W, "", 2},
		{"PostToolUseFailure", `{"tool_name":"Bash","error":"Exit code 1\nmore output","is_interrupt":false}`, W, "Bash failed: Exit code 1", 2},
		// Sub-agent events leave status and detail alone.
		{"SubagentStop", `{"agent_id":"a1","agent_type":"Explore","agent_transcript_path":"/t"}`, W, "Bash failed: Exit code 1", 1},
		{"PermissionRequest", `{"tool_name":"Bash","tool_input":{"command":"ls"}}`, N, "Allow Bash: ls", 1},
		{"PreToolUse", `{"tool_name":"Bash"}`, W, "", 1},
		{"Elicitation", `{"mcp_server_name":"github","message":"Pick a repo","mode":"form","elicitation_id":"e1"}`, N, "github: Pick a repo", 1},
		{"ElicitationResult", `{"mcp_server_name":"github","action":"accept","elicitation_id":"e1"}`, W, "", 1},
		// A result with no elicitation waiting changes nothing.
		{"Notification", `{"message":"Claude is waiting for your input"}`, N, "Claude is waiting for your input", 1},
		{"ElicitationResult", `{"action":"cancel"}`, N, "Claude is waiting for your input", 1},
		{"SubagentStop", `{}`, N, "Claude is waiting for your input", 0},
		{"SubagentStop", `{}`, N, "Claude is waiting for your input", 0}, // never below 0
		{"Stop", ``, I, "", 0},
		{"SessionEnd", `{"reason":"clear"}`, I, "", 0}, // /clear: the CLI goes on
		{"SessionStart", `{"source":"clear"}`, I, "", 0},
		{"SessionEnd", `{"reason":"prompt_input_exit"}`, avenv1.AgentStatus_AGENT_STATUS_DONE, "", 0},
		// Ended: later hooks change nothing.
		{"UserPromptSubmit", `{}`, avenv1.AgentStatus_AGENT_STATUS_DONE, "", 0},
	}
	for _, st := range steps {
		if err := f.svc.ReportHook(ctx, a.Id, st.event, []byte(st.payload)); err != nil {
			t.Fatal(err)
		}
		got, _ := f.svc.Get(ctx, a.Id)
		if got.Status != st.status || got.StatusDetail != st.detail || got.RunningSubagents != st.subagents {
			t.Fatalf("after %s %s: %v %q %d, want %v %q %d", st.event, st.payload, got.Status, got.StatusDetail, got.RunningSubagents, st.status, st.detail, st.subagents)
		}
	}
}

func TestStopFailure(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	E := avenv1.AgentStatus_AGENT_STATUS_ERROR
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	hook := func(ev, payload string) *avenv1.Agent {
		t.Helper()
		if err := f.svc.ReportHook(ctx, a.Id, ev, []byte(payload)); err != nil {
			t.Fatal(err)
		}
		got, _ := f.svc.Get(ctx, a.Id)
		return got
	}

	hook("SubagentStart", `{}`)
	got := hook("StopFailure", `{"error":"rate_limit","error_details":"429 rate limited","last_assistant_message":"API Error: Rate limit reached"}`)
	if got.Status != E || got.StatusDetail != "API Error: Rate limit reached" || got.RunningSubagents != 1 {
		t.Fatalf("StopFailure: %v %q %d", got.Status, got.StatusDetail, got.RunningSubagents)
	}
	// Events that leave the status keep the error.
	if got = hook("SubagentStop", `{}`); got.Status != E || got.RunningSubagents != 0 {
		t.Fatalf("SubagentStop: %v %d", got.Status, got.RunningSubagents)
	}
	// The CLI is still running: the next prompt brings it back.
	if got = hook("UserPromptSubmit", `{}`); got.Status != avenv1.AgentStatus_AGENT_STATUS_WORKING {
		t.Fatalf("after retry: %v", got.Status)
	}
	// Fallbacks for the text.
	if got = hook("StopFailure", `{"error":"overloaded"}`); got.StatusDetail != "overloaded" {
		t.Fatalf("detail = %q", got.StatusDetail)
	}
	if got = hook("StopFailure", `{"error":"server_error","error_details":"`+strings.Repeat("x", 500)+`"}`); len([]rune(got.StatusDetail)) != maxDetail {
		t.Fatalf("detail not clipped: %d runes", len([]rune(got.StatusDetail)))
	}

	// stop_agent still works on it, and the exit ends it DONE "stopped".
	if err := f.svc.Stop(ctx, a.Id); err != nil {
		t.Fatal(err)
	}
	got = f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	if got.StatusDetail != "stopped" {
		t.Fatalf("after stop: %q", got.StatusDetail)
	}

	// An exit with an error code after a StopFailure keeps its text.
	b := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	if err := f.svc.ReportHook(ctx, b.Id, "StopFailure", []byte(`{"error":"authentication_failed"}`)); err != nil {
		t.Fatal(err)
	}
	f.terms.exit(b.SessionId, 1)
	got = f.waitStatus(t, b.Id, E)
	for range 50 {
		if got, _ = f.svc.Get(ctx, b.Id); got.RunningSubagents == 0 && !f.svc.hookFailed(b.Id) {
			break
		}
	}
	if got.StatusDetail != "authentication_failed" {
		t.Fatalf("after exit: %q", got.StatusDetail)
	}
}

// A prompt names the transcript too: after /clear the SessionStart hook can
// be lost, and the chat would stay on the old conversation.
func TestPromptNamesTheTranscript(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	for _, h := range [][2]string{
		{"SessionStart", `{"session_id":"s1","transcript_path":"/p/s1.jsonl"}`},
		{"UserPromptSubmit", `{"session_id":"s2","transcript_path":"/p/s2.jsonl","prompt":"go"}`},
		{"Stop", `{"session_id":"s1","transcript_path":"/p/s1.jsonl"}`}, // late, from before
	} {
		if err := f.svc.ReportHook(ctx, a.Id, h[0], []byte(h[1])); err != nil {
			t.Fatal(err)
		}
	}
	if got, _ := f.svc.Get(ctx, a.Id); got.TranscriptPath != "/p/s2.jsonl" || got.CliSessionId != "s2" {
		t.Fatalf("transcript %q, session %q", got.TranscriptPath, got.CliSessionId)
	}
}

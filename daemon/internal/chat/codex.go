package chat

import (
	"encoding/json"
	"regexp"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Codex: rollout-*.jsonl. Current files wrap each item as {"timestamp",
// "type": "session_meta"|"turn_context"|"response_item"|"event_msg",
// "payload"}; older ones write items bare. Only response_item messages,
// tool calls and their outputs are used (event_msg repeats them).
type codexLine struct {
	Timestamp string          `json:"timestamp"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

type codexItem struct {
	Type      string `json:"type"`
	Role      string `json:"role"`
	Timestamp string `json:"timestamp"`
	Content   []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	Name      string          `json:"name"`
	Arguments string          `json:"arguments"`
	Input     string          `json:"input"`
	CallID    string          `json:"call_id"`
	Output    json.RawMessage `json:"output"`
	Action    *struct {
		Command []string `json:"command"`
	} `json:"action"`
}

// codexNoise are user messages Codex injects (environment, AGENTS.md).
var codexNoise = []string{"<environment_context>", "<user_instructions>", "# AGENTS.md instructions", "<INSTRUCTIONS>", "<turn_aborted>"}

func (r *Reader) codexLine(line []byte) {
	var l codexLine
	if json.Unmarshal(line, &l) != nil {
		return
	}
	raw := l.Payload
	if len(raw) == 0 {
		raw = line // legacy bare item
	} else if l.Type != "response_item" {
		return
	}
	var it codexItem
	if json.Unmarshal(raw, &it) != nil {
		return
	}
	ts := parseTime(l.Timestamp)
	if ts.IsZero() {
		ts = parseTime(it.Timestamp)
	}
	at := unixMs(ts)
	switch it.Type {
	case "message":
		var parts []string
		for _, c := range it.Content {
			if c.Text != "" {
				parts = append(parts, c.Text)
			}
		}
		text := strings.Join(parts, "\n")
		switch it.Role {
		case "user":
			for _, n := range codexNoise {
				if strings.HasPrefix(strings.TrimSpace(text), n) {
					return
				}
			}
			r.addText(avenv1.ChatRole_CHAT_ROLE_USER, text, at)
		case "assistant":
			r.addText(avenv1.ChatRole_CHAT_ROLE_ASSISTANT, text, at)
		}
	case "function_call":
		var args map[string]any
		_ = json.Unmarshal([]byte(it.Arguments), &args)
		r.addTool(it.CallID, codexTool(it.Name, args, it.Arguments), at)
	case "local_shell_call":
		var cmd []string
		if it.Action != nil {
			cmd = it.Action.Command
		}
		r.addTool(it.CallID, codexTool("shell", map[string]any{"command": toAny(cmd)}, ""), at)
	case "custom_tool_call":
		r.addTool(it.CallID, codexTool(it.Name, map[string]any{"input": it.Input}, it.Input), at)
	case "function_call_output", "custom_tool_call_output", "local_shell_call_output":
		out, failed := codexOutput(it.Output)
		r.result(it.CallID, out, failed)
	}
}

// codexOutput reads a tool output: a string, which may itself be JSON
// {"output": ..., "metadata": {"exit_code": n}}, or such an object.
func codexOutput(raw json.RawMessage) (string, bool) {
	var s string
	if json.Unmarshal(raw, &s) != nil {
		s = string(raw)
	}
	var o struct {
		Output   *string `json:"output"`
		Metadata struct {
			ExitCode *int `json:"exit_code"`
		} `json:"metadata"`
		Success *bool `json:"success"`
	}
	if strings.HasPrefix(strings.TrimSpace(s), "{") && json.Unmarshal([]byte(s), &o) == nil && o.Output != nil {
		failed := o.Metadata.ExitCode != nil && *o.Metadata.ExitCode != 0 || o.Success != nil && !*o.Success
		return *o.Output, failed
	}
	// exec_command answers in text: "... Process exited with code 1 ...".
	m := exitCodeRE.FindStringSubmatch(s)
	return s, m != nil && m[1] != "0"
}

var exitCodeRE = regexp.MustCompile(`Process exited with code (\d+)`)

func toAny(ss []string) []any {
	out := make([]any, len(ss))
	for i, s := range ss {
		out[i] = s
	}
	return out
}

func parseTime(s string) time.Time {
	t, _ := time.Parse(time.RFC3339Nano, s)
	return t
}

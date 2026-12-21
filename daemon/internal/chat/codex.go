package chat

import (
	"bytes"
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
	Type      string          `json:"type"`
	Role      string          `json:"role"`
	Timestamp string          `json:"timestamp"`
	Content   []codexContent  `json:"content"`
	Name      string          `json:"name"`
	Arguments string          `json:"arguments"`
	Input     string          `json:"input"`
	CallID    string          `json:"call_id"`
	Output    json.RawMessage `json:"output"`
	Action    *struct {
		Command []string `json:"command"`
	} `json:"action"`
}

// codexContent is a message's content item: input_text, output_text or
// input_image (a data URL).
type codexContent struct {
	Type     string `json:"type"`
	Text     string `json:"text"`
	ImageURL string `json:"image_url"`
}

func (c codexContent) image() (rawImage, bool) {
	if c.Type != "input_image" {
		return rawImage{}, false
	}
	return dataURL(c.ImageURL)
}

// codexTurn is a turn_context payload: the model and reasoning effort of
// the turn.
type codexTurn struct {
	Model  string `json:"model"`
	Effort string `json:"effort"`
}

// codexOutputItems are a tool output's content items when it is a list
// (view_image answers with an input_image).
func codexOutputItems(raw json.RawMessage) []codexContent {
	var items []codexContent
	if len(raw) == 0 || raw[0] != '[' || json.Unmarshal(raw, &items) != nil {
		var o struct {
			Content []codexContent `json:"content"`
		}
		if len(raw) > 0 && raw[0] == '{' && json.Unmarshal(raw, &o) == nil {
			return o.Content
		}
		return nil
	}
	return items
}

// codexNoise are user messages Codex injects (environment, AGENTS.md).
var codexNoise = []string{"<environment_context>", "<user_instructions>", "# AGENTS.md instructions", "<INSTRUCTIONS>", "<turn_aborted>"}

func (r *Reader) codexLine(line []byte, off int64) {
	var l codexLine
	if json.Unmarshal(line, &l) != nil {
		return
	}
	raw := l.Payload
	if l.Type == "compacted" {
		// {"message": summary, "replacement_history": [...]}: the history
		// it replaced is not shown again.
		var c struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(raw, &c)
		r.addCompaction(&avenv1.ChatCompaction{Summary: clipText(trimBlank(c.Message), maxText)}, unixMs(parseTime(l.Timestamp)))
		return
	}
	if l.Type == "turn_context" {
		var tc codexTurn
		if json.Unmarshal(raw, &tc) == nil && tc.Model != "" {
			r.setMode(tc.Model, tc.Effort, "")
		}
		return
	}
	if l.Type == "event_msg" {
		r.codexTokens(raw)
		return
	}
	if len(raw) == 0 {
		raw = line // legacy bare item
	} else if l.Type != "response_item" {
		return
	}
	loc := imgLoc{off: off, n: len(line)}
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
		var imgs []rawImage
		for _, c := range it.Content {
			if img, ok := c.image(); ok {
				imgs = append(imgs, img)
			} else if c.Text != "" {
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
			i := -1
			if strings.TrimSpace(text) == "" && len(imgs) > 0 {
				// view_image puts the image in a user message after its
				// call: it is the tool's result.
				if n := len(r.msgs); n > 0 && r.msgs[n-1].GetTool().GetName() == "view_image" {
					i = n - 1
				}
			}
			if i < 0 {
				i = r.addText(avenv1.ChatRole_CHAT_ROLE_USER, text, at)
				if i < 0 && len(imgs) > 0 {
					i = r.add(&avenv1.ChatMessage{Role: avenv1.ChatRole_CHAT_ROLE_USER, AtUnixMs: at})
				}
			}
			for k, img := range imgs {
				loc.nth = k
				r.addImage(i, img, loc)
			}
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
		items := codexOutputItems(it.Output)
		out, failed := codexOutput(it.Output)
		if items != nil {
			var texts []string
			for _, c := range items {
				if c.Text != "" {
					texts = append(texts, c.Text)
				}
			}
			out = strings.Join(texts, "\n")
		}
		i := r.result(it.CallID, out, failed)
		nth := 0
		for _, c := range items {
			if img, ok := c.image(); ok {
				loc.nth = nth
				r.addImage(i, img, loc)
				nth++
			}
		}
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

// codexTokens reads a token_count event's context figures: the last
// request's total tokens and the model's window. UNVERIFIED against a
// live Codex: written from codex-rs protocol.rs (TokenUsageInfo).
func (r *Reader) codexTokens(raw json.RawMessage) {
	if !bytes.Contains(raw, []byte(`"token_count"`)) {
		return
	}
	var ev struct {
		Type string `json:"type"`
		Info *struct {
			Last struct {
				Total uint64 `json:"total_tokens"`
			} `json:"last_token_usage"`
			Window uint64 `json:"model_context_window"`
		} `json:"info"`
	}
	if json.Unmarshal(raw, &ev) != nil || ev.Type != "token_count" || ev.Info == nil || ev.Info.Last.Total == 0 {
		return
	}
	r.ctxUsed = ev.Info.Last.Total
	if ev.Info.Window > 0 {
		r.ctxWindow = ev.Info.Window
	}
}

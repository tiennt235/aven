package assistant

import (
	"encoding/json"
	"strings"
)

// claudeParser reads `claude -p --output-format stream-json --verbose
// [--include-partial-messages]` (checked with Claude Code 2.1.335; sample in
// testdata/claude-2.1.335.jsonl).
//
// Lines used:
//
//	{"type":"stream_event","event":{"type":"message_start","message":{"id":...}}}
//	{"type":"stream_event","event":{"type":"content_block_start","content_block":{"type":"text"}}}
//	{"type":"stream_event","event":{"type":"content_block_delta","delta":{"type":"text_delta","text":...}}}
//	{"type":"assistant","message":{"id":...,"content":[{"type":"text","text":...},{"type":"tool_use","name":...}]}}
//	{"type":"result","subtype":"success","is_error":false,"result":...}
//	{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","rateLimitType":"five_hour","resetsAt":...}}
//
// Without partial messages only the whole "assistant" messages arrive; their
// text is emitted then. With them, a message whose text already streamed
// as deltas is not emitted again. Unknown lines are ignored.
type claudeParser struct {
	j textJoiner
	// streamed holds message ids whose text came as deltas.
	streamed map[string]bool
	cur      string // id of the message being streamed
	newBlock bool   // the next delta starts a text block
}

type claudeLine struct {
	Type    string `json:"type"`
	Subtype string `json:"subtype"`
	Event   *struct {
		Type    string `json:"type"`
		Message *struct {
			ID string `json:"id"`
		} `json:"message"`
		ContentBlock *struct {
			Type string `json:"type"`
		} `json:"content_block"`
		Delta *struct {
			Type string `json:"type"`
			Text string `json:"text"`
		} `json:"delta"`
	} `json:"event"`
	Message *struct {
		ID      string `json:"id"`
		Content []struct {
			Type  string          `json:"type"`
			Text  string          `json:"text"`
			Name  string          `json:"name"`
			Input json.RawMessage `json:"input"`
		} `json:"content"`
	} `json:"message"`
	RateLimitInfo *struct {
		Status        string  `json:"status"`
		RateLimitType string  `json:"rateLimitType"`
		ResetsAt      float64 `json:"resetsAt"`
	} `json:"rate_limit_info"`
	Result  string   `json:"result"`
	IsError bool     `json:"is_error"`
	Errors  []string `json:"errors"`
}

func (p *claudeParser) feed(line []byte) []streamEvent {
	var l claudeLine
	if json.Unmarshal(line, &l) != nil {
		return nil
	}
	switch l.Type {
	case "stream_event":
		e := l.Event
		if e == nil {
			return nil
		}
		switch e.Type {
		case "message_start":
			if e.Message != nil {
				p.cur = e.Message.ID
			}
		case "content_block_start":
			p.newBlock = e.ContentBlock != nil && e.ContentBlock.Type == "text"
		case "content_block_delta":
			if e.Delta == nil || e.Delta.Type != "text_delta" || e.Delta.Text == "" {
				return nil
			}
			if p.streamed == nil {
				p.streamed = map[string]bool{}
			}
			p.streamed[p.cur] = true
			start := p.newBlock
			p.newBlock = false
			return p.j.emit(e.Delta.Text, start)
		}
	case "assistant":
		if l.Message == nil {
			return nil
		}
		var out []streamEvent
		for _, c := range l.Message.Content {
			switch c.Type {
			case "text":
				if !p.streamed[l.Message.ID] {
					out = append(out, p.j.emit(c.Text, true)...)
				}
			case "tool_use":
				ev := streamEvent{tool: strings.TrimPrefix(c.Name, "mcp__aven__")}
				if c.Name == "WebSearch" {
					ev.toolInput = c.Input
				}
				out = append(out, ev)
			}
		}
		return out
	case "rate_limit_event":
		if i := l.RateLimitInfo; i != nil && i.Status != "" {
			var resets int64
			if i.ResetsAt > 0 {
				resets = int64(i.ResetsAt * 1000)
			}
			return []streamEvent{{limit: &rateLimit{status: i.Status, kind: i.RateLimitType, resetsAtUnixMs: resets}}}
		}
	case "result":
		r := &streamResult{text: l.Result, isError: l.IsError || l.Subtype != "" && l.Subtype != "success"}
		if r.isError {
			// The message is in errors, else in result ("Not logged in"),
			// else only the subtype says what happened.
			r.err = strings.Join(l.Errors, "; ")
			if r.err == "" && strings.TrimSpace(l.Result) == "" {
				r.err = l.Subtype
			}
		}
		return []streamEvent{{result: r}}
	}
	return nil
}

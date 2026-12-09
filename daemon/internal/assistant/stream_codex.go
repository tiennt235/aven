package assistant

import (
	"encoding/json"
	"strings"
)

// codexParser reads `codex exec --json` (JSON Lines, one event per line).
//
// UNVERIFIED: written from the Codex docs (docs/exec.md, "JSON output");
// no codex binary was installed where this was built, so
// testdata/codex-docs.jsonl is a sample put together from the docs, not a
// recording. Lines used:
//
//	{"type":"item.completed","item":{"type":"agent_message","text":...}}
//	{"type":"item.started","item":{"type":"mcp_tool_call","server":"aven","tool":...}}
//	{"type":"turn.completed","usage":{...}}
//	{"type":"turn.failed","error":{"message":...}}
//	{"type":"error","message":...}
//
// Codex sends agent messages whole (no deltas). Unknown lines are ignored.
type codexParser struct {
	j    textJoiner
	last string // last agent message, the turn's answer
	err  string // last error event, reported if the turn fails
}

type codexLine struct {
	Type    string `json:"type"`
	Message string `json:"message"`
	Item    *struct {
		Type   string `json:"type"`
		Text   string `json:"text"`
		Server string `json:"server"`
		Tool   string `json:"tool"`
	} `json:"item"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

func (p *codexParser) feed(line []byte) []streamEvent {
	var l codexLine
	if json.Unmarshal(line, &l) != nil {
		return nil
	}
	switch l.Type {
	case "item.started":
		if l.Item != nil && l.Item.Type == "mcp_tool_call" {
			return []streamEvent{{tool: l.Item.Tool}}
		}
	case "item.completed":
		if l.Item != nil && l.Item.Type == "agent_message" {
			p.last = l.Item.Text
			return p.j.emit(strings.TrimSpace(l.Item.Text), true)
		}
	case "error":
		p.err = l.Message
	case "turn.completed":
		return []streamEvent{{result: &streamResult{text: p.last}}}
	case "turn.failed":
		msg := p.err
		if l.Error != nil && l.Error.Message != "" {
			msg = l.Error.Message
		}
		return []streamEvent{{result: &streamResult{text: p.last, isError: true, err: msg}}}
	}
	return nil
}

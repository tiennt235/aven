package chat

import (
	"bytes"
	"encoding/json"
	"regexp"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Claude Code: one JSON record per line. "user" and "assistant" records
// carry the conversation; every other type (attachments, titles, file
// history, summaries...) is skipped. An assistant reply is written as one
// record per content block sharing message.id; a tool's result comes in a
// later user record as a tool_result block naming the tool_use id.
type claudeRecord struct {
	Type        string    `json:"type"`
	IsMeta      bool      `json:"isMeta"`
	IsSidechain bool      `json:"isSidechain"`
	Timestamp   time.Time `json:"timestamp"`
	Message     *struct {
		ID      string          `json:"id"`
		Content json.RawMessage `json:"content"`
	} `json:"message"`
}

type claudeBlock struct {
	Type      string          `json:"type"`
	Text      string          `json:"text"`
	ID        string          `json:"id"`
	Name      string          `json:"name"`
	Input     map[string]any  `json:"input"`
	ToolUseID string          `json:"tool_use_id"`
	Content   json.RawMessage `json:"content"`
	IsError   bool            `json:"is_error"`
}

var (
	markUser      = []byte(`"type":"user"`)
	markAssistant = []byte(`"type":"assistant"`)
)

// claudeNoise are user "messages" Claude Code writes itself.
var claudeNoise = []string{"<local-command-", "<system-reminder>", "Caveat: The messages below", "<bash-stdout>", "<bash-stderr>"}

var (
	commandNameRE = regexp.MustCompile(`<command-name>([^<]*)</command-name>`)
	commandArgsRE = regexp.MustCompile(`(?s)<command-args>(.*?)</command-args>`)
	bashInputRE   = regexp.MustCompile(`(?s)<bash-input>(.*?)</bash-input>`)
)

func (r *Reader) claudeLine(line []byte) {
	// A big line is read only when it can be a message (cheap check: the
	// writer emits compact JSON).
	if len(line) > bigLine && !bytes.Contains(line, markUser) && !bytes.Contains(line, markAssistant) {
		return
	}
	var rec claudeRecord
	if json.Unmarshal(line, &rec) != nil || rec.Message == nil || rec.IsSidechain {
		return
	}
	if rec.Type != "user" && rec.Type != "assistant" {
		return
	}
	at := unixMs(rec.Timestamp)
	var text string
	var blocks []claudeBlock
	if json.Unmarshal(rec.Message.Content, &text) != nil {
		if json.Unmarshal(rec.Message.Content, &blocks) != nil {
			return
		}
	}
	if rec.Type == "user" {
		r.claudeUser(rec.IsMeta, text, blocks, at)
		return
	}
	for _, b := range blocks {
		switch b.Type {
		case "text":
			n := len(r.msgs)
			if rec.Message.ID != "" && rec.Message.ID == r.lastID && n > 0 && r.msgs[n-1].Role == avenv1.ChatRole_CHAT_ROLE_ASSISTANT {
				if t := trimBlank(b.Text); t != "" {
					r.msgs[n-1].Text = clipText(r.msgs[n-1].Text+"\n\n"+t, maxText)
					r.touch(n - 1)
				}
				continue
			}
			if r.addText(avenv1.ChatRole_CHAT_ROLE_ASSISTANT, b.Text, at) >= 0 {
				r.lastID = rec.Message.ID
			}
		case "tool_use":
			r.lastID = ""
			r.addTool(b.ID, claudeTool(b.Name, b.Input), at)
		}
	}
}

func (r *Reader) claudeUser(meta bool, text string, blocks []claudeBlock, at int64) {
	parts := []string{}
	if text != "" {
		parts = append(parts, text)
	}
	for _, b := range blocks {
		switch b.Type {
		case "text":
			parts = append(parts, b.Text)
		case "image":
			parts = append(parts, "[image]")
		case "tool_result":
			r.result(b.ToolUseID, blockText(b.Content), b.IsError)
		}
	}
	if meta || len(parts) == 0 {
		return
	}
	msg := strings.TrimSpace(strings.Join(parts, "\n"))
	// A slash command: "/model opus"; a ! shell command: "!ls".
	if m := commandNameRE.FindStringSubmatch(msg); m != nil {
		cmd := strings.TrimSpace(m[1])
		if a := commandArgsRE.FindStringSubmatch(msg); a != nil && strings.TrimSpace(a[1]) != "" {
			cmd += " " + strings.TrimSpace(a[1])
		}
		msg = cmd
	} else if m := bashInputRE.FindStringSubmatch(msg); m != nil {
		msg = "!" + strings.TrimSpace(m[1])
	}
	for _, n := range claudeNoise {
		if strings.HasPrefix(msg, n) {
			return
		}
	}
	r.lastID = ""
	r.addText(avenv1.ChatRole_CHAT_ROLE_USER, msg, at)
}

// blockText is a tool_result's content: a string, or text blocks.
func blockText(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(raw, &s) == nil {
		return s
	}
	var blocks []claudeBlock
	if json.Unmarshal(raw, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, b := range blocks {
		switch b.Type {
		case "text":
			parts = append(parts, b.Text)
		case "image":
			parts = append(parts, "[image]")
		}
	}
	return strings.Join(parts, "\n")
}

func unixMs(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixMilli()
}

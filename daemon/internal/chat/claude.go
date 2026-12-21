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
	Subtype     string    `json:"subtype"`
	IsMeta      bool      `json:"isMeta"`
	// The summary a compaction wrote, recorded as a user record after its
	// compact_boundary.
	IsCompactSummary bool `json:"isCompactSummary"`
	CompactMetadata  *struct {
		Trigger    string `json:"trigger"`
		PreTokens  uint64 `json:"preTokens"`
		PostTokens uint64 `json:"postTokens"`
	} `json:"compactMetadata"`
	IsSidechain bool      `json:"isSidechain"`
	Timestamp   time.Time `json:"timestamp"`
	Message     *struct {
		ID      string          `json:"id"`
		Content json.RawMessage `json:"content"`
	} `json:"message"`
	// "typed", "queued", "suggestion_accepted" for what the user sent;
	// "system" for what Claude Code sends itself (task notifications).
	PromptSource string `json:"promptSource"`
	// kind "human" for the user; "task-notification", "auto-continuation"…
	Origin *struct {
		Kind string `json:"kind"`
	} `json:"origin"`
	PermissionMode string `json:"permissionMode"`
	// A sub-agent's result: its tool calls and run time.
	ToolUseResult json.RawMessage `json:"toolUseResult"`
	// api-request records: the request's parameters.
	QuerySource string `json:"querySource"`
	Params      *struct {
		Model        string `json:"model"`
		OutputConfig *struct {
			Effort string `json:"effort"`
		} `json:"output_config"`
	} `json:"params"`
}

// system reports whether a user record is Claude Code's own (a task
// notification), not something the user sent.
func (rec *claudeRecord) system() bool {
	return rec.PromptSource == "system" || rec.Origin != nil && rec.Origin.Kind != "" && rec.Origin.Kind != "human"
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
	Source    *struct {
		MediaType string `json:"media_type"`
		Data      string `json:"data"`
	} `json:"source"`
}

func (b claudeBlock) image() (rawImage, bool) {
	if b.Source == nil || b.Source.Data == "" {
		return rawImage{}, false
	}
	return rawImage{mediaType: b.Source.MediaType, b64: b.Source.Data}, true
}

var (
	markUser      = []byte(`"type":"user"`)
	markAssistant = []byte(`"type":"assistant"`)
	markRequest   = []byte(`"type":"api-request"`)
	markMode      = []byte(`"type":"permission-mode"`)
	markCompact   = []byte(`"subtype":"compact_boundary"`)
)

// mainThread is the querySource of the conversation's own requests (not a
// sub-agent's, a title's or a compaction's).
const mainThread = "repl_main_thread"

// claudeNoise are user "messages" Claude Code writes itself.
var claudeNoise = []string{"<local-command-", "<system-reminder>", "Caveat: The messages below", "<bash-stdout>", "<bash-stderr>"}

var (
	commandNameRE = regexp.MustCompile(`<command-name>([^<]*)</command-name>`)
	commandArgsRE = regexp.MustCompile(`(?s)<command-args>(.*?)</command-args>`)
	bashInputRE   = regexp.MustCompile(`(?s)<bash-input>(.*?)</bash-input>`)
	summaryRE     = regexp.MustCompile(`(?s)<summary>(.*?)</summary>`)
	statusRE      = regexp.MustCompile(`(?s)<status>(.*?)</status>`)
)

func (r *Reader) claudeLine(line []byte, off int64) {
	// A big line is read only when it can be a message (cheap check: the
	// writer emits compact JSON).
	if len(line) > bigLine && !bytes.Contains(line, markUser) && !bytes.Contains(line, markAssistant) && !bytes.Contains(line, markCompact) {
		return
	}
	var rec claudeRecord
	if json.Unmarshal(line, &rec) != nil {
		return
	}
	switch rec.Type {
	case "api-request":
		if p := rec.Params; p != nil && (rec.QuerySource == "" || rec.QuerySource == mainThread) && p.Model != "" {
			effort := ""
			if p.OutputConfig != nil {
				effort = p.OutputConfig.Effort
			}
			r.setMode(p.Model, effort, r.perm)
		}
		return
	case "permission-mode":
		if rec.PermissionMode != "" {
			r.setMode(r.model, r.effort, rec.PermissionMode)
		}
		return
	case "system":
		if rec.Subtype == "compact_boundary" && !rec.IsSidechain {
			c := &avenv1.ChatCompaction{}
			if m := rec.CompactMetadata; m != nil {
				c.Trigger, c.PreTokens, c.PostTokens = m.Trigger, m.PreTokens, m.PostTokens
			}
			r.addCompaction(c, unixMs(rec.Timestamp))
		}
		return
	}
	if rec.Message == nil || rec.IsSidechain || rec.Type != "user" && rec.Type != "assistant" {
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
	if rec.Type == "user" && rec.IsCompactSummary {
		if text == "" {
			text = blockText(rec.Message.Content)
		}
		r.compactSummary(text, at)
		return
	}
	if rec.Type == "user" {
		if rec.PermissionMode != "" && !rec.IsMeta {
			r.setMode(r.model, r.effort, rec.PermissionMode)
		}
		r.claudeUser(&rec, text, blocks, at, imgLoc{off: off, n: len(line)})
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

// claudeUser reads a user record: tool results, the user's words and
// images, or a notice of Claude Code's own. line locates the record for
// its images; they are numbered as lineImages walks them.
func (r *Reader) claudeUser(rec *claudeRecord, text string, blocks []claudeBlock, at int64, line imgLoc) {
	parts := []string{}
	if text != "" {
		parts = append(parts, text)
	}
	nth := 0
	var imgs []rawImage
	var locs []imgLoc
	for _, b := range blocks {
		switch b.Type {
		case "text":
			parts = append(parts, b.Text)
		case "image":
			if img, ok := b.image(); ok {
				imgs = append(imgs, img)
				locs = append(locs, imgLoc{off: line.off, n: line.n, nth: nth})
				nth++
			}
		case "tool_result":
			ri := resultImages(b.Content)
			i := r.result(b.ToolUseID, blockText(b.Content), b.IsError)
			if i >= 0 && len(rec.ToolUseResult) > 0 && rec.ToolUseResult[0] == '{' {
				var sub struct {
					Steps uint32 `json:"totalToolUseCount"`
					MS    uint64 `json:"totalDurationMs"`
				}
				if json.Unmarshal(rec.ToolUseResult, &sub) == nil && sub.Steps > 0 {
					r.msgs[i].Tool.Steps, r.msgs[i].Tool.DurationMs = sub.Steps, sub.MS
				}
			}
			for k, img := range ri {
				if i >= 0 {
					r.addImage(i, img, imgLoc{off: line.off, n: line.n, nth: nth + k})
				}
			}
			nth += len(ri)
		}
	}
	if rec.IsMeta || len(parts) == 0 && len(imgs) == 0 {
		return
	}
	msg := strings.TrimSpace(strings.Join(parts, "\n"))
	role := avenv1.ChatRole_CHAT_ROLE_USER
	// A slash command: "/model opus"; a ! shell command: "!ls".
	if m := commandNameRE.FindStringSubmatch(msg); m != nil {
		cmd := strings.TrimSpace(m[1])
		if a := commandArgsRE.FindStringSubmatch(msg); a != nil && strings.TrimSpace(a[1]) != "" {
			cmd += " " + strings.TrimSpace(a[1])
		}
		msg, role = cmd, avenv1.ChatRole_CHAT_ROLE_SYSTEM
	} else if m := bashInputRE.FindStringSubmatch(msg); m != nil {
		msg = "!" + strings.TrimSpace(m[1])
	}
	for _, n := range claudeNoise {
		if strings.HasPrefix(msg, n) {
			return
		}
	}
	if rec.system() {
		msg, role = systemText(msg), avenv1.ChatRole_CHAT_ROLE_SYSTEM
		imgs = nil
		if msg == "" {
			return
		}
	}
	r.lastID = ""
	i := r.addText(role, msg, at)
	if i < 0 && len(imgs) > 0 {
		i = r.add(&avenv1.ChatMessage{Role: role, AtUnixMs: at})
	}
	for k, img := range imgs {
		r.addImage(i, img, locs[k])
	}
}

// systemText is the one line a notice of Claude Code's own shows as: a
// task notification's summary ("Background command "Watch CI" completed
// (exit code 0)"), else its text without tags.
func systemText(msg string) string {
	if strings.Contains(msg, "<task-notification>") {
		if m := summaryRE.FindStringSubmatch(msg); m != nil && strings.TrimSpace(m[1]) != "" {
			return oneLineN(m[1], 200)
		}
		if m := statusRE.FindStringSubmatch(msg); m != nil {
			return "Background task " + strings.TrimSpace(m[1])
		}
		return "Background task finished"
	}
	return oneLineN(tagRE.ReplaceAllString(msg, ""), 200)
}

var tagRE = regexp.MustCompile(`</?[a-z][a-z0-9-]*>`)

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

package chat

import (
	"encoding/json"
	"regexp"
	"strconv"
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
	Type       string `json:"type"`
	Subtype    string `json:"subtype"`
	UUID       string `json:"uuid"`
	ParentUUID string `json:"parentUuid"`
	// compact_boundary (its parentUuid is null): the record before it.
	LogicalParentUUID string `json:"logicalParentUuid"`
	IsMeta            bool   `json:"isMeta"`
	// The summary a compaction wrote, recorded as a user record after its
	// compact_boundary.
	IsCompactSummary bool `json:"isCompactSummary"`
	CompactMetadata  *struct {
		Trigger    string `json:"trigger"`
		PreTokens  uint64 `json:"preTokens"`
		PostTokens uint64 `json:"postTokens"`
		// The messages kept as they were (uuids of the first and last), and
		// the record they follow now: the summary, or the boundary when the
		// oldest were kept.
		PreservedSegment *struct {
			Head   string `json:"headUuid"`
			Anchor string `json:"anchorUuid"`
			Tail   string `json:"tailUuid"`
		} `json:"preservedSegment"`
	} `json:"compactMetadata"`
	Version     string         `json:"version"`
	IsSidechain bool           `json:"isSidechain"`
	Timestamp   time.Time      `json:"timestamp"`
	Message     *claudeMessage `json:"message"`
	// system records: local_command's text (<command-name>…, or
	// <local-command-stdout>…) and the command it ran.
	Content    json.RawMessage `json:"content"`
	CommandRun *struct {
		Command string `json:"command"`
		Args    string `json:"args"`
	} `json:"commandRun"`
	// "typed", "queued", "suggestion_accepted" for what the user sent;
	// "system" for what Claude Code sends itself (task notifications).
	PromptSource string `json:"promptSource"`
	// kind "human" for the user; "task-notification", "auto-continuation"…
	Origin *struct {
		Kind string `json:"kind"`
	} `json:"origin"`
	PermissionMode string `json:"permissionMode"`
	// pr-link records: a pull request the conversation is about.
	PRNumber int    `json:"prNumber"`
	PRURL    string `json:"prUrl"`
	// frame-link records: a page the CLI's own Artifact tool published.
	FrameURL string `json:"frameUrl"`
	Title    string `json:"title"`
	// attachment records: see readQueued.
	Attachment *struct {
		Type        string          `json:"type"`
		Prompt      json.RawMessage `json:"prompt"`
		CommandMode string          `json:"commandMode"`
		Origin      *struct {
			Kind string `json:"kind"`
		} `json:"origin"`
	} `json:"attachment"`
	// queued is set by readQueued.
	queued bool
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

type claudeMessage struct {
	ID      string          `json:"id"`
	Content json.RawMessage `json:"content"`
	Usage   *claudeUsage    `json:"usage"`
}

// claudeUsage is an assistant reply's token counts; together they are
// the context the next request starts from.
type claudeUsage struct {
	Input       uint64 `json:"input_tokens"`
	CacheRead   uint64 `json:"cache_read_input_tokens"`
	CacheCreate uint64 `json:"cache_creation_input_tokens"`
	Output      uint64 `json:"output_tokens"`
}

func (u *claudeUsage) total() uint64 {
	if u == nil {
		return 0
	}
	return u.Input + u.CacheRead + u.CacheCreate + u.Output
}

// readQueued makes a message the user sent while Claude Code was working
// read as the user record it would have been when idle. Taken into the
// running turn, it is written as a queued_command attachment only (its
// prompt a string, or text and image blocks). Others stay attachments: task
// notifications (commandMode and origin "task-notification") and messages
// from other agents (origin "peer").
func (rec *claudeRecord) readQueued() {
	a := rec.Attachment
	if rec.Type != "attachment" || a == nil || a.Type != "queued_command" || a.CommandMode != "prompt" || a.Origin == nil || a.Origin.Kind != "human" || rec.IsMeta {
		return
	}
	rec.Type, rec.queued = "user", true
	rec.Message = &claudeMessage{Content: a.Prompt}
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
	markSystem    = []byte(`"subtype":"local_command"`)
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

// applyClaude adds a decoded line, n bytes at off in the file.
func (r *Reader) applyClaude(l *claudeLine, off int64, n int) {
	if !l.ok {
		return
	}
	rec := &l.rec
	if rec.Version != "" {
		r.version = rec.Version
	}
	r.link(rec, l.root)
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
	case "pr-link":
		r.pullRequest(rec.PRNumber, rec.PRURL)
		return
	case "frame-link":
		if rec.FrameURL != "" {
			r.publishedArtifact(rec.FrameURL, rec.Title, "", unixMs(rec.Timestamp))
		}
		return
	case "queue-operation":
		// A task notification is recorded here the moment the task ends,
		// also when no turn follows (a shell the user stopped).
		var text string
		if json.Unmarshal(rec.Content, &text) == nil {
			r.taskNotice(text)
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
		if rec.Subtype == "local_command" && !rec.IsSidechain {
			var text string
			if json.Unmarshal(rec.Content, &text) == nil {
				r.localCommand(rec, text, unixMs(rec.Timestamp))
			}
		}
		return
	}
	if rec.Message == nil || rec.IsSidechain || rec.Type != "user" && rec.Type != "assistant" {
		return
	}
	at := unixMs(rec.Timestamp)
	text, blocks := l.text, l.blocks
	if l.bad {
		return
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
		r.claudeUser(rec, text, blocks, at, imgLoc{off: off, n: n})
		return
	}
	if t := rec.Message.Usage.total(); t > 0 {
		r.ctxUsed = t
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
			r.noteCall(b)
			r.addTool(b.ID, claudeTool(b.Name, b.Input), at)
			if b.Name == "AskUserQuestion" {
				r.askID, r.asks = b.ID, askQuestions(b.Input)
			}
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
			r.noteResult(rec, b, at)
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
	if rec.IsMeta {
		// The markdown version of a command's output (/context), written
		// right after it. Not the caveat before the next command.
		if text != "" && !strings.HasPrefix(text, "<local-command-caveat>") && r.cmdUUID != "" && rec.ParentUUID == r.cmdUUID {
			r.commandMarkdown(text)
		}
		return
	}
	if len(parts) == 0 && len(imgs) == 0 {
		return
	}
	msg := strings.TrimSpace(pastedRE.ReplaceAllString(strings.Join(parts, "\n"), ""))
	role := avenv1.ChatRole_CHAT_ROLE_USER
	// A slash command ("/model opus") or its output, as older Claude Code
	// versions (and some commands in 2.1.353) write them: user records.
	if strings.Contains(msg, "<command-name>") || strings.HasPrefix(msg, "<local-command-stdout>") || strings.HasPrefix(msg, "<local-command-stderr>") {
		r.localCommand(rec, msg, at)
		return
	}
	r.userShell(msg, at)
	r.taskNotice(msg)
	// A ! shell command: "!ls".
	if m := bashInputRE.FindStringSubmatch(msg); m != nil {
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
	if rec.PromptSource == "" && interruptRE.MatchString(msg) {
		r.interrupted(at)
		return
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

// interruptRE matches the record Claude Code writes as the user when they
// interrupt it after it began to reply. (Before that it takes the message
// back and writes nothing: Reader.TakenBack.)
var interruptRE = regexp.MustCompile(`^\[Request interrupted by user[^\]]*\]$`)

const (
	stoppedText = "You stopped Claude Code"
	// rejectedText starts the result Claude Code gives a tool call the user
	// interrupted or declined: instructions to the model.
	rejectedText = "The user doesn't want to proceed with this tool use"
)

// interrupted adds the notice that the user stopped Claude Code. The tool
// calls it cut off read as stopped, not failed.
func (r *Reader) interrupted(at int64) {
	r.lastID = ""
	for i := len(r.msgs) - 1; i >= 0 && r.msgs[i].Tool != nil; i-- {
		t := r.msgs[i].Tool
		rejected := t.Failed && strings.HasPrefix(t.Output, rejectedText)
		if t.Done && !rejected && !(t.Failed && strings.Contains(t.Output, "[Request interrupted by user")) {
			continue
		}
		if rejected {
			t.Output = ""
		}
		t.Done, t.Failed, t.Stopped = true, false, true
		r.touch(i)
	}
	r.addText(avenv1.ChatRole_CHAT_ROLE_SYSTEM, stoppedText, at)
}

var (
	stdoutRE = regexp.MustCompile(`(?s)<local-command-(?:stdout|stderr)>(.*?)(?:</local-command-(?:stdout|stderr)>|$)`)
	// ANSI escapes: CSI sequences (colours, cursor) and OSC strings (links).
	ansiRE = regexp.MustCompile("\x1b\\[[0-9;?]*[ -/]*[@-~]|\x1b\\][^\x07\x1b]*(?:\x07|\x1b\\\\)|\x1b[()][0-9A-Za-z]|\x1b[=>]")
	// /context's figures: "**Tokens:** 42.9k / 400k (11%)" (markdown),
	// "42.9k/400k tokens (11%)" (its terminal output), and the buffer.
	ctxTokensRE = regexp.MustCompile(`([\d.]+[kKmM]?)\s*/\s*([\d.]+[kKmM]?)(?:\s*tokens)?\s*\(\d+%\)`)
	ctxBufferRE = regexp.MustCompile(`(?i)autocompact buffer\W+([\d.]+[kKmM]?)`)
)

// localCommand reads a slash command the CLI ran itself: its name and
// arguments start a COMMAND message; its output, the record after, fills
// that message in.
// pastedRE matches the tags Claude Code (2.1.35x) wraps text pasted into
// its prompt in: <pasted_content id="04b6"> … </pasted_content id="04b6">.
// A message the chat sends arrives as a paste, so without them the text
// is what the user typed.
var pastedRE = regexp.MustCompile(`</?pasted_content(?: id="[^"]*")?>\n?`)

func (r *Reader) localCommand(rec *claudeRecord, text string, at int64) {
	if m := commandNameRE.FindStringSubmatch(text); m != nil {
		name := strings.TrimSpace(m[1])
		if !strings.HasPrefix(name, "/") {
			name = "/" + name
		}
		args := ""
		if a := commandArgsRE.FindStringSubmatch(text); a != nil {
			args = strings.TrimSpace(a[1])
		}
		line := name
		if args != "" {
			line += " " + args
		}
		r.lastID = ""
		r.cmd = r.add(&avenv1.ChatMessage{Role: avenv1.ChatRole_CHAT_ROLE_COMMAND, Text: line, AtUnixMs: at, Command: &avenv1.ChatCommandRun{Name: name, Args: args}})
		r.cmdUUID = ""
		return
	}
	m := stdoutRE.FindStringSubmatch(text)
	if m == nil {
		return
	}
	out := clipText(trimBlank(ansiRE.ReplaceAllString(m[1], "")), maxToolText)
	i := r.cmd
	if i < 0 || i != len(r.msgs)-1 || r.msgs[i].Command.GetOutput() != "" {
		// Output with no command before it: name it from commandRun.
		name := ""
		if rec.CommandRun != nil && rec.CommandRun.Command != "" {
			name = "/" + rec.CommandRun.Command
		}
		if name == "" && out == "" {
			return
		}
		i = r.add(&avenv1.ChatMessage{Role: avenv1.ChatRole_CHAT_ROLE_COMMAND, Text: name, AtUnixMs: at, Command: &avenv1.ChatCommandRun{Name: name}})
		r.cmd = i
	}
	r.msgs[i].Command.Output = out
	if c := r.msgs[i].Command; c.GetName() == "/model" {
		r.modelAnswers++
		r.modelArg, r.modelAnswer = c.GetArgs(), out
		// The model from here on; the next request names it by id.
		if name := or(modelSet(out), firstGroup(keptModelRE, out)); name != "" {
			r.setMode(name, r.effort, r.perm)
		}
	}
	r.touch(i)
	r.cmdUUID = rec.UUID
	r.contextFigures(out)
}

// commandMarkdown sets the last command's markdown output.
func (r *Reader) commandMarkdown(text string) {
	i := r.cmd
	if i < 0 || i >= len(r.msgs) {
		return
	}
	r.msgs[i].Command.Markdown = clipText(trimBlank(text), maxText)
	r.touch(i)
	r.contextFigures(text)
}

// contextFigures takes /context's numbers from its output: the tokens in
// use, the window and the autocompact buffer.
func (r *Reader) contextFigures(text string) {
	if !strings.Contains(text, "Context") && !strings.Contains(text, "context") {
		return
	}
	if m := ctxTokensRE.FindStringSubmatch(text); m != nil {
		if used, win := tokenCount(m[1]), tokenCount(m[2]); win > 0 {
			r.ctxUsed, r.ctxWindow = used, win
		}
	}
	if m := ctxBufferRE.FindStringSubmatch(text); m != nil {
		r.ctxBuffer = tokenCount(m[1])
	}
}

// tokenCount reads "42.9k", "400k", "1m", "768".
func tokenCount(s string) uint64 {
	s = strings.ToLower(strings.TrimSpace(s))
	mul := 1.0
	switch {
	case strings.HasSuffix(s, "k"):
		mul, s = 1e3, strings.TrimSuffix(s, "k")
	case strings.HasSuffix(s, "m"):
		mul, s = 1e6, strings.TrimSuffix(s, "m")
	}
	f, err := strconv.ParseFloat(s, 64)
	if err != nil || f < 0 {
		return 0
	}
	return uint64(f*mul + 0.5)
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

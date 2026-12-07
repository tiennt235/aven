package knowledge

import (
	"bufio"
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	kindClaude = "claude-code"
	kindCodex  = "codex"

	defaultTranscriptLimit = 50
	titleRunes             = 120
	toolArgRunes           = 120
)

// transcriptRoot is a directory one agent CLI writes transcripts to.
type transcriptRoot struct {
	kind string
	dir  string
	// depth is the exact depth of transcript files below dir, 0 = any.
	// Claude Code: <project dir>/<session>.jsonl; deeper files are
	// sub-agent sidechains.
	depth int
}

func transcriptRoots() []transcriptRoot {
	home, _ := os.UserHomeDir()
	claude := os.Getenv("CLAUDE_CONFIG_DIR")
	if claude == "" {
		claude = filepath.Join(home, ".claude")
	}
	codex := os.Getenv("CODEX_HOME")
	if codex == "" {
		codex = filepath.Join(home, ".codex")
	}
	return []transcriptRoot{
		{kind: kindClaude, dir: filepath.Join(claude, "projects"), depth: 2},
		{kind: kindCodex, dir: filepath.Join(codex, "sessions")},
	}
}

// transcriptCache keeps summaries by path until the file changes.
type transcriptCache struct {
	mu sync.Mutex
	m  map[string]cachedSummary
}

type cachedSummary struct {
	size    int64
	modTime time.Time
	summary *avenv1.TranscriptSummary
}

func (c *transcriptCache) get(path string, fi fs.FileInfo, load func() (*avenv1.TranscriptSummary, error)) (*avenv1.TranscriptSummary, error) {
	c.mu.Lock()
	if e, ok := c.m[path]; ok && e.size == fi.Size() && e.modTime.Equal(fi.ModTime()) {
		c.mu.Unlock()
		return e.summary, nil
	}
	c.mu.Unlock()
	sum, err := load()
	if err != nil {
		return nil, err
	}
	c.mu.Lock()
	if c.m == nil {
		c.m = map[string]cachedSummary{}
	}
	c.m[path] = cachedSummary{size: fi.Size(), modTime: fi.ModTime(), summary: sum}
	c.mu.Unlock()
	return sum, nil
}

type transcriptFile struct {
	kind string
	path string
	fi   fs.FileInfo
}

func findTranscripts() []transcriptFile {
	var files []transcriptFile
	for _, r := range transcriptRoots() {
		_ = filepath.WalkDir(r.dir, func(p string, d fs.DirEntry, err error) error {
			if err != nil {
				return nil
			}
			depth := 0
			if rel, err := filepath.Rel(r.dir, p); err == nil && rel != "." {
				depth = len(strings.Split(rel, string(filepath.Separator)))
			}
			if d.IsDir() {
				if r.depth > 0 && depth >= r.depth {
					return filepath.SkipDir
				}
				return nil
			}
			if filepath.Ext(p) != ".jsonl" || (r.depth > 0 && depth != r.depth) {
				return nil
			}
			if fi, err := d.Info(); err == nil && fi.Mode().IsRegular() {
				files = append(files, transcriptFile{kind: r.kind, path: p, fi: fi})
			}
			return nil
		})
	}
	return files
}

// ListTranscripts returns agent transcripts on this machine, newest first,
// optionally only those whose cwd is req.cwd or below it.
func (s *Service) ListTranscripts(ctx context.Context, req *avenv1.ListTranscriptsRequest) ([]*avenv1.TranscriptSummary, error) {
	limit := int(req.GetLimit())
	if limit <= 0 {
		limit = defaultTranscriptLimit
	}
	prefix := strings.TrimRight(filepath.Clean(req.GetCwd()), string(filepath.Separator))
	if req.GetCwd() == "" {
		prefix = ""
	}
	files := findTranscripts()
	sort.Slice(files, func(i, j int) bool { return files[i].fi.ModTime().After(files[j].fi.ModTime()) })
	var out []*avenv1.TranscriptSummary
	for _, f := range files {
		if len(out) >= limit || ctx.Err() != nil {
			break
		}
		sum, err := s.transcripts.get(f.path, f.fi, func() (*avenv1.TranscriptSummary, error) {
			t, err := readTranscript(f.kind, f.path)
			if err != nil {
				return nil, err
			}
			return t.Summary, nil
		})
		if err != nil || sum.MessageCount == 0 {
			continue
		}
		if prefix != "" && sum.Cwd != prefix && !strings.HasPrefix(sum.Cwd, prefix+string(filepath.Separator)) {
			continue
		}
		out = append(out, sum)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].UpdatedAtUnixMs > out[j].UpdatedAtUnixMs })
	return out, ctx.Err()
}

// GetTranscript reads one transcript. The path must be a .jsonl file
// under a known transcript directory.
func (s *Service) GetTranscript(_ context.Context, path string) (*avenv1.Transcript, error) {
	kind, err := transcriptKind(path)
	if err != nil {
		return nil, err
	}
	return readTranscript(kind, path)
}

func transcriptKind(path string) (string, error) {
	if path == "" {
		return "", rpc.InvalidArgument("path is required")
	}
	p, err := canonical(path)
	if err != nil || filepath.Ext(p) != ".jsonl" {
		return "", rpc.InvalidArgument("%s is not a transcript file", path)
	}
	for _, r := range transcriptRoots() {
		root, err := canonical(r.dir)
		if err != nil {
			continue
		}
		if rel, err := filepath.Rel(root, p); err == nil && !strings.HasPrefix(rel, "..") && !filepath.IsAbs(rel) {
			if _, err := os.Stat(p); err != nil {
				return "", rpc.NotFound("transcript %s not found", path)
			}
			return r.kind, nil
		}
	}
	return "", rpc.InvalidArgument("%s is not under a Claude Code or Codex transcript directory", path)
}

// ---- parsing ----

// builder collects messages while a transcript file is read.
type builder struct {
	t       *avenv1.Transcript
	lastID  string // Claude message id of the last assistant text message
	aiTitle string // Claude Code's generated title, used without a user message
	started time.Time
	updated time.Time
}

func (b *builder) at(ts time.Time) {
	if ts.IsZero() {
		return
	}
	if b.started.IsZero() || ts.Before(b.started) {
		b.started = ts
	}
	if ts.After(b.updated) {
		b.updated = ts
	}
}

func (b *builder) add(role, text string, ts time.Time) {
	text = strings.TrimSpace(text)
	if text == "" {
		return
	}
	b.t.Messages = append(b.t.Messages, &avenv1.TranscriptMessage{
		Index: uint32(len(b.t.Messages)), Role: role, Text: text, AtUnixMs: unixMs(ts),
	})
	if role == "user" && b.t.Summary.Title == "" {
		b.t.Summary.Title = shorten(text, titleRunes)
	}
}

func unixMs(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixMilli()
}

func readTranscript(kind, path string) (*avenv1.Transcript, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b := &builder{t: &avenv1.Transcript{Summary: &avenv1.TranscriptSummary{Path: path, Kind: kind}}}
	r := bufio.NewReaderSize(f, 1<<20)
	for {
		line, err := r.ReadBytes('\n')
		if len(strings.TrimSpace(string(line))) > 0 {
			if kind == kindCodex {
				b.codexLine(line)
			} else {
				b.claudeLine(line)
			}
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return nil, err
		}
	}
	sum := b.t.Summary
	sum.MessageCount = uint32(len(b.t.Messages))
	sum.StartedAtUnixMs, sum.UpdatedAtUnixMs = unixMs(b.started), unixMs(b.updated)
	if sum.UpdatedAtUnixMs == 0 {
		if fi, err := f.Stat(); err == nil {
			sum.UpdatedAtUnixMs = fi.ModTime().UnixMilli()
		}
	}
	if sum.Title == "" && b.aiTitle != "" {
		sum.Title = shorten(b.aiTitle, titleRunes)
	}
	if sum.Title == "" {
		sum.Title = strings.TrimSuffix(filepath.Base(path), ".jsonl")
	}
	return b.t, nil
}

// Claude Code: one JSON record per line. Only "user" and "assistant"
// records carry the conversation; every other type (attachments, titles,
// API request logs, file history...) is skipped. An assistant turn is
// written as one record per content block sharing message.id.
type claudeRecord struct {
	Type        string    `json:"type"`
	IsMeta      bool      `json:"isMeta"`
	IsSidechain bool      `json:"isSidechain"`
	Cwd         string    `json:"cwd"`
	Timestamp   time.Time `json:"timestamp"`
	AITitle     string    `json:"aiTitle"`
	Message     *struct {
		ID      string          `json:"id"`
		Content json.RawMessage `json:"content"`
	} `json:"message"`
}

type contentBlock struct {
	Type  string         `json:"type"`
	Text  string         `json:"text"`
	Name  string         `json:"name"`
	Input map[string]any `json:"input"`
}

// claudeNoise are user "messages" Claude Code writes itself.
var claudeNoise = []string{"<local-command-", "<command-name>", "<command-message>", "<system-reminder>", "Caveat: The messages below"}

func (b *builder) claudeLine(line []byte) {
	var r claudeRecord
	if json.Unmarshal(line, &r) != nil {
		return
	}
	if r.Cwd != "" && b.t.Summary.Cwd == "" {
		b.t.Summary.Cwd = r.Cwd
	}
	if r.Type == "ai-title" && r.AITitle != "" {
		b.aiTitle = r.AITitle
	}
	if (r.Type != "user" && r.Type != "assistant") || r.Message == nil || r.IsMeta || r.IsSidechain {
		return
	}
	b.at(r.Timestamp)
	var text string
	var blocks []contentBlock
	if json.Unmarshal(r.Message.Content, &text) != nil {
		if json.Unmarshal(r.Message.Content, &blocks) != nil {
			return
		}
	}
	if r.Type == "user" {
		var parts []string
		if text != "" {
			parts = append(parts, text)
		}
		for _, bl := range blocks {
			switch bl.Type {
			case "text":
				parts = append(parts, bl.Text)
			case "image":
				parts = append(parts, "[image]")
			} // tool_result: the tool line already stands for it
		}
		msg := strings.Join(parts, "\n")
		for _, n := range claudeNoise {
			if strings.HasPrefix(strings.TrimSpace(msg), n) {
				return
			}
		}
		b.lastID = ""
		b.add("user", msg, r.Timestamp)
		return
	}
	for _, bl := range blocks {
		switch bl.Type {
		case "text":
			// Merge blocks of one API message into one assistant message.
			n := len(b.t.Messages)
			if r.Message.ID != "" && r.Message.ID == b.lastID && n > 0 && b.t.Messages[n-1].Role == "assistant" {
				b.t.Messages[n-1].Text += "\n\n" + strings.TrimSpace(bl.Text)
				continue
			}
			before := len(b.t.Messages)
			b.add("assistant", bl.Text, r.Timestamp)
			if len(b.t.Messages) > before {
				b.lastID = r.Message.ID
			}
		case "tool_use":
			b.lastID = ""
			b.add("tool", toolLine(bl.Name, bl.Input), r.Timestamp)
		}
	}
}

// Codex: rollout-*.jsonl. Current files wrap each item as
// {"timestamp", "type": "session_meta"|"turn_context"|"response_item"|
// "event_msg", "payload"}; older ones write items bare. Only
// response_item messages and tool calls are used (event_msg repeats them).
type codexLine struct {
	Timestamp string          `json:"timestamp"`
	Type      string          `json:"type"`
	Payload   json.RawMessage `json:"payload"`
}

type codexItem struct {
	Type      string                      `json:"type"`
	Role      string                      `json:"role"`
	Cwd       string                      `json:"cwd"`
	Timestamp string                      `json:"timestamp"`
	Content   []contentBlock              `json:"content"`
	Name      string                      `json:"name"`
	Arguments string                      `json:"arguments"`
	Input     string                      `json:"input"`
	Action    *struct{ Command []string } `json:"action"`
}

// codexNoise are user messages Codex injects (environment, AGENTS.md).
var codexNoise = []string{"<environment_context>", "<user_instructions>", "# AGENTS.md instructions", "<INSTRUCTIONS>"}

func (b *builder) codexLine(line []byte) {
	var l codexLine
	if json.Unmarshal(line, &l) != nil {
		return
	}
	raw := l.Payload
	if len(raw) == 0 {
		raw = line // legacy bare item
	}
	var it codexItem
	if json.Unmarshal(raw, &it) != nil {
		return
	}
	ts := parseTime(l.Timestamp)
	if ts.IsZero() {
		ts = parseTime(it.Timestamp)
	}
	if it.Cwd != "" && b.t.Summary.Cwd == "" {
		b.t.Summary.Cwd = it.Cwd
	}
	if l.Type != "" && l.Type != "response_item" && len(l.Payload) > 0 {
		b.at(ts)
		return
	}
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
			b.at(ts)
			b.add("user", text, ts)
		case "assistant":
			b.at(ts)
			b.add("assistant", text, ts)
		}
	case "function_call":
		var args map[string]any
		_ = json.Unmarshal([]byte(it.Arguments), &args)
		b.at(ts)
		b.add("tool", toolLine(it.Name, args), ts)
	case "local_shell_call":
		var cmd []string
		if it.Action != nil {
			cmd = it.Action.Command
		}
		b.at(ts)
		b.add("tool", toolLine("shell", map[string]any{"command": toAny(cmd)}), ts)
	case "custom_tool_call":
		b.at(ts)
		b.add("tool", toolLine(it.Name, map[string]any{"input": it.Input}), ts)
	}
}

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

// toolLine is the compact form of a tool call: "tool: Bash(git status)".
func toolLine(name string, input map[string]any) string {
	if name == "" {
		name = "tool"
	}
	arg := ""
	for _, k := range []string{"command", "cmd", "file_path", "path", "pattern", "url", "query", "description", "prompt", "input"} {
		if v, ok := input[k]; ok {
			if arg = argString(v); arg != "" {
				break
			}
		}
	}
	if arg == "" {
		keys := make([]string, 0, len(input))
		for k := range input {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			if s, ok := input[k].(string); ok && s != "" {
				arg = s
				break
			}
		}
	}
	if arg == "" {
		return "tool: " + name
	}
	return "tool: " + name + "(" + shorten(arg, toolArgRunes) + ")"
}

// argString renders a tool argument; a command list like
// ["bash", "-lc", "ls"] becomes its script.
func argString(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case []any:
		var parts []string
		for _, e := range x {
			if s, ok := e.(string); ok {
				parts = append(parts, s)
			}
		}
		if len(parts) == 3 && (parts[1] == "-lc" || parts[1] == "-c") {
			return parts[2]
		}
		return strings.Join(parts, " ")
	}
	return ""
}

// shorten returns the first line of s, at most n runes, with "…" when cut.
func shorten(s string, n int) string {
	s = strings.TrimSpace(s)
	cut := false
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s, cut = strings.TrimSpace(s[:i]), true
	}
	if utf8.RuneCountInString(s) > n {
		s, cut = string([]rune(s)[:n]), true
	}
	if cut {
		s += "…"
	}
	return s
}

package knowledge

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"google.golang.org/protobuf/proto"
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

// Listing reads as little as it can: transcripts run to hundreds of MB.
//   - A cwd filter picks the Claude Code project folders by name (see
//     claudeDirName) instead of reading every transcript.
//   - A transcript is listed from its head (cwd, title, start) and tail
//     (last activity). Files up to smallTranscript are read whole.
//   - Message counts need a full read. Those run in parallel and the list
//     waits for them at most countBudget; a count not done by then stays
//     0 (a listed transcript has at least one message, so 0 means "not
//     counted yet") and is filled in for the next list.
//   - Everything is cached per path until the file's size or mtime changes.
const (
	smallTranscript = 256 << 10
	headLimit       = 8 << 20 // a head with no message in it lists nothing
	tailBytes       = 256 << 10
)

// countBudget is how long ListTranscripts waits for message counts.
var countBudget = 600 * time.Millisecond

// transcriptCache keeps summaries by path until the file changes.
type transcriptCache struct {
	mu sync.Mutex
	m  map[string]*cachedSummary
	// sem bounds full reads running at once, across requests.
	sem chan struct{}
}

type cachedSummary struct {
	size    int64
	modTime time.Time
	summary *avenv1.TranscriptSummary // never changed once stored
	// exact: summary comes from reading the whole file.
	exact bool
	// counting is closed when the running full read of the file ends.
	counting chan struct{}
}

func (c *transcriptCache) lookup(path string, fi fs.FileInfo) *cachedSummary {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.m[path]; ok && e.size == fi.Size() && e.modTime.Equal(fi.ModTime()) {
		return e
	}
	return nil
}

func (c *transcriptCache) store(path string, fi fs.FileInfo, sum *avenv1.TranscriptSummary, exact bool) *cachedSummary {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.m == nil {
		c.m = map[string]*cachedSummary{}
	}
	if e, ok := c.m[path]; ok && e.size == fi.Size() && e.modTime.Equal(fi.ModTime()) {
		if exact && !e.exact {
			e.summary, e.exact = sum, true
		}
		return e
	}
	e := &cachedSummary{size: fi.Size(), modTime: fi.ModTime(), summary: sum, exact: exact}
	c.m[path] = e
	return e
}

// head returns the file's summary, read whole when small, else from its
// head and tail.
func (c *transcriptCache) head(f transcriptFile) (*avenv1.TranscriptSummary, error) {
	if e := c.lookup(f.path, f.fi); e != nil {
		c.mu.Lock()
		defer c.mu.Unlock()
		return e.summary, nil
	}
	sum, exact, err := readSummary(f.kind, f.path, f.fi.Size())
	if err != nil {
		return nil, err
	}
	return c.store(f.path, f.fi, sum, exact).summary, nil
}

// count starts (or joins) a full read of each file whose cached summary
// is not exact, and waits until they end, ctx is done or budget passes.
// Reads still running then go on and land in the cache.
func (c *transcriptCache) count(ctx context.Context, files []transcriptFile, budget time.Duration) {
	var wait []chan struct{}
	c.mu.Lock()
	if c.sem == nil {
		c.sem = make(chan struct{}, max(2, runtime.GOMAXPROCS(0)))
	}
	for _, f := range files {
		e, ok := c.m[f.path]
		if !ok || e.exact || e.size != f.fi.Size() || !e.modTime.Equal(f.fi.ModTime()) {
			continue
		}
		if e.counting == nil {
			e.counting = make(chan struct{})
			go c.countFile(f, e.counting)
		}
		wait = append(wait, e.counting)
	}
	c.mu.Unlock()
	if budget <= 0 || len(wait) == 0 {
		return
	}
	timer := time.NewTimer(budget)
	defer timer.Stop()
	for _, ch := range wait {
		select {
		case <-ch:
		case <-timer.C:
			return
		case <-ctx.Done():
			return
		}
	}
}

func (c *transcriptCache) countFile(f transcriptFile, done chan struct{}) {
	defer close(done)
	c.sem <- struct{}{}
	defer func() { <-c.sem }()
	t, err := readTranscript(f.kind, f.path)
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.m[f.path]
	if !ok || e.counting != done {
		return // the file changed meanwhile
	}
	e.counting = nil
	if err == nil {
		e.summary, e.exact = t.Summary, true
	}
}

// summaryOf is the cached summary of f, with MessageCount 0 unless the
// whole file has been read.
func (c *transcriptCache) summaryOf(f transcriptFile) *avenv1.TranscriptSummary {
	c.mu.Lock()
	defer c.mu.Unlock()
	e, ok := c.m[f.path]
	if !ok {
		return nil
	}
	if e.exact {
		return e.summary
	}
	sum := proto.Clone(e.summary).(*avenv1.TranscriptSummary)
	sum.MessageCount = 0
	return sum
}

type transcriptFile struct {
	kind string
	path string
	fi   fs.FileInfo
}

// findTranscripts lists transcript files; with a cwd prefix, only the
// Claude Code project folders that can hold transcripts of it.
func (c *transcriptCache) findTranscripts(prefix string) []transcriptFile {
	var files []transcriptFile
	for _, r := range transcriptRoots() {
		if r.kind == kindClaude && prefix != "" {
			files = append(files, c.claudeFilesUnder(r.dir, prefix)...)
			continue
		}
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

// Claude Code keeps a session in projects/<dir>/<session>.jsonl, where
// <dir> is the session's cwd with every character but [A-Za-z0-9]
// replaced by "-" (per UTF-16 unit: an astral character gives "--"). A
// name longer than claudeDirMax is cut there and gets "-<hash>" appended.
const claudeDirMax = 200

func claudeDirName(path string) string {
	var sb strings.Builder
	for _, r := range path {
		switch {
		case r < utf8.RuneSelf && (r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9'):
			sb.WriteRune(r)
		case r > 0xFFFF:
			sb.WriteString("--")
		default:
			sb.WriteByte('-')
		}
	}
	return sb.String()
}

// claudeDirIs reports whether dir is the project folder Claude Code
// names for cwd.
func claudeDirIs(dir, cwd string) bool {
	enc := claudeDirName(cwd)
	if len(enc) > claudeDirMax {
		return strings.HasPrefix(dir, enc[:claudeDirMax]+"-")
	}
	return dir == enc
}

// claudeDirMayHold reports whether dir can be the folder of prefix or of
// a folder below it. It can also match a sibling ("/a/b-c" for "/a/b"):
// the transcripts' own cwd decides.
func claudeDirMayHold(dir, prefix string) bool {
	enc := claudeDirName(prefix)
	if len(enc) > claudeDirMax {
		enc = enc[:claudeDirMax]
	}
	return dir == enc || strings.HasPrefix(dir, enc+"-")
}

// claudeFilesUnder returns the session files of the project folders that
// can hold transcripts with a cwd at or below prefix. A folder whose name
// does not follow the encoding of its newest session's cwd (another
// Claude Code version, a hand-made folder) is kept too: the cwd in each
// file's head decides.
func (c *transcriptCache) claudeFilesUnder(root, prefix string) []transcriptFile {
	dirs, _ := os.ReadDir(root)
	var out []transcriptFile
	for _, d := range dirs {
		if !d.IsDir() {
			continue
		}
		files := claudeSessions(filepath.Join(root, d.Name()))
		if len(files) == 0 {
			continue
		}
		if !claudeDirMayHold(d.Name(), prefix) {
			newest := files[0]
			for _, f := range files[1:] {
				if f.fi.ModTime().After(newest.fi.ModTime()) {
					newest = f
				}
			}
			if sum, err := c.head(newest); err == nil && sum.Cwd != "" && claudeDirIs(d.Name(), sum.Cwd) {
				continue
			}
		}
		out = append(out, files...)
	}
	return out
}

func claudeSessions(dir string) []transcriptFile {
	entries, _ := os.ReadDir(dir)
	var out []transcriptFile
	for _, e := range entries {
		if e.IsDir() || filepath.Ext(e.Name()) != ".jsonl" {
			continue
		}
		if fi, err := e.Info(); err == nil && fi.Mode().IsRegular() {
			out = append(out, transcriptFile{kind: kindClaude, path: filepath.Join(dir, e.Name()), fi: fi})
		}
	}
	return out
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
	files := s.transcripts.findTranscripts(prefix)
	sort.Slice(files, func(i, j int) bool { return files[i].fi.ModTime().After(files[j].fi.ModTime()) })
	var picked []transcriptFile
	for _, f := range files {
		if len(picked) >= limit || ctx.Err() != nil {
			break
		}
		sum, err := s.transcripts.head(f)
		if err != nil || sum.MessageCount == 0 {
			continue
		}
		if prefix != "" && sum.Cwd != prefix && !strings.HasPrefix(sum.Cwd, prefix+string(filepath.Separator)) {
			continue
		}
		picked = append(picked, f)
	}
	s.transcripts.count(ctx, picked, countBudget)
	out := make([]*avenv1.TranscriptSummary, 0, len(picked))
	for _, f := range picked {
		if sum := s.transcripts.summaryOf(f); sum != nil {
			out = append(out, sum)
		}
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
	fi, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	t, err := readTranscript(kind, path)
	if err != nil {
		return nil, err
	}
	if after, err := os.Stat(path); err == nil && after.Size() == fi.Size() && after.ModTime().Equal(fi.ModTime()) {
		s.transcripts.store(path, fi, t.Summary, true)
	}
	return t, nil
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
	gotUser bool // a user message was added
}

func newBuilder(kind, path string) *builder {
	return &builder{t: &avenv1.Transcript{Summary: &avenv1.TranscriptSummary{Path: path, Kind: kind}}}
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
	if role == "user" {
		b.gotUser = true
		if b.t.Summary.Title == "" {
			b.t.Summary.Title = shorten(text, titleRunes)
		}
	}
}

func unixMs(t time.Time) int64 {
	if t.IsZero() {
		return 0
	}
	return t.UnixMilli()
}

// feed passes the lines of r to b until EOF, until limit bytes are read
// (limit > 0), or until stop says so. It reports whether it reached EOF.
func (b *builder) feed(kind string, r io.Reader, limit int64, stop func() bool) (bool, error) {
	br := bufio.NewReaderSize(r, 1<<20)
	var n int64
	for {
		line, err := br.ReadBytes('\n')
		n += int64(len(line))
		if len(bytes.TrimSpace(line)) > 0 {
			if kind == kindCodex {
				b.codexLine(line)
			} else {
				b.claudeLine(line)
			}
		}
		if err == io.EOF {
			return true, nil
		}
		if err != nil {
			return false, err
		}
		if (limit > 0 && n >= limit) || (stop != nil && stop()) {
			return false, nil
		}
	}
}

// summary finishes b's summary; modTime stands in for a missing time.
func (b *builder) summary(modTime time.Time) *avenv1.TranscriptSummary {
	sum := b.t.Summary
	sum.MessageCount = uint32(len(b.t.Messages))
	sum.StartedAtUnixMs, sum.UpdatedAtUnixMs = unixMs(b.started), unixMs(b.updated)
	if sum.UpdatedAtUnixMs == 0 {
		sum.UpdatedAtUnixMs = modTime.UnixMilli()
	}
	if sum.Title == "" && b.aiTitle != "" {
		sum.Title = shorten(b.aiTitle, titleRunes)
	}
	if sum.Title == "" {
		sum.Title = strings.TrimSuffix(filepath.Base(sum.Path), ".jsonl")
	}
	return sum
}

func readTranscript(kind, path string) (*avenv1.Transcript, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b := newBuilder(kind, path)
	if _, err := b.feed(kind, f, 0, nil); err != nil {
		return nil, err
	}
	var mod time.Time
	if fi, err := f.Stat(); err == nil {
		mod = fi.ModTime()
	}
	b.summary(mod)
	return b.t, nil
}

// readSummary summarizes a transcript of the given size. A small file is
// read whole (exact). Otherwise the head gives cwd, title and start, the
// tail the last activity, and MessageCount is only 0 (no message in the
// head: not listed) or 1 (has messages, count unknown).
func readSummary(kind, path string, size int64) (sum *avenv1.TranscriptSummary, exact bool, err error) {
	if size <= smallTranscript {
		t, err := readTranscript(kind, path)
		if err != nil {
			return nil, false, err
		}
		return t.Summary, true, nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, false, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, false, err
	}
	b := newBuilder(kind, path)
	eof, err := b.feed(kind, f, headLimit, func() bool { return b.gotUser && b.t.Summary.Cwd != "" })
	if err != nil {
		return nil, false, err
	}
	if eof {
		return b.summary(fi.ModTime()), true, nil
	}
	found := len(b.t.Messages) > 0
	// The tail: skip the first, likely partial, line. The cwd is set so
	// the tail builder does not decode lines only to find it.
	if off := fi.Size() - tailBytes; off > 0 {
		tail := newBuilder(kind, path)
		tail.t.Summary.Cwd = "-"
		br := bufio.NewReader(io.NewSectionReader(f, off, tailBytes))
		if _, err := br.ReadBytes('\n'); err == nil {
			if _, err := tail.feed(kind, br, 0, nil); err != nil {
				return nil, false, err
			}
			b.at(tail.updated)
			found = found || len(tail.t.Messages) > 0
		}
	}
	sum = b.summary(fi.ModTime())
	sum.MessageCount = 0
	if found {
		sum.MessageCount = 1
	}
	return sum, false, nil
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
	if b.claudeSkip(line) {
		return
	}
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

var (
	markType       = []byte(`"type":"`)
	markUser       = []byte(`"type":"user"`)
	markAssistant  = []byte(`"type":"assistant"`)
	markAITitle    = []byte(`"type":"ai-title"`)
	markCwd        = []byte(`"cwd":"`)
	markToolResult = []byte(`"tool_result"`)
	markText       = []byte(`"type":"text"`)
	markImage      = []byte(`"type":"image"`)
	markThinking   = []byte(`"type":"thinking"`)
	markToolUse    = []byte(`"type":"tool_use"`)
	markMeta       = []byte(`"isMeta":true`)
	markSidechain  = []byte(`"isSidechain":true`)
	markTimestamp  = []byte(`"timestamp":"`)
)

// claudeSkip handles, without decoding it, a line that cannot add a
// message or the title, and reports whether it did. Most of a transcript's
// bytes are attachments, API logs and tool results; decoding them made
// listing take seconds. Claude Code writes compact JSON, so a record's
// type is found as a plain substring; a quote inside a JSON string is
// escaped, so the markers below cannot come from string content. Lines in
// any other layout are decoded in full.
func (b *builder) claudeSkip(line []byte) bool {
	if !bytes.Contains(line, markType) {
		return false
	}
	needCwd := b.t.Summary.Cwd == "" && bytes.Contains(line, markCwd)
	user, assistant := bytes.Contains(line, markUser), bytes.Contains(line, markAssistant)
	if !user && !assistant && !bytes.Contains(line, markAITitle) {
		return !needCwd
	}
	// A user record holding only tool results: no message, only its
	// timestamp and the reset of assistant-text merging, as claudeLine.
	if user && !assistant && !needCwd && bytes.Contains(line, markToolResult) &&
		!bytes.Contains(line, markText) && !bytes.Contains(line, markImage) {
		if !bytes.Contains(line, markMeta) && !bytes.Contains(line, markSidechain) {
			b.at(lineTime(line))
			b.lastID = ""
		}
		return true
	}
	// An assistant record holding only thinking: likewise its timestamp.
	if assistant && !user && !needCwd && bytes.Contains(line, markThinking) &&
		!bytes.Contains(line, markText) && !bytes.Contains(line, markToolUse) {
		if !bytes.Contains(line, markMeta) && !bytes.Contains(line, markSidechain) {
			b.at(lineTime(line))
		}
		return true
	}
	return false
}

// lineTime is the first "timestamp" value of a raw record line.
func lineTime(line []byte) time.Time {
	i := bytes.Index(line, markTimestamp)
	if i < 0 {
		return time.Time{}
	}
	rest := line[i+len(markTimestamp):]
	j := bytes.IndexByte(rest, '"')
	if j < 0 {
		return time.Time{}
	}
	return parseTime(string(rest[:j]))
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

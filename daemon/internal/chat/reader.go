// Package chat shows an agent's session as a conversation: it reads the
// agent CLI's own transcript (Claude Code's session JSONL, Codex's rollout
// file) on the machine running the agent and streams its messages with
// the agent's state (watch_agent_chat). Input goes the other way through
// write_session, into the same terminal.
package chat

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"google.golang.org/protobuf/proto"
)

const (
	kindClaude = "claude-code"
	kindCodex  = "codex"

	// maxText bounds a user or assistant message, in bytes.
	maxText = 64 << 10
	// maxToolText bounds a tool's input and output, in bytes.
	maxToolText = 8 << 10
	// maxPage bounds the messages of one frame, in bytes. The connection to
	// a machine holds at most 8 MB for a client (machines/outbox.go): a
	// frame over that ends every call the client has there.
	maxPage = 4 << 20
	// bigLine: a line longer than this is decoded only when it can hold a
	// message (attachments and file snapshots run to megabytes).
	bigLine = 1 << 20
)

// Reader turns one transcript file into chat messages. It reads the file
// incrementally: each Update reads only the bytes added since the last
// one, and a last line not terminated yet is read again once it is. A
// file that shrank or was replaced is read again from the start (gen
// changes). Unknown record types and lines that do not parse are skipped.
// Safe for concurrent use.
type Reader struct {
	kind, path string

	mu   sync.Mutex
	fi   os.FileInfo // the file read so far, for os.SameFile
	off  int64       // bytes consumed: complete lines only
	gen  uint64      // bumped when messages held are gone (see Gen)
	rev  uint64      // bumped on every change; revs[i] is msgs[i]'s
	msgs []*avenv1.ChatMessage
	revs []uint64

	// Claude Code: the transcript's records as a tree (branches.go), those
	// seen so far, the record being read, and each message's record.
	nodes  map[string]*branchNode
	linked map[string]bool
	cur    string
	owners []string

	// Claude Code: message.id of the assistant message whose text the last
	// message holds (blocks of one reply are merged); tool_use id → index.
	lastID string
	tools  map[string]int
	// Where each message's images are (message index → by part).
	imgs map[int][]imgLoc
	// The model, effort and permission mode the transcript last named.
	model, effort, perm string
	// Claude Code: the version that wrote the last record, and the outputs
	// of /model so far: how many, and the last with its argument.
	version               string
	modelAnswers          int
	modelArg, modelAnswer string
	// Claude Code: the last slash command's message (-1: none) and the
	// uuid of the record holding its output; the context in use, and the
	// window and buffer /context last showed.
	cmd                           int
	cmdUUID                       string
	ctxUsed, ctxWindow, ctxBuffer uint64
	// Claude Code: the last AskUserQuestion call and what it asks.
	askID string
	asks  []askQuestion
	// Claude Code: background shells, artifacts and pull requests (footer.go).
	ex extras
}

// NewReader reads kind's ("claude-code" or "codex") transcript at path.
func NewReader(kind, path string) *Reader {
	return &Reader{kind: kind, path: path, tools: map[string]int{}, imgs: map[int][]imgLoc{}, cmd: -1,
		nodes: map[string]*branchNode{}, linked: map[string]bool{}, ex: newExtras()}
}

// Update reads what was appended since the last call. It reports whether
// messages were added or changed.
func (r *Reader) Update() (bool, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	f, err := os.Open(r.path)
	if err != nil {
		return false, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return false, err
	}
	changed := false
	if r.fi != nil && (!os.SameFile(r.fi, fi) || fi.Size() < r.off) {
		r.resetLocked()
		changed = true
	}
	r.fi = fi
	if fi.Size() == r.off {
		return changed, nil
	}
	before := r.rev
	br := bufio.NewReaderSize(io.NewSectionReader(f, r.off, fi.Size()-r.off), 256<<10)
	if r.kind == kindClaude && fi.Size()-r.off >= parallelFrom {
		err := r.readClaudeParallel(br)
		return changed || r.rev != before, err
	}
	for {
		line, err := br.ReadBytes('\n')
		if errors.Is(err, io.EOF) {
			break // a partial last line: read again when it is complete
		}
		if err != nil {
			return changed || r.rev != before, err
		}
		off := r.off
		r.off += int64(len(line))
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		if r.kind == kindCodex {
			r.codexLine(line, off)
		} else {
			l := decodeClaude(line)
			r.applyClaude(&l, off, len(line))
		}
	}
	return changed || r.rev != before, nil
}

func (r *Reader) resetLocked() {
	r.off, r.msgs, r.revs, r.lastID = 0, nil, nil, ""
	r.tools = map[string]int{}
	r.imgs = map[int][]imgLoc{}
	r.model, r.effort, r.perm = "", "", ""
	r.version, r.modelArg, r.modelAnswer = "", "", "" // modelAnswers only grows
	r.cmd, r.cmdUUID = -1, ""
	r.nodes, r.linked = map[string]*branchNode{}, map[string]bool{}
	r.cur, r.owners = "", nil
	r.ctxUsed, r.ctxWindow, r.ctxBuffer = 0, 0, 0
	r.askID, r.asks = "", nil
	r.ex = newExtras()
	r.gen++
	r.rev++
}

// Gen changes when the file is read again from the start and when messages
// were taken back (branches.go); messages seen under an older gen, and
// their indexes, are gone.
func (r *Reader) Gen() uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.gen
}

// Len is the number of messages.
func (r *Reader) Len() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.msgs)
}

// Since returns copies of the messages added or changed after rev (all of
// them for rev 0, at most the newest limit when limit > 0), oldest first,
// with the current rev and gen. A first read (rev 0) is also bounded by size
// (maxPage).
func (r *Reader) Since(rev uint64, limit int) (msgs []*avenv1.ChatMessage, now, gen uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	start := 0
	if rev == 0 && limit > 0 && len(r.msgs) > limit {
		start = len(r.msgs) - limit
	}
	if rev == 0 && limit > 0 {
		start = r.pageLocked(start, len(r.msgs))
	}
	for i := start; i < len(r.msgs); i++ {
		if r.revs[i] > rev {
			msgs = append(msgs, proto.Clone(r.msgs[i]).(*avenv1.ChatMessage))
		}
	}
	return msgs, r.rev, r.gen
}

// pageLocked moves start up until the messages from it to end fit maxPage;
// the last one always stays.
func (r *Reader) pageLocked(start, end int) int {
	size := 0
	for i := end - 1; i >= start; i-- {
		if size += proto.Size(r.msgs[i]); size > maxPage && i < end-1 {
			return i + 1
		}
	}
	return start
}

// Before returns copies of at most limit messages before index, the newest
// that fit maxPage.
func (r *Reader) Before(index, limit int) []*avenv1.ChatMessage {
	r.mu.Lock()
	defer r.mu.Unlock()
	index = min(index, len(r.msgs))
	start := r.pageLocked(max(0, index-limit), index)
	out := make([]*avenv1.ChatMessage, 0, index-start)
	for _, m := range r.msgs[start:index] {
		out = append(out, proto.Clone(m).(*avenv1.ChatMessage))
	}
	return out
}

// Running is the summary of the last tool call still waiting for its
// result, if the last message is one.
func (r *Reader) Running() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	for i := len(r.msgs) - 1; i >= 0; i-- {
		m := r.msgs[i]
		if m.Role != avenv1.ChatRole_CHAT_ROLE_TOOL {
			return ""
		}
		if !m.Tool.GetDone() {
			return m.Tool.GetSummary()
		}
	}
	return ""
}

// Asking is the AskUserQuestion call still waiting for its answers; no
// questions when there is none.
func (r *Reader) Asking() (id string, qs []askQuestion) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if _, open := r.tools[r.askID]; !open {
		return "", nil
	}
	return r.askID, r.asks
}

// Last returns a copy of the last message, nil when there is none, with the
// current gen.
func (r *Reader) Last() (*avenv1.ChatMessage, uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.msgs) == 0 {
		return nil, r.gen
	}
	return proto.Clone(r.msgs[len(r.msgs)-1]).(*avenv1.ChatMessage), r.gen
}

// Version is the Claude Code version that wrote the transcript's last
// record: the one running, "" when no record names it.
func (r *Reader) Version() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.version
}

// ModelAnswer is how many /model outputs the transcript holds, and the
// last one with the argument it answers.
func (r *Reader) ModelAnswer() (n int, arg, answer string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.modelAnswers, r.modelArg, r.modelAnswer
}

// Mode is the model, effort and permission mode the transcript last named
// (Claude Code: its main thread's api-request records, what /model says it
// set, and permission-mode records; Codex: turn_context). Empty when it named none.
func (r *Reader) Mode() (model, effort, perm string) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.model, r.effort, r.perm
}

// Context is the context in use (the last reply's tokens, or /context's
// figure when it came later), and the window and autocompact buffer
// /context showed; 0 when unknown.
func (r *Reader) Context() (used, window, buffer uint64) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.ctxUsed, r.ctxWindow, r.ctxBuffer
}

func (r *Reader) setMode(model, effort, perm string) {
	if model == r.model && effort == r.effort && perm == r.perm {
		return
	}
	r.model, r.effort, r.perm = model, effort, perm
	r.rev++
}

// addImage adds img to message i, its bytes at loc.
func (r *Reader) addImage(i int, img rawImage, loc imgLoc) {
	if i < 0 || i >= len(r.msgs) {
		return
	}
	m := r.msgs[i]
	m.Images = append(m.Images, imageRef(len(m.Images), img))
	r.imgs[i] = append(r.imgs[i], loc)
	r.touch(i)
}

// add appends a message and returns its index.
func (r *Reader) add(m *avenv1.ChatMessage) int {
	m.Index = uint32(len(r.msgs))
	r.rev++
	r.msgs = append(r.msgs, m)
	r.revs = append(r.revs, r.rev)
	r.owners = append(r.owners, r.cur)
	return int(m.Index)
}

// touch marks message i changed.
func (r *Reader) touch(i int) {
	r.rev++
	r.revs[i] = r.rev
}

func (r *Reader) addText(role avenv1.ChatRole, text string, at int64) int {
	text = clipText(trimBlank(text), maxText)
	if text == "" {
		return -1
	}
	return r.add(&avenv1.ChatMessage{Role: role, Text: text, AtUnixMs: at})
}

// addCompaction adds the divider for a compaction.
func (r *Reader) addCompaction(c *avenv1.ChatCompaction, at int64) {
	r.lastID = ""
	r.add(&avenv1.ChatMessage{Role: avenv1.ChatRole_CHAT_ROLE_SYSTEM, Text: compactedText, Compaction: c, AtUnixMs: at})
}

const compactedText = "Conversation compacted"

// compactSummary sets the summary of the last compaction, when the last
// message is its divider and it has none yet; else it adds a divider for
// it (a summary without its boundary record).
func (r *Reader) compactSummary(text string, at int64) {
	text = clipText(trimBlank(compactSummaryText(text)), maxText)
	if n := len(r.msgs); n > 0 {
		if c := r.msgs[n-1].Compaction; c != nil && c.Summary == "" {
			c.Summary = text
			r.owners[n-1] = r.cur
			r.touch(n - 1)
			return
		}
	}
	r.addCompaction(&avenv1.ChatCompaction{Summary: text}, at)
}

// compactSummaryText is the summary of a compaction without what the CLI
// tells the model around it: Claude Code's opening line, its
// system-reminder blocks and the instructions after the summary.
func compactSummaryText(s string) string {
	s = reminderRE.ReplaceAllString(s, "")
	s = strings.TrimSpace(s)
	if i := strings.Index(s, "\n"); i >= 0 && strings.HasPrefix(s, "This session is being continued from a previous conversation") {
		s = s[i+1:]
	}
	for _, tail := range compactTails {
		if i := strings.Index(s, tail); i >= 0 {
			s = s[:i]
		}
	}
	s = strings.TrimSpace(s)
	s = strings.TrimPrefix(s, "Summary:")
	return s
}

var (
	reminderRE   = regexp.MustCompile(`(?s)<system-reminder>.*?</system-reminder>`)
	compactTails = []string{
		"\nIf you need specific details from before compaction",
		"\nContinue the conversation from where it left off",
		"\nPlease continue the conversation from where we left it off",
	}
)

func (r *Reader) addTool(id string, t *avenv1.ChatTool, at int64) {
	t.Input = clipText(t.Input, maxToolText)
	i := r.add(&avenv1.ChatMessage{Role: avenv1.ChatRole_CHAT_ROLE_TOOL, Tool: t, AtUnixMs: at})
	if id != "" {
		r.tools[id] = i
	}
}

// result sets the output of the tool call with the given id and returns
// its message's index, -1 when there is none.
func (r *Reader) result(id, output string, failed bool) int {
	i, ok := r.tools[id]
	if !ok {
		return -1
	}
	delete(r.tools, id)
	t := r.msgs[i].Tool
	t.Output, t.Done, t.Failed = clipText(trimBlank(output), maxToolText), true, failed
	r.touch(i)
	return i
}

// clipText cuts s to at most n bytes at a rune boundary, marking the cut.
func clipText(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !runeStart(s[cut]) {
		cut--
	}
	return s[:cut] + "\n… (cut)"
}

func runeStart(b byte) bool { return b&0xC0 != 0x80 }

// trimBlank drops blank lines and trailing space at both ends, keeping
// the first line's indentation.
func trimBlank(s string) string {
	lines := bytes.Split([]byte(s), []byte("\n"))
	lo, hi := 0, len(lines)
	for lo < hi && len(bytes.TrimSpace(lines[lo])) == 0 {
		lo++
	}
	for hi > lo && len(bytes.TrimSpace(lines[hi-1])) == 0 {
		hi--
	}
	out := slices.Clone(lines[lo:hi])
	for i := range out {
		out[i] = bytes.TrimRight(out[i], " \t\r")
	}
	return string(bytes.Join(out, []byte("\n")))
}

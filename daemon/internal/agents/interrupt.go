package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// Claude Code fires no hook when the user interrupts a turn (Esc, the
// chat's Stop, "No" to a permission prompt), so hooks alone would leave the
// agent WORKING, or NEEDS_INPUT, until its next prompt. While a turn runs,
// track checks two things Claude Code writes itself (seen with 2.1.355):
//
//   - its session file, <config>/sessions/<pid>.json, whose status goes
//     busy → idle ("shell" when only background commands run on) with the
//     time it changed, however the turn ended. This is the only trace of a
//     message taken back before any reply: the transcript says nothing.
//   - the transcript's "[Request interrupted by user…]" record, for a CLI
//     without that status, or whose status stays busy because a background
//     sub-agent works on.
//
// Both must be newer than the turn and hold for two checks with no hook in
// between: a message queued behind the interrupted turn starts the next one
// at once, and is work, not an end.

// InterruptedDetail is the status detail of an agent the user interrupted.
// Clients and Telegram do not announce that end as news.
const InterruptedDetail = "Interrupted"

// interruptCheck is how often a running turn is checked for an interrupt.
const interruptCheck = 500 * time.Millisecond

// markerTail is how much of a transcript's end is searched for the
// interrupt record; only small records follow it.
const markerTail = 64 << 10

// turn is an agent's running turn: from the hook that made it busy
// (WORKING or NEEDS_INPUT) to the one that ends it.
type turn struct {
	started time.Time
	hooks   uint64 // hooks applied since
}

func busy(st avenv1.AgentStatus) bool {
	return st == avenv1.AgentStatus_AGENT_STATUS_WORKING || st == avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
}

// noteTurn records a hook that took agent old to status now.
func (s *Service) noteTurn(old *avenv1.Agent, now avenv1.AgentStatus) {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	if !busy(now) {
		delete(s.turns, old.GetId())
		return
	}
	t := s.turns[old.GetId()]
	if t.started.IsZero() {
		t.started = s.now()
		if busy(old.GetStatus()) {
			// Busy since before this daemon took over (a hand-off).
			t.started = time.UnixMilli(old.GetUpdatedAtUnixMs())
		}
	}
	t.hooks++
	s.turns[old.GetId()] = t
}

func (s *Service) turnOf(id string) turn {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	return s.turns[id]
}

// turnWatch is what track remembers between two checks.
type turnWatch struct {
	seen turn // the turn the last check found stopped; zero: it did not
	// The transcript as last searched, to read it again only once it grew.
	path   string
	size   int64
	marker time.Time
	// An interrupted turn's message is looked for in the input line until
	// then (zero: not).
	backUntil time.Time
}

// takenBackWait is how long after an interrupt Claude Code may take to put
// the message back on screen and to record it as its last prompt.
const takenBackWait = 10 * time.Second

// checkInterrupt moves agent id to IDLE once its running turn has been
// found stopped twice in a row.
func (s *Service) checkInterrupt(ctx context.Context, id, sess string, w *turnWatch) {
	t := s.turnOf(id)
	if t.started.IsZero() {
		w.seen = turn{}
		if !w.backUntil.IsZero() {
			s.findTakenBack(ctx, id, sess, w)
		}
		return
	}
	w.backUntil = time.Time{}
	a, err := s.Get(ctx, id)
	if err != nil || a.SessionId != sess || !busy(a.Status) {
		w.seen = turn{}
		return
	}
	status, at := claudeStatus(a.TranscriptPath, a.CliSessionId, t.started)
	atPrompt := (status == "idle" || status == "shell") && at.After(t.started)
	marked := status != "waiting" && w.interruptedAt(a.TranscriptPath).After(t.started)
	if !atPrompt && !marked {
		w.seen = turn{}
		return
	}
	if w.seen != t {
		w.seen = t
		return
	}
	w.seen = turn{}
	stopped := false
	s.update(ctx, id, func(a *avenv1.Agent) {
		if a.SessionId != sess || !busy(a.Status) || s.turnOf(id) != t {
			return // a hook came in meanwhile
		}
		stopped = true
		a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_IDLE, InterruptedDetail
		if atPrompt {
			a.RunningSubagents = 0 // busy while one runs
		}
		s.setEliciting(id, false)
		s.flagMu.Lock()
		delete(s.turns, id)
		s.flagMu.Unlock()
	})
	if stopped && !w.interruptedAt(a.TranscriptPath).After(t.started) {
		w.backUntil = s.now().Add(takenBackWait)
		s.findTakenBack(ctx, id, sess, w)
	}
}

// findTakenBack marks the message of an interrupted turn as a draft once
// the screen shows it in the input line.
func (s *Service) findTakenBack(ctx context.Context, id, sess string, w *turnWatch) {
	a, err := s.Get(ctx, id)
	if err != nil || a.SessionId != sess || a.StatusDetail != InterruptedDetail || s.now().After(w.backUntil) || s.markTakenBack(a) {
		w.backUntil = time.Time{}
	}
}

// markTakenBack: Claude Code puts a message interrupted before any reply
// back in its input line. When the screen shows it there, the terminal
// holds a draft, which nothing may type after.
func (s *Service) markTakenBack(a *avenv1.Agent) bool {
	t, ok := s.terms.(interface {
		Screen(id string, scrollback int) (sessions.Screen, error)
		MarkDraft(id string)
	})
	if !ok {
		return true // nothing to look at
	}
	recorded, sent := lastPrompts(readTail(a.TranscriptPath, transcriptTail))
	if sc, err := t.Screen(a.SessionId, 0); err == nil && (inputHolds(sc.Text, sent) || inputHolds(sc.Text, recorded)) {
		t.MarkDraft(a.SessionId)
		return true
	}
	return false
}

// inputHolds reports whether Claude Code's input line starts with prompt,
// or with a stand-in for a long paste or an image. The line may also show a
// suggestion, which is no draft.
func inputHolds(screen, prompt string) bool {
	input := InputLine(screen)
	if FoldedInput(input) {
		return true
	}
	// The last-prompt record has the prompt on one line.
	want := []rune(NoSpace(prompt))
	if len(want) > 40 { // it may be cut
		want = want[:40]
	}
	return len(want) > 0 && strings.HasPrefix(NoSpace(input), string(want))
}

// NoSpace is s without white space: the input line wraps and indents what
// it holds.
func NoSpace(s string) string { return strings.Join(strings.Fields(s), "") }

// InputLine is what Claude Code's input line shows on screen: the text from
// the last "❯" at the start of a row down to the rule under it.
func InputLine(screen string) string {
	rows := strings.Split(screen, "\n")
	for i := len(rows) - 1; i >= 0; i-- {
		first, ok := strings.CutPrefix(rows[i], "❯")
		if !ok {
			continue
		}
		out := []string{first}
		for _, r := range rows[i+1:] {
			if strings.HasPrefix(r, "───") {
				break
			}
			out = append(out, r)
		}
		return strings.TrimSpace(strings.Join(out, "\n"))
	}
	return ""
}

// InputEmpty reports whether screen shows Claude Code's input line, between
// its two rules, with nothing in it. A suggestion shown there reads as text.
func InputEmpty(screen string) bool {
	rows := strings.Split(screen, "\n")
	for i := len(rows) - 2; i > 0; i-- {
		if in, ok := strings.CutPrefix(rows[i], "❯"); ok {
			return strings.TrimSpace(in) == "" && strings.HasPrefix(rows[i-1], "───") && strings.HasPrefix(rows[i+1], "───")
		}
	}
	return false
}

var foldedRE = regexp.MustCompile(`^\[(Pasted text|Image) #\d+[^\]]*\]`)

// FoldedInput reports whether an input line starts with what Claude Code
// folds a long paste or an image to ("[Pasted text #1 +11 lines]").
func FoldedInput(input string) bool { return foldedRE.MatchString(input) }

// claudeStatus reads the status Claude Code keeps of session id, and when
// it changed, from the sessions folder beside its transcripts
// (<config>/projects/<folder>/<id>.jsonl). Files not written since the turn
// started are skipped: they say nothing about it. "" when none does.
func claudeStatus(transcript, id string, since time.Time) (string, time.Time) {
	projects := filepath.Dir(filepath.Dir(transcript))
	if id == "" || filepath.Base(projects) != "projects" {
		return "", time.Time{}
	}
	dir := filepath.Join(filepath.Dir(projects), "sessions")
	files, _ := os.ReadDir(dir)
	since = since.Add(-time.Second) // file times are coarser than the clock
	var status string
	var at time.Time
	for _, f := range files {
		if filepath.Ext(f.Name()) != ".json" {
			continue
		}
		if fi, err := f.Info(); err != nil || fi.ModTime().Before(since) {
			continue
		}
		b, err := os.ReadFile(filepath.Join(dir, f.Name()))
		if err != nil {
			continue
		}
		var rec struct {
			SessionID       string `json:"sessionId"`
			Status          string `json:"status"`
			StatusUpdatedAt int64  `json:"statusUpdatedAt"`
		}
		if json.Unmarshal(b, &rec) != nil || rec.SessionID != id || rec.Status == "" {
			continue
		}
		if t := time.UnixMilli(rec.StatusUpdatedAt); status == "" || t.After(at) {
			status, at = rec.Status, t
		}
	}
	return status, at
}

// interruptedAt is when the user interrupted the transcript's last turn;
// zero when something of the conversation follows, or nothing says so.
func (w *turnWatch) interruptedAt(path string) time.Time {
	fi, err := os.Stat(path)
	if err != nil {
		return time.Time{}
	}
	if path != w.path || fi.Size() != w.size {
		w.path, w.size, w.marker = path, fi.Size(), interruptMarker(readTail(path, markerTail))
	}
	return w.marker
}

const interruptText = "[Request interrupted by user"

// interruptMarker is the time of the interrupt record when it is the last
// message of the conversation in b; zero otherwise.
func interruptMarker(b []byte) time.Time {
	i := bytes.LastIndex(b, []byte(interruptText))
	if i < 0 {
		return time.Time{}
	}
	var at time.Time
	for line := range bytes.Lines(b[bytes.LastIndexByte(b[:i], '\n')+1:]) {
		var rec struct {
			Type        string    `json:"type"`
			IsSidechain bool      `json:"isSidechain"`
			Timestamp   time.Time `json:"timestamp"`
			Message     struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if json.Unmarshal(line, &rec) != nil || rec.IsSidechain || rec.Type != "user" && rec.Type != "assistant" {
			continue
		}
		at = time.Time{}
		if rec.Type == "user" && strings.HasPrefix(assistantText(rec.Message.Content), interruptText) {
			at = rec.Timestamp
		}
	}
	return at
}

var pastedTagRE = regexp.MustCompile(`</?pasted_content(?: id="[^"]*")?>`)

// lastPrompts are the prompt Claude Code last recorded as such (a
// last-prompt record) in b, and the last message the user sent. It may
// write the first only some time after an interrupt; until then that is
// the prompt before.
func lastPrompts(b []byte) (recorded, sent string) {
	for line := range bytes.Lines(b) {
		var rec struct {
			Type         string `json:"type"`
			LastPrompt   string `json:"lastPrompt"`
			PromptSource string `json:"promptSource"`
			IsMeta       bool   `json:"isMeta"`
			IsSidechain  bool   `json:"isSidechain"`
			Message      struct {
				Content json.RawMessage `json:"content"`
			} `json:"message"`
		}
		if !bytes.Contains(line, []byte(`"lastPrompt"`)) && !bytes.Contains(line, []byte(`"promptSource"`)) || json.Unmarshal(line, &rec) != nil {
			continue
		}
		switch {
		case rec.Type == "last-prompt":
			recorded = rec.LastPrompt
		case rec.Type == "user" && !rec.IsMeta && !rec.IsSidechain && rec.PromptSource != "" && rec.PromptSource != "system":
			if t := assistantText(rec.Message.Content); t != "" {
				sent = pastedTagRE.ReplaceAllString(t, "")
			}
		}
	}
	return recorded, sent
}

// readTail returns the last max bytes of the file at path; nil when it
// cannot be read.
func readTail(path string, max int64) []byte {
	if path == "" {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return nil
	}
	defer f.Close()
	if fi, err := f.Stat(); err == nil && fi.Size() > max {
		if _, err := f.Seek(fi.Size()-max, io.SeekStart); err != nil {
			return nil
		}
	}
	b, err := io.ReadAll(io.LimitReader(f, max))
	if err != nil {
		return nil
	}
	return b
}

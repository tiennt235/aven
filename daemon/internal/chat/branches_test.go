package chat

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
)

// testdata/claude-rewind.jsonl and claude-rewind-compact.jsonl are sessions
// of Claude Code 2.1.354 (attachments' content, signatures and summaries
// cut), with messages taken back by Esc before the reply and by /rewind.

func fixtureLines(t *testing.T, name string) []string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", name))
	if err != nil {
		t.Fatal(err)
	}
	return strings.Split(strings.TrimSpace(string(b)), "\n")
}

// through is the fixture up to the reply holding text, included.
func through(t *testing.T, all []string, text string) []string {
	t.Helper()
	i := slices.IndexFunc(all, func(l string) bool {
		return strings.Contains(l, `"type":"assistant"`) && strings.Contains(l, `"text":"`+text+`"`)
	})
	if i < 0 {
		t.Fatalf("no reply %q in the fixture", text)
	}
	return all[:i+1]
}

func chatOf(t *testing.T, ls []string) []string {
	t.Helper()
	msgs, _, _ := readAll(t, kindClaude, writeLines(t, ls...)).Since(0, 0)
	return lines(msgs)
}

// The first message and a later one were taken back with Esc before the
// reply. Esc after a partial reply keeps both.
func TestClaudeEscBeforeReply(t *testing.T) {
	all := fixtureLines(t, "claude-rewind.jsonl")
	equal(t, chatOf(t, through(t, all, "ok three")), []string{
		"user: say ok one", "assistant: ok one",
		"user: say ok two", "assistant: ok two",
		"user: write the numbers 1 to 400 in words, one per line", "assistant: one\ntwo\nthree",
		"user: [Request interrupted by user]",
		"user: say ok three", "assistant: ok three",
	})
}

// With no hook records the first message has no parent, nor has the one
// sent after it was taken back.
func TestClaudeEscFirstMessage(t *testing.T) {
	equal(t, chatOf(t, []string{
		`{"parentUuid":null,"type":"user","uuid":"a","message":{"role":"user","content":"taken back"}}`,
		`{"parentUuid":null,"type":"user","uuid":"b","message":{"role":"user","content":"sent"}}`,
	}), []string{"user: sent"})
}

// /rewind to "say ok two", past a partial reply that was interrupted.
func TestClaudeRewind(t *testing.T) {
	all := fixtureLines(t, "claude-rewind.jsonl")
	equal(t, chatOf(t, through(t, all, "ok four")), []string{
		"user: say ok one", "assistant: ok one",
		"user: say ok four", "assistant: ok four",
	})
}

// The message is shown until the next one arrives, in a later read; then
// it goes, indexes close up and gen changes, so clients replace what they
// hold.
func TestClaudeTakenBackLater(t *testing.T) {
	path := writeLines(t,
		`{"parentUuid":null,"type":"user","uuid":"u1","message":{"role":"user","content":"look"}}`,
		`{"parentUuid":"u1","type":"assistant","uuid":"a1","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}`,
		`{"parentUuid":"a1","type":"user","uuid":"r1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"x"}]}}`,
		`{"parentUuid":"r1","type":"system","subtype":"turn_duration","uuid":"s1"}`,
		`{"parentUuid":"s1","type":"user","uuid":"u2","message":{"role":"user","content":"why it has two pane?"}}`,
		`{"parentUuid":"u2","type":"attachment","uuid":"x1","attachment":{"type":"environment"}}`,
		`{"parentUuid":"x1","type":"assistant","uuid":"a2","message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"Because"},{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"pwd"}}]}}`,
	)
	r := readAll(t, kindClaude, path)
	msgs, rev, gen := r.Since(0, 0)
	equal(t, lines(msgs), []string{"user: look", "tool: Ran ls [done]", "user: why it has two pane?", "assistant: Because", "tool: Ran pwd"})

	img, _ := pngBase64(t, 4, 3)
	appendLines(t, path,
		`{"parentUuid":"s1","type":"system","subtype":"informational","uuid":"s2"}`,
		`{"parentUuid":"s2","type":"user","uuid":"u3","message":{"role":"user","content":[{"type":"text","text":"why it has two panes?"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"`+img+`"}}]}}`,
		`{"parentUuid":"u3","type":"user","isMeta":true,"uuid":"u4","message":{"role":"user","content":[{"type":"text","text":"[Image: source: /tmp/a.png]"}]}}`,
		`{"parentUuid":"u4","type":"assistant","uuid":"a3","message":{"id":"m3","role":"assistant","content":[{"type":"tool_use","id":"t3","name":"Bash","input":{"command":"date"}}]}}`,
	)
	if changed, err := r.Update(); err != nil || !changed {
		t.Fatalf("update: %v %v", changed, err)
	}
	msgs, now, gen2 := r.Since(0, 0)
	equal(t, lines(msgs), []string{"user: look", "tool: Ran ls [done]", "user: why it has two panes?", "tool: Ran date"})
	if gen2 == gen || now <= rev {
		t.Fatalf("gen %d → %d, rev %d → %d", gen, gen2, rev, now)
	}
	if _, got, err := r.Image(2, 0); err != nil || got != "image/png" {
		t.Fatalf("image: %v %v", got, err)
	}
	// A result still finds its call, moved up.
	appendLines(t, path, `{"parentUuid":"a3","type":"user","uuid":"r3","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t3","content":"Tue"}]}}`)
	if _, err := r.Update(); err != nil {
		t.Fatal(err)
	}
	if msgs, _, _ = r.Since(now, 0); len(msgs) != 1 || msgs[0].Index != 3 || msgs[0].Tool.GetOutput() != "Tue" {
		t.Fatalf("result: %v", lines(msgs))
	}
}

// Reading line by line ends at the same chat as reading at once.
func TestClaudeRewindIncremental(t *testing.T) {
	for _, name := range []string{"claude-rewind.jsonl", "claude-rewind-compact.jsonl"} {
		all := fixtureLines(t, name)
		path := writeLines(t, all[0])
		r := readAll(t, kindClaude, path)
		for _, l := range all[1:] {
			appendLines(t, path, l)
			if _, err := r.Update(); err != nil {
				t.Fatal(err)
			}
		}
		msgs, _, _ := r.Since(0, 0)
		equal(t, lines(msgs), chatOf(t, all))
	}
}

// Compactions drop nothing, whichever messages they kept; the messages
// after them follow the summary, not what came before.
func TestClaudeCompactionKeepsHistory(t *testing.T) {
	all := fixtureLines(t, "claude-rewind.jsonl")
	// "Summarize from here" at five, "Summarize up to here" at eight.
	equal(t, chatOf(t, through(t, all, "ok nine")), []string{
		"user: say ok one", "assistant: ok one",
		"user: say ok four", "assistant: ok four",
		"user: say ok five", "assistant: ok five",
		"user: say ok six", "assistant: ok six",
		"system: Conversation compacted",
		"user: say ok seven", "assistant: ok seven",
		"user: say ok eight", "assistant: ok eight",
		"system: Conversation compacted",
		"user: say ok nine", "assistant: ok nine",
	})
	// /compact, which kept the last reply.
	all = fixtureLines(t, "claude-rewind-compact.jsonl")
	equal(t, chatOf(t, through(t, all, "ok a4")), []string{
		"user: say ok a1", "assistant: ok a1",
		"user: say ok a2", "assistant: ok a2",
		"user: say ok a3", "assistant: ok a3",
		"system: Conversation compacted",
		"command: /compact = Compacted (ctrl+o to see full summary)",
		"user: say ok a4", "assistant: ok a4",
	})
}

// /rewind after a compaction: to a message it kept (the summary stays), and
// to one before it (the compaction goes too).
func TestClaudeRewindAfterCompaction(t *testing.T) {
	all := fixtureLines(t, "claude-rewind.jsonl")
	got := chatOf(t, through(t, all, "ok ten"))
	equal(t, got[8:], []string{
		"system: Conversation compacted",
		"user: say ok seven", "assistant: ok seven",
		"system: Conversation compacted",
		"user: say ok eight", "assistant: ok eight",
		"user: say ok ten", "assistant: ok ten",
	})
	equal(t, chatOf(t, fixtureLines(t, "claude-rewind-compact.jsonl")), []string{
		"user: say ok a1", "assistant: ok a1",
		"user: say ok a5", "assistant: ok a5",
	})
}

// Parallel tool calls, their results and hook records branch the tree
// without abandoning anything.
func TestClaudeParallelTools(t *testing.T) {
	equal(t, chatOf(t, []string{
		`{"parentUuid":null,"type":"user","uuid":"u1","message":{"role":"user","content":"look"}}`,
		`{"parentUuid":"u1","type":"assistant","uuid":"a1","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"ls"}}]}}`,
		`{"parentUuid":"a1","type":"assistant","uuid":"a2","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t2","name":"Bash","input":{"command":"pwd"}}]}}`,
		`{"parentUuid":"a2","type":"attachment","uuid":"h2","attachment":{"type":"hook_success"}}`,
		`{"parentUuid":"a2","type":"user","uuid":"r2","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t2","content":"/x"}]}}`,
		`{"parentUuid":"a1","type":"user","uuid":"r1","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"x"}]}}`,
		`{"parentUuid":"r1","type":"attachment","uuid":"h1","attachment":{"type":"hook_success"}}`,
		`{"parentUuid":"h1","type":"user","uuid":"u2","message":{"role":"user","content":"[Request interrupted by user]"}}`,
		`{"parentUuid":"u2","type":"user","uuid":"u3","message":{"role":"user","content":"go on"}}`,
	}), []string{
		"user: look", "tool: Ran ls [done]", "tool: Ran pwd [done]",
		"user: [Request interrupted by user]", "user: go on",
	})
}

func appendLines(t *testing.T, path string, ls ...string) {
	t.Helper()
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(strings.Join(ls, "\n") + "\n"); err != nil {
		t.Fatal(err)
	}
}

// A watch gets the chat again, with replace, when a message was taken back,
// also when another watch of the transcript read the change first.
func TestWatchTakenBack(t *testing.T) {
	path := writeLines(t,
		`{"parentUuid":null,"type":"user","uuid":"u1","message":{"role":"user","content":"one"}}`,
		`{"parentUuid":"u1","type":"user","uuid":"u2","message":{"role":"user","content":"taken back"}}`,
	)
	s := New(oneAgent{&avenv1.Agent{Id: "a", Kind: kindClaude, TranscriptPath: path}}, nil, events.New(), Options{Poll: 5 * time.Millisecond})
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	frames := make(chan *avenv1.AgentChat, 16)
	go func() {
		_ = s.Watch(ctx, "a", 0, func(c *avenv1.AgentChat) error { frames <- c; return nil })
	}()
	next := func() *avenv1.AgentChat {
		select {
		case c := <-frames:
			return c
		case <-ctx.Done():
			t.Fatal("no frame")
			return nil
		}
	}
	first := next()
	equal(t, lines(first.Messages), []string{"user: one", "user: taken back"})
	appendLines(t, path, `{"parentUuid":"u1","type":"user","uuid":"u3","message":{"role":"user","content":"two"}}`)
	if _, err := s.Read(ctx, "a", 9, 0); err != nil { // reads the change on the shared reader
		t.Fatal(err)
	}
	c := next()
	if !c.Replace || c.Total != 2 {
		t.Fatalf("replace %v, total %d", c.Replace, c.Total)
	}
	equal(t, lines(c.Messages), []string{"user: one", "user: two"})
}

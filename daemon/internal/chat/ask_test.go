package chat

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

func q(header, question string, multi bool, opts ...string) askQuestion {
	out := askQuestion{header: header, question: question, multi: multi}
	for i := 0; i < len(opts); i += 2 {
		out.options = append(out.options, askOption{label: opts[i], description: opts[i+1]})
	}
	return out
}

// The calls behind the screens in testdata/ask, recorded from Claude Code
// 2.1.358 at 120x40 (46x40 where the name says so).
var askCalls = map[string][]askQuestion{
	"three": {
		q("Word", "Board cards today have 'Mark done' and 'Delete…'. Which word for the new 'not needed' action?", false,
			"Dismiss (Recommended)", "Reads as a decision", "Not needed", "", "Skip", ""),
		q("Agent", "Which agents should hear about it?", true, "The one that filed it", "", "The coordinator", ""),
		q("Placement", "Where should the action sit on the card?", false, "Card menu + swipe/hover (Recommended)", "In the … menu", "Card menu only", "One place"),
	},
	"two": {
		q("Checks", "Which checks should block the merge?", true, "Unit tests", "", "Typecheck", ""),
		q("Layout", "Which layout?", false, "List", "", "Grid", ""),
	},
	"one": {
		q("Database", "Which **database** should `cache.go` use? It has to hold about 40k rows per worktree and survive a daemon restart.", false,
			"SQLite (Recommended)", "Already in the daemon.", "BoltDB", "One more dependency."),
	},
	"one-multi": {q("Machines", "Which machines?", true, "linux-1", "ARM", "mac-1", "M2")},
	"four": {
		q("Destination", "Where to?", true, "A", "a", "B", "b"), q("Permissions", "Which mode?", false, "Ask", "x", "Auto", "y"),
		q("Environment", "Which env?", false, "Dev", "x", "Prod", "y"), q("Retention", "How long?", false, "7 days", "x", "30 days", "y"),
	},
}

func askFile(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "ask", name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// show writes a parsed page in one line: "index [answered] options | next".
func showAsk(p *askScreen) string {
	if p == nil {
		return "none"
	}
	var b strings.Builder
	b.WriteString(string(rune('0' + p.question.Index)))
	b.WriteString(" ")
	for _, it := range p.question.Items {
		if it.Answered {
			b.WriteString("✔")
		} else {
			b.WriteString("-")
		}
		if it.Answer != "" {
			b.WriteString("(" + it.Answer + ")")
		}
	}
	for _, o := range p.options {
		b.WriteString(" / " + o.Label)
		if o.FreeText {
			b.WriteString("<free>")
		}
		if o.Checked {
			b.WriteString("*")
		}
		b.WriteString("=" + keyNames.Replace(string(o.Keys)))
	}
	if p.question.NextLabel != "" {
		b.WriteString(" | " + p.question.NextLabel + "=" + keyNames.Replace(string(p.question.NextKeys)))
	}
	if p.typing {
		b.WriteString(" typing")
	}
	return b.String()
}

var keyNames = strings.NewReplacer("\x1b[A", "↑", "\x1b[B", "↓", "\r", "⏎", " ", "␣")

func TestParseAskScreens(t *testing.T) {
	const card = "Card menu + swipe/hover (Recommended)"
	for _, c := range []struct{ screen, call, want string }{
		{"three-1", "three", "0 --- / Dismiss (Recommended)=1 / Not needed=2 / Skip=3 / <free>=4"},
		{"three-1-again", "three", "0 ✔✔- / Dismiss (Recommended)*=1 / Not needed=2 / Skip=3 / <free>=4"},
		{"three-2-checked", "three", "1 ✔✔- / The one that filed it*=1 / The coordinator=2 / <free>=↓↓ | Next=↓↓↓⏎"},
		// The bug: the options of question 3 under the words of question 1.
		{"three-3", "three", "2 ✔✔- / " + card + "=1 / Card menu only=2 / <free>=3"},
		{"three-3-typed", "three", "2 ✔✔- / " + card + "=↑↑⏎ / Card menu only=↑⏎ / in the footer<free>=↑↓ typing"},
		{"three-3-again", "three", "2 ✔✔✔ / " + card + "=1 / Card menu only=2 / in the footer<free>*=3"},
		{"three-review", "three", "3 ✔(Dismiss (Recommended))✔(The one that filed it)✔(in the footer) / Submit answers=1 / Cancel=2"},
		{"three-review-note", "three", "3 ✔(Dismiss (Recommended))✔(The one that filed it)✔(" + card + " Note: in the footer) / Submit answers=1 / Cancel=2"},
		{"two-1", "two", "0 -- / Unit tests=1 / Typecheck=2 / <free>=↓↓ | Next=↓↓↓⏎"},
		{"two-1-typed", "two", "0 ✔- / Unit tests=↑↑␣ / Typecheck*=↑␣ / lint<free>*=↑↓ | Next=↓⏎ typing"},
		{"two-1-next", "two", "0 ✔- / Unit tests=1 / Typecheck*=2 / lint<free>*=↑ | Next=⏎"},
		{"two-2-46cols", "two", "1 ✔- / List=1 / Grid=2 / <free>=3"},
		{"two-review-unanswered", "two", "2 ✔(Typecheck, lint)- / Submit answers=1 / Cancel=2"},
		{"one", "one", "0 - / SQLite (Recommended)=1 / BoltDB=2 / <free>=3"},
		{"one-typed", "one", "0 - / SQLite (Recommended)=↑↑⏎ / BoltDB=↑⏎ / x<free>=↑↓ typing"},
		{"one-46cols", "one", "0 - / SQLite (Recommended)=↑↑⏎ / BoltDB=↑⏎ / <free>=↑↓"},
		{"one-multi", "one-multi", "0 - / linux-1=1 / mac-1=2 / <free>=↓↓ | Submit=↓↓↓⏎"},
		{"four-1-46cols", "four", "0 ✔--- / A=↑↑␣ / B=↑␣ / 3 morez<free>*=↑↓ | Next=↓⏎ typing"},
	} {
		if got := showAsk(parseAsk(askFile(t, c.screen), askCalls[c.call])); got != c.want {
			t.Errorf("%s:\n got %s\nwant %s", c.screen, got, c.want)
		}
	}
}

func TestParseAskOtherScreens(t *testing.T) {
	// Tabs with boxes before the words (not recorded: the layout older
	// versions are said to have).
	boxes := "← ☒ Word  ☐ Agent  ☐ Placement  ✔ Submit →\n\nWhere should the action sit on the card?\n\n" +
		"  ❯ 1. Card menu + swipe/hover\n       (Recommended)\n    2. Card menu only\n    3. Type something.\n"
	if got := showAsk(parseAsk(boxes, askCalls["three"])); !strings.HasPrefix(got, "2 ✔-- / Card menu + swipe/hover (Recommended)=1") {
		t.Errorf("boxes: %s", got)
	}
	for name, text := range map[string]string{
		"a permission prompt": "Do you want to proceed?\n  ❯ 1. Yes\n    2. No\n",
		"another call":        askFile(t, "two-1"),
		"no screen":           "",
	} {
		if p := parseAsk(text, askCalls["three"]); p != nil {
			t.Errorf("%s: %s", name, showAsk(p))
		}
	}
}

// askTerms is a terminal showing a screen, and what was typed there.
type askTerms struct {
	Terminals
	text    string
	at      time.Time
	draft   bool
	cleared int
}

func (f *askTerms) Screen(string, int) (sessions.Screen, error) {
	return sessions.Screen{Text: f.text}, nil
}
func (f *askTerms) UserInput(string) (time.Time, bool, error) { return f.at, f.draft, nil }
func (f *askTerms) ClearDraft(string)                         { f.draft = false; f.cleared++ }

// The state follows the terminal from question to question, and a digit
// that picked a choice is not unsent text, during the prompt or after it.
func TestStateFollowsTheQuestion(t *testing.T) {
	path := filepath.Join(t.TempDir(), "s.jsonl")
	call := `{"type":"assistant","uuid":"u1","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"toolu_1","name":"AskUserQuestion","input":{"questions":[` +
		`{"header":"Checks","multiSelect":true,"question":"Which checks should block the merge?","options":[{"label":"Unit tests","description":"Fast."},{"label":"Typecheck"}]},` +
		`{"header":"Layout","multiSelect":false,"question":"Which layout?","options":[{"label":"List","description":"Rows"},{"label":"Grid"}]}]}}]}}` + "\n"
	if err := os.WriteFile(path, []byte(call), 0o600); err != nil {
		t.Fatal(err)
	}
	r := NewReader(kindClaude, path)
	if _, err := r.Update(); err != nil {
		t.Fatal(err)
	}
	terms := &askTerms{text: askFile(t, "two-1")}
	s := New(nil, terms, nil, Options{ScreenEvery: time.Hour})
	a := &avenv1.Agent{Id: "a", Kind: kindClaude, SessionId: "s", Status: avenv1.AgentStatus_AGENT_STATUS_WORKING}
	w := &watch{s: s, a: a, r: r, path: path}
	w.stateNow(context.Background())
	a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "Which checks should block the merge?"
	st := w.stateNow(context.Background())
	if st.GetQuestion().GetId() != "toolu_1" || st.GetQuestion().GetIndex() != 0 || st.Options[0].Description != "Fast." {
		t.Fatalf("question 1: %v %v", st.GetQuestion(), st.Options)
	}
	// A key moved it on: the screen is read again at once.
	terms.text, terms.at, terms.draft = askFile(t, "two-2-46cols"), time.Now().Add(-time.Second), true
	st = w.stateNow(context.Background())
	if st.GetQuestion().GetIndex() != 1 || st.Options[0].Label != "List" || st.Draft {
		t.Fatalf("question 2: %v %v draft %v", st.GetQuestion(), st.Options, st.Draft)
	}
	terms.text, terms.at = askFile(t, "two-1-typed"), terms.at.Add(time.Millisecond)
	if st = w.stateNow(context.Background()); !st.Draft {
		t.Fatal("words waiting in the free-text choice are not reported")
	}
	a.Status = avenv1.AgentStatus_AGENT_STATUS_WORKING
	if st = w.stateNow(context.Background()); st.Draft || terms.cleared != 1 || st.Question != nil || st.Options != nil {
		t.Fatalf("after the prompt: draft %v, cleared %d", st.Draft, terms.cleared)
	}
	// Text that waited before the prompt still waits after it.
	terms.draft, terms.at = true, time.Now()
	w.stateNow(context.Background())
	a.Status = avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
	w.stateNow(context.Background())
	a.Status = avenv1.AgentStatus_AGENT_STATUS_WORKING
	if st = w.stateNow(context.Background()); !st.Draft {
		t.Fatal("the draft from before the prompt is gone")
	}
}

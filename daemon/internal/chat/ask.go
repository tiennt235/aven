package chat

import (
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// askQuestion is one question of an AskUserQuestion call, as the agent
// wrote it.
type askQuestion struct {
	header, question string
	multi            bool
	options          []askOption
}

type askOption struct{ label, description string }

// askQuestions reads an AskUserQuestion call's input.
func askQuestions(in map[string]any) []askQuestion {
	list, _ := in["questions"].([]any)
	var out []askQuestion
	for _, e := range list {
		m, ok := e.(map[string]any)
		if !ok {
			continue
		}
		q := askQuestion{header: str(m, "header"), question: strings.TrimSpace(str(m, "question"))}
		q.multi, _ = m["multiSelect"].(bool)
		opts, _ := m["options"].([]any)
		for _, o := range opts {
			if om, ok := o.(map[string]any); ok {
				q.options = append(q.options, askOption{label: str(om, "label"), description: str(om, "description")})
			}
		}
		out = append(out, q)
	}
	return out
}

// askScreen is what the terminal shows of the call: the question it is on
// and its choices. The words come from the call (the screen wraps and cuts
// them), the place, the marks and the cursor from the screen.
type askScreen struct {
	question *avenv1.ChatQuestion
	options  []*avenv1.ChatOption
	// typing: the cursor is in the free-text choice, which holds words.
	typing bool
}

var (
	// An option's row: the cursor, its number, a checkbox when the question
	// takes several, the label, a mark when it was picked before.
	askRowRE = regexp.MustCompile(`^(\s*(?:[❯>]\s*)?)(\d)\.\s+(?:\[(.)\]\s*)?(.*?)(\s+[✔✓])?\s*$`)
	// The row under a multi-select's options.
	askNextRE = regexp.MustCompile(`^\s*([❯>]?)\s*(Next|Submit)\s*$`)
	// The free-text row while it holds no words.
	askFreeRE = regexp.MustCompile(`(?i)^(type something( else)?|something else)\.?$`)
)

const askMarks = "☐☒☑✔✓←→"

// parseAsk finds the page of the call qs that is on the screen: under the
// line of tabs ("Ask  Word ✔   Agent   Submit"; "Ask · Word" for one
// question), the question, then its options. nil when the screen does not
// show one of them.
func parseAsk(text string, qs []askQuestion) *askScreen {
	if len(qs) == 0 {
		return nil
	}
	lines := strings.Split(text, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		answered, used := askTabs(lines[i:], qs)
		if used == 0 {
			continue
		}
		return askPage(lines[i+used:], qs, answered)
	}
	return nil
}

// askTabs reads the tabs at the top of lines, wrapped over a few of them in
// a narrow terminal: which questions are answered, and the lines used (0:
// not the tabs).
func askTabs(lines []string, qs []askQuestion) (answered []bool, used int) {
	first := strings.TrimSpace(lines[0])
	if !strings.HasPrefix(first, "Ask") && !strings.ContainsAny(firstRune(first), askMarks) {
		return nil, 0
	}
	all := ""
	for n := 1; n <= 4 && n <= len(lines); n++ {
		if strings.TrimSpace(lines[n-1]) == "" {
			return nil, 0
		}
		all += " " + squash(lines[n-1])
		if a, ok := readTabs(squash(all), qs); ok {
			return a, n
		}
	}
	return nil, 0
}

func readTabs(s string, qs []askQuestion) ([]bool, bool) {
	s = strings.TrimPrefix(s, "Ask")
	answered := make([]bool, len(qs))
	marked := func(t string) bool { return strings.ContainsAny(t, "✔✓☒☑") }
	for i, q := range qs {
		at := strings.Index(s, squash(q.header))
		if q.header == "" || at < 0 {
			return nil, false
		}
		// Between two tabs: the end mark of the one before ("Word ✔") or
		// the box of this one ("☒ Word").
		switch gap := s[:at]; {
		case strings.Trim(gap, askMarks+"·") != "":
			return nil, false
		case strings.ContainsAny(gap, "☒☑"):
			answered[i] = true
		case i > 0 && marked(gap):
			answered[i-1] = true
		}
		s = s[at+len(squash(q.header)):]
	}
	if len(qs) == 1 {
		return answered, strings.Trim(strings.TrimSuffix(s, "Submit"), askMarks) == ""
	}
	at := strings.Index(s, "Submit")
	if at < 0 || strings.Trim(s[:at], askMarks) != "" {
		return nil, false
	}
	// "☐ Placement  ✔ Submit": there the mark is Submit's own.
	answered[len(qs)-1] = answered[len(qs)-1] || (marked(s[:at]) && !strings.ContainsAny(s, "→"))
	return answered, true
}

type askRow struct {
	label      string
	on, cursor bool
}

// askPage reads the page under the tabs.
func askPage(lines []string, qs []askQuestion, answered []bool) *askScreen {
	first, rows, next, nextLabel := askRows(lines)
	if len(rows) == 0 {
		return nil
	}
	head := lines[:first]
	idx := askIndex(head, rows, qs)
	if idx < 0 {
		return nil
	}
	cur := -1
	for i, r := range rows {
		if r.cursor {
			cur = i
		}
	}
	if next == 2 {
		cur = len(rows)
	}
	out := &askScreen{question: &avenv1.ChatQuestion{Index: uint32(idx)}}
	for i, q := range qs {
		out.question.Items = append(out.question.Items, &avenv1.ChatQuestionItem{Header: q.header, Question: q.question, Answered: answered[i]})
	}
	if idx == len(qs) {
		askAnswers(head, out.question.Items)
		for i, r := range rows {
			out.options = append(out.options, &avenv1.ChatOption{Number: uint32(i + 1), Label: r.label, Keys: []byte(strconv.Itoa(i + 1))})
		}
		return out
	}
	q := qs[idx]
	out.question.MultiSelect = q.multi
	free := len(q.options)
	typingAt := cur == free && free < len(rows)
	for i, r := range rows {
		o := &avenv1.ChatOption{Number: uint32(i + 1), Label: r.label, Checked: r.on, Keys: []byte(strconv.Itoa(i + 1))}
		switch {
		case i < free:
			o.Label, o.Description = q.options[i].label, q.options[i].description
			// With the cursor in the free-text row a digit is a letter of it.
			if typingAt {
				pick := "\r"
				if q.multi {
					pick = " "
				}
				o.Keys = []byte(arrows(cur, i) + pick)
			}
		case i == free:
			o.FreeText = true
			if askFreeRE.MatchString(r.label) {
				o.Label = ""
			}
			switch {
			case typingAt:
				o.Keys = []byte("\x1b[A\x1b[B") // there already: up and back
				out.typing = o.Label != ""
			case q.multi && cur >= 0:
				// Its digit only checks it; the words need the cursor.
				o.Keys = []byte(arrows(cur, i))
			}
		}
		out.options = append(out.options, o)
	}
	if q.multi && next > 0 && cur >= 0 {
		out.question.NextLabel = nextLabel
		out.question.NextKeys = []byte(arrows(cur, len(rows)) + "\r")
	}
	return out
}

// askRows finds the options: the first one's line, the rows, and the
// Next/Submit row under them (0 none, 1 there, 2 with the cursor).
func askRows(lines []string) (first int, rows []askRow, next int, nextLabel string) {
	col := 0
	for i, l := range lines {
		if len(rows) > 0 {
			if m := askNextRE.FindStringSubmatch(l); m != nil {
				next, nextLabel = 1, m[2]
				if m[1] != "" {
					next = 2
				}
				return first, rows, next, nextLabel
			}
		}
		m := askRowRE.FindStringSubmatch(l)
		if m == nil {
			continue
		}
		// Options stand at column 4, the question's own lists left of it and
		// a list in a description right of it.
		at := len([]rune(m[1]))
		if n, _ := strconv.Atoi(m[2]); n != len(rows)+1 || at < 3 || (len(rows) > 0 && at != col) {
			continue
		}
		if len(rows) == 0 {
			first, col = i, at
		}
		rows = append(rows, askRow{
			label: m[4], on: m[5] != "" || strings.TrimSpace(m[3]) != "", cursor: strings.TrimSpace(m[1]) != "",
		})
	}
	return first, rows, 0, ""
}

// askIndex is the question over the options: by its words, else by its
// options' labels; len(qs) for the review page, -1 for none.
func askIndex(head []string, rows []askRow, qs []askQuestion) int {
	on := squash(strings.Join(head, ""))
	for i, q := range qs {
		if on == squash(q.question) && fitsRows(rows, q) {
			return i
		}
	}
	if len(rows) == 2 && rows[0].label == "Submit answers" {
		return len(qs)
	}
	for i, q := range qs {
		if fitsRows(rows, q) {
			return i
		}
	}
	return -1
}

// fitsRows: the rows are q's options; a wrapped or cut label starts one.
func fitsRows(rows []askRow, q askQuestion) bool {
	if len(q.options) == 0 || len(rows) < len(q.options) {
		return false
	}
	for i, o := range q.options {
		if l := squash(strings.TrimSuffix(rows[i].label, "…")); l == "" || !strings.HasPrefix(squash(o.label), l) {
			return false
		}
	}
	return true
}

// askAnswers reads the review page ("Word:   Dismiss", a long answer and
// "Note: …" on the lines under it) into the items.
func askAnswers(head []string, items []*avenv1.ChatQuestionItem) {
	at := -1
	for _, l := range head {
		t := strings.TrimSpace(l)
		if at+1 < len(items) {
			if rest, ok := strings.CutPrefix(t, items[at+1].Header+":"); ok {
				at++
				items[at].Answer = strings.TrimSpace(rest)
				continue
			}
		}
		if at >= 0 && t != "" {
			items[at].Answer = strings.TrimSpace(items[at].Answer + " " + t)
		}
	}
	for _, it := range items {
		if !it.Answered {
			it.Answer = "" // "Not answered"
		}
	}
}

// arrows moves the cursor from row a to row b.
func arrows(a, b int) string {
	if b < a {
		return strings.Repeat("\x1b[A", a-b)
	}
	return strings.Repeat("\x1b[B", b-a)
}

// squash drops all space and the bar beside a question, so wrapped text
// compares equal to the agent's.
func squash(s string) string {
	return strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || r == '│' {
			return -1
		}
		return r
	}, s)
}

func firstRune(s string) string {
	for _, r := range s {
		return string(r)
	}
	return ""
}

// prompt fills st with the prompt on the agent's screen while it needs
// input: its choices, the question it is on, and whether words wait there.
func (w *watch) prompt(st *avenv1.AgentChatState, live bool) {
	a := w.a
	if a.GetStatus() != avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT || !live || w.s.terms == nil {
		// Picking a choice types a digit with no Enter after it. The input
		// line was empty before the prompt: it is again.
		if w.inPrompt && w.cleanInput && st.Draft {
			w.s.terms.ClearDraft(a.GetSessionId())
			st.Draft = false
		}
		w.inPrompt, w.wasClean = false, !st.Draft
		w.options, w.question, w.typing, w.optionsFor = nil, nil, false, ""
		return
	}
	key, _, err := w.s.terms.UserInput(a.GetSessionId())
	// The prompt may draw after the hook: read the screen again for a
	// while, not on every tick (a render costs up to ~50ms), and at once
	// after a key, which may have moved it to another question.
	pressed := err == nil && !key.Equal(w.screenKey) && time.Since(key) >= keySettle
	if a.GetStatusDetail() != w.optionsFor || pressed || time.Since(w.screenAt) >= w.s.opts.ScreenEvery {
		w.screenAt, w.optionsFor = time.Now(), a.GetStatusDetail()
		if time.Since(key) >= keySettle {
			w.screenKey = key
		}
		w.options, w.question, w.typing = nil, nil, false
		if sc, err := w.s.terms.Screen(a.GetSessionId(), 0); err == nil {
			w.readPrompt(sc.Text)
		}
	}
	st.Options, st.Question = w.options, w.question
	if len(w.options) > 0 {
		if !w.inPrompt {
			w.inPrompt, w.cleanInput = true, w.wasClean
		}
		if w.question != nil {
			st.Draft = w.typing
		}
	}
}

// keySettle is how long the CLI gets to draw after a key.
const keySettle = 100 * time.Millisecond

func (w *watch) readPrompt(text string) {
	if w.r != nil {
		if id, qs := w.r.Asking(); id != "" {
			if p := parseAsk(text, qs); p != nil {
				p.question.Id = id
				w.options, w.question, w.typing = p.options, p.question, p.typing
				return
			}
		}
	}
	for _, o := range ParseOptions(lastLines(text, 15)) {
		w.options = append(w.options, &avenv1.ChatOption{Number: uint32(o.Num), Label: o.Label, Keys: o.Keys})
	}
}

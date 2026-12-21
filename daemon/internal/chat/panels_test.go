package chat

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func screenFile(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("testdata", "panels", name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// The panel region of screens recorded on Claude Code 2.1.353 at 120x40
// and 100x30: from the tab header down to the key hints (left out), the
// common indent and scroll marks removed; a panel taller than the
// terminal is found without its hints and says so.
func TestFindPanel(t *testing.T) {
	cases := []struct {
		file        string
		first, last string // first and last lines of the text
		hint, more  bool
		has, hasNot string
	}{
		{"usage-120x40", "Settings  Status   Config   Usage   Stats", "Total duration (API):   1s", false, true, "████████████████████   ┃                           40% used", "esc to close"},
		{"usage-100x30", "Settings  Status   Config   Usage   Stats", "Subagents               % of usage", false, true, "█┃██▌", "↓"},
		{"usage-120x40-pgdn1", "Settings  Status   Config   Usage   Stats", "ago)", true, false, "Usage by model:", "to switch"},
		{"status-120x40", "Settings  Status   Config   Usage   Stats", "Auto mode server:  Enabled", true, false, "Version:           2.1.353", "esc to close"},
		{"status-100x30", "Settings  Status   Config   Usage   Stats", "Auto mode server:  Enabled", true, false, "Email:             user@example.com", "MCP server needs"},
		{"stats-120x40", "Settings  Status   Config   Usage   Stats", "Your input and output are ~1249x the tokens in A Christmas Carol", true, false, "Less ░ ▒ ▓ █ More", "navigate"},
		{"stats-100x30", "Settings  Status   Config   Usage   Stats", "Your input and output are ~557x the tokens in Brave New World", false, false, "Favorite model: Opus 5.5", ""},
		{"help-120x40", "Help  General   Commands   Custom commands", "For more help: https://code.claude.com/docs/en/overview", true, false, "! for shell mode        esc twice to clear input", "Claude Code v"},
		{"help-100x30", "Help  General   Commands   Custom commands", "For more help: https://code.claude.com/docs/en/overview", true, false, "from your terminal.", "Opus 5.5 with"},
		{"cost-120x40", "Settings  Status   Config   Usage   Stats", "impeccable-finish-reviewer      1%", false, true, "Estimated cost:         $0.0000", ""},
		{"cost-100x30", "Settings  Status   Config   Usage   Stats", "68%  Start fresh when you switch tasks · run /clear", false, true, "claude-opus-5-5:        2 input", ""},
		{"model-120x40", "Settings  Status   Config   Usage   Stats", "Switch models when a message is flagged  Not asked yet ›", true, false, "❯ Model", ""},
		{"config-120x40", "Settings  Status   Config   Usage   Stats", "↓ 21 more", true, false, "Auto-scroll", ""},
		{"typed-into-panel-120x40", "Model:             opus (claude-opus-5-5)", "Auto mode server:  Enabled", true, false, "", ""},
	}
	for _, c := range cases {
		t.Run(c.file, func(t *testing.T) {
			p, ok := findPanel(screenFile(t, c.file))
			if !ok {
				t.Fatal("no panel found")
			}
			text := panelText(p.body)
			lines := strings.Split(text, "\n")
			if lines[0] != c.first || !strings.HasPrefix(strings.TrimSpace(lines[len(lines)-1]), c.last) {
				t.Errorf("text runs %q … %q, want %q … %q\n%s", lines[0], lines[len(lines)-1], c.first, c.last, text)
			}
			if p.hint != c.hint || p.more != c.more {
				t.Errorf("hint %v more %v, want %v %v", p.hint, p.more, c.hint, c.more)
			}
			if c.has != "" && !strings.Contains(text, c.has) {
				t.Errorf("text lacks %q:\n%s", c.has, text)
			}
			if c.hasNot != "" && strings.Contains(text, c.hasNot) {
				t.Errorf("text holds %q:\n%s", c.hasNot, text)
			}
			if strings.ContainsAny(text, "▔") {
				t.Errorf("text holds the rule:\n%s", text)
			}
		})
	}
}

// The idle prompt, the trust menu and a permission prompt are not panels:
// the chat answers those, and must not press Esc on them.
func TestFindPanelNotPanels(t *testing.T) {
	for _, f := range []string{"idle-120x40", "trust-120x40", "permission-120x40"} {
		if _, ok := findPanel(screenFile(t, f)); ok {
			t.Errorf("%s: found a panel", f)
		}
	}
	// A panel that closed leaves the prompt below its old place.
	closed := screenFile(t, "status-120x40") + "\n" + screenFile(t, "idle-120x40")
	if panelOpen(closed) {
		t.Error("a prompt under an old panel is not an open panel")
	}
}

// A panel taller than the terminal is read in pages (Page Down): the tab
// header is kept once, lines two pages share are kept once even when a
// figure ticked between reads, and the end (from the page with the
// hints) follows.
func TestMergePages(t *testing.T) {
	read := func(f string) panelScreen {
		p, ok := findPanel(screenFile(t, f))
		if !ok {
			t.Fatalf("%s: no panel", f)
		}
		return p
	}
	first := read("usage-100x30")
	acc := first.body
	for _, f := range []string{"usage-100x30-pgdn1", "usage-100x30-pgdn2", "usage-100x30-pgdn3"} {
		acc = mergePage(acc, first.body, read(f).body)
	}
	text := panelText(acc)
	for _, want := range []string{"Current session", "68%  Start fresh", "Skills                  % of usage", "Estimated cost:", "last activity 3m 0s ago)"} {
		if n := strings.Count(text, want); n != 1 {
			t.Errorf("%q shows %d times, want once:\n%s", want, n, text)
		}
	}
	if strings.Count(text, "Settings  Status") != 1 {
		t.Errorf("the tab header repeats:\n%s", text)
	}
	if !strings.HasSuffix(text, "last activity 3m 0s ago)") {
		t.Errorf("text does not end with the panel's end:\n%s", text)
	}
	if strings.Contains(text, "esc to close") || strings.Contains(text, "↑") || strings.Contains(text, "↓") {
		t.Errorf("hints or scroll marks kept:\n%s", text)
	}
}

// At 120x40 one Page Down reaches the end of /usage.
func TestMergePages120(t *testing.T) {
	a, _ := findPanel(screenFile(t, "usage-120x40"))
	b, _ := findPanel(screenFile(t, "usage-120x40-pgdn1"))
	text := panelText(mergePage(a.body, a.body, b.body))
	for _, want := range []string{"Current session", "MCP servers", "Total duration (API):", "Usage by model:"} {
		if n := strings.Count(text, want); n != 1 {
			t.Errorf("%q shows %d times, want once:\n%s", want, n, text)
		}
	}
}

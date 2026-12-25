package vtscreen

import (
	"fmt"
	"os"
	"strings"
	"testing"
)

// Fixtures are written the way the programs draw: the same sequences in
// the same order, shortened.

// claudeLike draws like Claude Code on the main screen: a colored logo box
// in box-drawing characters, an input box, then a redraw of the input box
// (cursor up, erase line) as the user types and a spinner line updates.
const claudeLike = "\x1b[?25l\x1b[?2004h" +
	"\x1b[38;2;215;119;87m╭─────────────────────────────╮\x1b[39m\r\n" +
	"\x1b[38;2;215;119;87m│\x1b[39m \x1b[38;2;215;119;87m✻\x1b[39m Welcome to \x1b[1mClaude Code\x1b[22m! \x1b[38;2;215;119;87m│\x1b[39m\r\n" +
	"\x1b[38;2;215;119;87m╰─────────────────────────────╯\x1b[39m\r\n" +
	"\r\n" +
	"\x1b[2m╭──────────────────╮\x1b[22m\r\n" +
	"\x1b[2m│\x1b[22m > \x1b[7m \x1b[27m              \x1b[2m│\x1b[22m\r\n" +
	"\x1b[2m╰──────────────────╯\x1b[22m\r\n" +
	"  ? for shortcuts" +
	// Redraw: back to the top of the input box, clear each line, draw again.
	"\r\x1b[3A\x1b[2K\x1b[2m╭──────────────────╮\x1b[22m\r\n" +
	"\x1b[2K\x1b[2m│\x1b[22m > fix the bug   \x1b[2m│\x1b[22m\r\n" +
	"\x1b[2K\x1b[2m╰──────────────────╯\x1b[22m\r\n" +
	"\x1b[2K  \x1b[38;5;174m✶ Thinking…\x1b[39m" +
	"\r\x1b[2K  \x1b[38;5;174m✻ Thinking…\x1b[39m (esc to interrupt)"

const claudeWant = `╭─────────────────────────────╮
│ ✻ Welcome to Claude Code! │
╰─────────────────────────────╯

╭──────────────────╮
│ > fix the bug   │
╰──────────────────╯
  ✻ Thinking… (esc to interrupt)`

// fullScreenTUI draws like Codex or htop on the alternate screen, placing
// every piece with absolute cursor moves and updating the status row.
var fullScreenTUI = "shell before\r\n$ codex\r\n" +
	"\x1b[?1049h\x1b[?25l\x1b[H\x1b[2J" +
	"\x1b[1;1H\x1b[36m┌ Codex ─────┐\x1b[0m" +
	"\x1b[2;1H\x1b[36m│\x1b[0m model: o4  \x1b[36m│\x1b[0m" +
	"\x1b[3;1H\x1b[36m└────────────┘\x1b[0m" +
	"\x1b[5;3H\x1b[1m▌ Working\x1b[0m" +
	"\x1b[10;1H\x1b[2Kstatus: starting" +
	"\x1b[10;1H\x1b[2Kstatus: ready" +
	"\x1b[5;3H\x1b[K\x1b[1m▌ Done\x1b[0m"

// vimLike opens a file in vim (alternate screen, tildes, a status line),
// then quits back to the shell.
var vimLike = "$ ls\r\na.txt  b.txt\r\n$ vim a.txt\r\n" +
	"\x1b[?1049h\x1b[22;0;0t\x1b[>4;2m\x1b[?1h\x1b=\x1b[H\x1b[2J" +
	"hello world\r\n" + strings.Repeat("\x1b[94m~\x1b[0m\x1b[K\r\n", 8) +
	"\x1b[10;1H\"a.txt\" 1L, 12B\x1b[10;63H1,1\x1b[10;75HAll" +
	"\x1b[1;1H\x1b[?25h"

const vimQuit = "\x1b[10;1H\x1b[K:q\r\x1b[?25l\x1b[?1l\x1b>\x1b[>4;m\x1b[?1049l\x1b[23;0;0t$ "

func TestRenderClaudeLike(t *testing.T) {
	s := Render([]byte(claudeLike), 80, 24, 0, true)
	if s.AltScreen {
		t.Error("main-screen program reported on the alternate screen")
	}
	if s.Text != claudeWant {
		t.Errorf("got\n%s\nwant\n%s", s.Text, claudeWant)
	}
}

func TestRenderFullScreenTUI(t *testing.T) {
	s := Render([]byte(fullScreenTUI), 40, 12, 100, true)
	want := "┌ Codex ─────┐\n│ model: o4  │\n└────────────┘\n\n  ▌ Done\n\n\n\n\nstatus: ready"
	if !s.AltScreen {
		t.Error("not on the alternate screen")
	}
	if s.Text != want {
		t.Errorf("got\n%s\nwant\n%s", s.Text, want)
	}
}

func TestRenderVimLike(t *testing.T) {
	s := Render([]byte(vimLike), 80, 10, 100, true)
	want := "hello world\n" + strings.Repeat("~\n", 8) + `"a.txt" 1L, 12B` + strings.Repeat(" ", 47) + "1,1" + strings.Repeat(" ", 9) + "All"
	if !s.AltScreen || s.Text != want {
		t.Errorf("alt %v, got\n%q\nwant\n%q", s.AltScreen, s.Text, want)
	}
	// After :q the shell's screen is back as it was, with the new prompt.
	s = Render([]byte(vimLike+vimQuit), 80, 10, 100, true)
	want = "$ ls\na.txt  b.txt\n$ vim a.txt\n$"
	if s.AltScreen || s.Text != want {
		t.Errorf("alt %v, got\n%q\nwant\n%q", s.AltScreen, s.Text, want)
	}
}

func TestRenderShellScrollback(t *testing.T) {
	var b strings.Builder
	for i := 1; i <= 100; i++ {
		fmt.Fprintf(&b, "line %d\r\n", i)
	}
	b.WriteString("$ ")
	data := []byte(b.String())

	// 10 rows: lines 92-100 and the prompt on screen.
	lines := func(from, to int) []string {
		var l []string
		for i := from; i <= to; i++ {
			l = append(l, fmt.Sprintf("line %d", i))
		}
		return l
	}
	s := Render(data, 80, 10, 0, true)
	if want := strings.Join(append(lines(92, 100), "$"), "\n"); s.Text != want {
		t.Errorf("screen only: got\n%s\nwant\n%s", s.Text, want)
	}
	s = Render(data, 80, 10, 5, true)
	if want := strings.Join(append(lines(87, 100), "$"), "\n"); s.Text != want {
		t.Errorf("5 lines of scrollback: got\n%s\nwant\n%s", s.Text, want)
	}
	s = Render(data, 80, 10, MaxScrollback+500, true)
	if want := strings.Join(append(lines(1, 100), "$"), "\n"); s.Text != want {
		t.Errorf("all scrollback: got\n%s\nwant\n%s", s.Text, want)
	}
}

func TestRenderStartsMidStream(t *testing.T) {
	for _, tc := range []struct{ name, data, want string }{
		// The buffer was cut inside a CSI: its parameters must not print.
		{"mid-escape", "5;10Hgarbage\x1b[2J\x1b[Hhello\r\nworld", "hello\nworld"},
		// Inside an OSC title: the rest of the payload goes too.
		{"mid-osc", "le of the window\x07\x1b[Hready", "ready"},
		// Inside a UTF-8 character, then a plain line.
		{"mid-utf8", "\x9c\x80 tail of a line\nnext line\r\n$ ", "next line\n$"},
		// No safe place in reach: the bytes are kept as they are.
		{"plain", "just text", "just text"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			s := Render([]byte(tc.data), 40, 5, 10, false)
			if s.Text != tc.want {
				t.Errorf("got %q, want %q", s.Text, tc.want)
			}
		})
	}
}

func TestRenderWideChars(t *testing.T) {
	s := Render([]byte("中文 ok 🎉 end\r\nこんにちは\x1b[1;3H字"), 40, 5, 0, true)
	if want := "中字 ok 🎉 end\nこんにちは"; s.Text != want {
		t.Errorf("got %q, want %q", s.Text, want)
	}
	// A wide character that does not fit in the last column wraps whole.
	s = Render([]byte("abcd中"), 5, 3, 0, true)
	if want := "abcd\n中"; s.Text != want {
		t.Errorf("got %q, want %q", s.Text, want)
	}
}

func TestRenderQueriesDoNotBlock(t *testing.T) {
	// Device attributes and cursor position queries make the emulator
	// answer; the answers must not block the replay.
	data := strings.Repeat("\x1b[c\x1b[6n\x1b]11;?\x07", 100) + "ok"
	if s := Render([]byte(data), 20, 3, 0, true); s.Text != "ok" {
		t.Errorf("got %q", s.Text)
	}
}

func TestRenderEmpty(t *testing.T) {
	if s := Render(nil, 0, 0, 0, true); s.Text != "" || s.AltScreen {
		t.Errorf("got %+v", s)
	}
}

func BenchmarkRender2MiB(b *testing.B) {
	data := []byte(strings.Repeat(claudeLike, (2<<20)/len(claudeLike)))
	b.SetBytes(int64(len(data)))
	for b.Loop() {
		Render(data, 120, 40, 200, true)
	}
}

// testdata/claude-trust.raw is Claude Code's first frame in an untrusted
// folder (120x40), recorded from a PTY. It separates words with cursor
// moves to a column, so stripped bytes run them together.
func TestRenderRecordedClaudeCode(t *testing.T) {
	data, err := os.ReadFile("testdata/claude-trust.raw")
	if err != nil {
		t.Fatal(err)
	}
	s := Render(data, 120, 40, 50, true)
	for _, want := range []string{
		"\n Accessing workspace:\n\n /tmp\n",
		" Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source\n project, or work from your team).",
		"\n ❯ No, exit\n   Yes, I trust this folder\n\n enter to confirm · esc to cancel",
	} {
		if !strings.Contains(s.Text, want) {
			t.Errorf("screen lacks %q:\n%s", want, s.Text)
		}
	}
	if !strings.HasPrefix(s.Text, strings.Repeat("─", 120)+"\n") || !strings.HasSuffix(s.Text, "esc to cancel") || s.AltScreen {
		t.Errorf("screen:\n%s", s.Text)
	}
	// Starting anywhere inside the recording renders the same last lines.
	for cut := 1; cut < len(data)/2; cut += 37 {
		if got := Render(data[cut:], 120, 40, 50, false).Text; !strings.HasSuffix(got, "Yes, I trust this folder\n\n enter to confirm · esc to cancel") {
			t.Fatalf("cut at %d:\n%s", cut, got)
		}
	}
}

// A window title is not on the screen, whatever its bytes: "✳" holds 0x9C,
// which the emulator takes for the end of the title.
func TestRenderTitles(t *testing.T) {
	for name, in := range map[string]string{
		"bell":       "a\x1b]0;✳ Claude Code\x07b",
		"st":         "a\x1b]2;✳ Claude Code\x1b\\b",
		"other osc":  "a\x1b]8;;https://x\x1b\\b\x1b]8;;\x1b\\",
		"cut by esc": "a\x1b]0;✳ x\x1b[1mb",
		"unfinished": "ab\x1b]0;✳ Claude",
	} {
		if got := Render([]byte(in), 40, 5, 0, true).Text; got != "ab" {
			t.Errorf("%s: %q", name, got)
		}
	}
}

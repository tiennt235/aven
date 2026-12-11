package telegram

import (
	"strings"
	"testing"
)

func TestParseOptions(t *testing.T) {
	claude := "Do you want to proceed?\n❯ 1. Yes\n  2. Yes, and don't ask again for this command\n  3. No, and tell Claude what to do differently (esc)\n"
	got := parseOptions(claude)
	if len(got) != 3 || got[0].Label != "Yes" || got[2].Num != 3 {
		t.Fatalf("claude prompt: %v", got)
	}
	for _, text := range []string{
		"Steps:\n1. build\nthen something else", // one option
		"2. two\n3. three\n",                    // not from 1
		"no numbers here\n",
	} {
		if o := parseOptions(text); o != nil {
			t.Errorf("%q: %v", text, o)
		}
	}
	// The last numbered run wins.
	got = parseOptions("1. a\n2. b\nplain\n1. Yes\n2. No\n")
	if len(got) != 2 || got[0].Label != "Yes" {
		t.Fatalf("last run: %v", got)
	}
}

func TestParseCommand(t *testing.T) {
	cases := []struct {
		in, cmd, args string
		ok            bool
	}{
		{"/agents", "agents", "", true},
		{"/read@devbox_bot auth 10", "read", "auth 10", true},
		{"/read@other_bot auth", "", "", false},
		{"/START ABC", "start", "ABC", true},
		{"hello", "", "", false},
	}
	for _, c := range cases {
		cmd, args, ok := parseCommand(c.in, "devbox_bot")
		if cmd != c.cmd || args != c.args || ok != c.ok {
			t.Errorf("%q: %q %q %v", c.in, cmd, args, ok)
		}
	}
}

func TestScrub(t *testing.T) {
	in := `password=hunter2 "api_key": "abc" ghp_abcdefghijklmnopqrstuvwxyz0123 Bearer abcdefghij https://x/y?sig=secret&a=1 123456789:` + `AAHtestTOKENtestTOKENtestTOKEN12345`
	out := scrub(in)
	for _, leak := range []string{"hunter2", `"abc"`, "ghp_", "abcdefghij", "sig=secret", "AAHtest"} {
		if strings.Contains(out, leak) {
			t.Errorf("leaks %q: %s", leak, out)
		}
	}
}

func TestMarkdownChunks(t *testing.T) {
	got := markdownChunks("# Title\nUse `a<b>` and **bold** [docs](https://x.dev/a?b=1&c=2)\n```go\nif a < b {}\n```", 4000)
	want := "<b>Title</b>\nUse <code>a&lt;b&gt;</code> and <b>bold</b> <a href=\"https://x.dev/a?b=1&amp;c=2\">docs</a>\n<pre>if a &lt; b {}</pre>"
	if len(got) != 1 || got[0] != want {
		t.Fatalf("got %q", got)
	}
	// A code block cut between chunks is closed and opened again.
	long := "```\n" + strings.Repeat("x := 1 // <code>\n", 600) + "```\nafter"
	chunks := markdownChunks(long, chunkLimit)
	if len(chunks) < 3 {
		t.Fatalf("%d chunks", len(chunks))
	}
	for i, c := range chunks {
		if len([]rune(c)) > maxMessage {
			t.Fatalf("chunk %d is %d long", i, len([]rune(c)))
		}
		if strings.Count(c, "<pre>") != strings.Count(c, "</pre>") {
			t.Fatalf("chunk %d unbalanced: %q…", i, c[:80])
		}
	}
	if !strings.HasSuffix(chunks[len(chunks)-1], "after") {
		t.Fatalf("last %q", chunks[len(chunks)-1])
	}
	// One huge line splits too.
	for _, c := range markdownChunks(strings.Repeat("a", 10000), chunkLimit) {
		if len(c) > maxMessage {
			t.Fatal("line chunk too long")
		}
	}
	// Streaming: an unclosed block is closed.
	if c := markdownChunks("```\npartial", 4000); c[0] != "<pre>partial</pre>" {
		t.Fatalf("unclosed: %q", c)
	}
}

package assistant

import (
	"regexp"
	"testing"
)

func TestPasteSafe(t *testing.T) {
	controls := regexp.MustCompile("[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]")
	for _, tc := range []struct{ in, text, removed string }{
		{"a\tb\nc ü ✓", "a\tb\nc ü ✓", ""},
		{"a\x1b[200~b\x1b[201~c\x1b[20\x1b[201~1~d\x1b[201~", "abcd", "5 paste markers"},
		{"\x1b[31mred\x1b[0m\r\nline\rover\x07\x08\x00\x7f\u009b\x10!\x1b]0;title\x07end\x1b", "red\nlineover!end",
			"3 escape sequences, 8 control characters (CR, BEL, BS, NUL, DEL, U+009B, U+0010, ESC)"},
		{"\x10\x10", "", "2 control characters (U+0010)"},
		{"echo a\recho b", "echo aecho b", "1 control character (CR)"},
	} {
		text, removed := pasteSafe(tc.in)
		if text != tc.text || removed != tc.removed {
			t.Errorf("pasteSafe(%q) = %q, %q; want %q, %q", tc.in, text, removed, tc.text, tc.removed)
		}
	}
	for _, s := range []string{"\x1b", "\x1b[", "\x1b[20\x1b[0m1~x", "\x1b\x1b[201~[201~", "\x1b]unterminated"} {
		if text, _ := pasteSafe(s); controls.MatchString(text) {
			t.Errorf("pasteSafe(%q) left %q", s, text)
		}
	}
}

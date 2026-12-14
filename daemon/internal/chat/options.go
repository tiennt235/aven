package chat

import (
	"regexp"
	"strconv"
	"strings"
)

// Option is one choice of a numbered prompt on an agent's screen.
type Option struct {
	Num   int
	Label string
}

var optionRE = regexp.MustCompile(`^\s*(?:[❯>›→▶]\s*)?(\d)[.)]\s+(.+?)\s*$`)

// ParseOptions finds the numbered choices of a prompt such as Claude
// Code's permission prompt ("❯ 1. Yes", "  2. Yes, and don't ask again …",
// "  3. No …") in the last lines of a terminal: the last run of lines
// numbered 1, 2, 3… (at least two, at most nine). None when the lines do
// not look like that. Typing an option's number picks it.
func ParseOptions(text string) []Option {
	var best, cur []Option
	flush := func() {
		if len(cur) >= 2 {
			best = cur
		}
		cur = nil
	}
	for _, l := range strings.Split(text, "\n") {
		m := optionRE.FindStringSubmatch(l)
		if m == nil {
			// Wrapped option text continues on an indented line.
			if len(cur) > 0 && strings.HasPrefix(l, "   ") && strings.TrimSpace(l) != "" {
				continue
			}
			flush()
			continue
		}
		n, _ := strconv.Atoi(m[1])
		if n != len(cur)+1 {
			flush()
			if n != 1 {
				continue
			}
		}
		cur = append(cur, Option{Num: n, Label: m[2]})
	}
	flush()
	if len(best) > 9 {
		return nil
	}
	return best
}

// lastLines is the last n lines of s, without trailing blank lines.
func lastLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n "), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

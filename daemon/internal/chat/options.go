package chat

import (
	"regexp"
	"strconv"
	"strings"
)

// Option is one choice of a prompt on an agent's screen.
type Option struct {
	Num   int
	Label string
	// Keys typed into the terminal pick it: the number for a numbered
	// prompt, arrow keys from the cursor then Enter for a cursor menu.
	Keys []byte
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
	for i := range best {
		best[i].Keys = []byte(strconv.Itoa(best[i].Num))
	}
	if best == nil {
		return parseMenu(text)
	}
	return best
}

var (
	cursorRE = regexp.MustCompile(`^(\s*[❯>›]\s+)(\S.*?)\s*$`)
	// The hint under a select menu, such as Claude Code's "enter to
	// confirm · esc to cancel".
	confirmRE = regexp.MustCompile(`(?i)\benter to (confirm|select)`)
)

// parseMenu finds an unnumbered select menu, such as Claude Code's "Trust
// this folder?" ("❯ No, exit" / "  Yes, I trust this folder"), followed
// within three lines by an "enter to confirm" hint: the run of lines at
// the cursor line's text column, one of them the cursor's. Number keys do
// nothing there, so each option's Keys move the cursor and press Enter.
func parseMenu(text string) []Option {
	lines := strings.Split(text, "\n")
	for c := len(lines) - 1; c >= 0; c-- {
		m := cursorRE.FindStringSubmatch(lines[c])
		if m == nil {
			continue
		}
		col := len([]rune(m[1]))
		item := func(l string) (string, bool) {
			r := []rune(l)
			if len(r) <= col || strings.TrimSpace(string(r[:col])) != "" || r[col] == ' ' {
				return "", false
			}
			return strings.TrimSpace(string(r[col:])), true
		}
		first, last := c, c
		for first > 0 {
			if _, ok := item(lines[first-1]); !ok {
				break
			}
			first--
		}
		for last < len(lines)-1 {
			if _, ok := item(lines[last+1]); !ok {
				break
			}
			last++
		}
		n := last - first + 1
		if n < 2 || n > 9 {
			return nil
		}
		hint := false
		for j := last + 1; j < len(lines) && j <= last+3; j++ {
			hint = hint || confirmRE.MatchString(lines[j])
		}
		if !hint {
			return nil
		}
		out := make([]Option, 0, n)
		for i := first; i <= last; i++ {
			label := m[2]
			if i != c {
				label, _ = item(lines[i])
			}
			move, arrow := i-c, "\x1b[B"
			if move < 0 {
				move, arrow = -move, "\x1b[A"
			}
			out = append(out, Option{Num: i - first + 1, Label: label, Keys: []byte(strings.Repeat(arrow, move) + "\r")})
		}
		return out
	}
	return nil
}

// lastLines is the last n lines of s, without trailing blank lines.
func lastLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n "), "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

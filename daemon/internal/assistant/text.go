package assistant

import (
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// PlainText is stripANSI for other packages (the Telegram bridge).
func PlainText(s string) string { return stripANSI(s) }

// SessionText is the text of a read_session_tail answer: the rendered
// screen when the daemon rendered it (asked with screen = true), else the
// raw output with escapes stripped (a daemon that predates rendering).
func SessionText(o *avenv1.SessionOutput) string {
	if o.GetRendered() {
		return o.GetText()
	}
	return stripANSI(string(o.GetData()))
}

// stripANSI turns raw terminal output into plain text: escape sequences
// are dropped (cursor moves to another row become line breaks, so
// full-screen programs keep some layout), a carriage return keeps only
// what was written after it, and other control characters go.
func stripANSI(s string) string {
	s = strings.ToValidUTF8(s, "")
	var b strings.Builder
	b.Grow(len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c != 0x1b {
			b.WriteByte(c)
			continue
		}
		if i+1 >= len(s) {
			break
		}
		switch s[i+1] {
		case '[': // CSI: parameters, then a final byte in 0x40-0x7e
			j := i + 2
			for j < len(s) && (s[j] < 0x40 || s[j] > 0x7e) {
				j++
			}
			if j < len(s) {
				switch s[j] {
				case 'H', 'f', 'd', 'E', 'F', 'B':
					b.WriteByte('\n')
				case 'C':
					b.WriteByte(' ')
				}
			}
			i = j
		case ']', 'P', 'X', '^', '_': // OSC, DCS, ...: until BEL or ESC \
			j := i + 2
			for j < len(s) && s[j] != 0x07 && !(s[j] == 0x1b && j+1 < len(s) && s[j+1] == '\\') {
				j++
			}
			if j < len(s) && s[j] == 0x1b {
				j++
			}
			i = j
		case '(', ')', '*', '+', '#', '%': // charset selection: one more byte
			i += 2
		default:
			i++
		}
	}
	var out []string
	blank := 0
	for _, line := range strings.Split(b.String(), "\n") {
		if k := strings.LastIndexByte(strings.TrimRight(line, "\r"), '\r'); k >= 0 {
			line = line[k+1:]
		}
		line = strings.Map(func(r rune) rune {
			if r == '\t' || r >= 0x20 && r != 0x7f && (r < 0x80 || r > 0x9f) {
				return r
			}
			return -1
		}, line)
		line = strings.TrimRight(line, " ")
		if line == "" {
			blank++
			if blank > 1 {
				continue
			}
		} else {
			blank = 0
		}
		out = append(out, line)
	}
	return strings.Trim(strings.Join(out, "\n"), "\n")
}

// lastLines returns the last n lines of s.
func lastLines(s string, n int) []string {
	if s == "" {
		return nil
	}
	lines := strings.Split(s, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return lines
}

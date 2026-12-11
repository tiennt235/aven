package telegram

import (
	"html"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// maxMessage is Telegram's limit on a message's text (after entities are
// parsed); chunks stay a little under it.
const (
	maxMessage = 4096
	chunkLimit = 3900
)

// esc escapes text for parse_mode HTML.
func esc(s string) string {
	return strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;").Replace(s)
}

// secrets are the desktop log scrubber's patterns (apps/desktop/src/main/
// logFile.ts), plus bot tokens: terminal output sent to Telegram goes
// through them.
var secrets = []struct {
	re *regexp.Regexp
	to string
}{
	{regexp.MustCompile(`(?i)\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}`), "$1 [redacted]"},
	{regexp.MustCompile(`\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})`), "[redacted]"},
	{regexp.MustCompile(`(?i)(["']?\b[\w-]*(?:token|password|passwd|secret|api[_-]?key|authorization|cookie)\b["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)`), "${1}[redacted]"},
	{regexp.MustCompile(`(?i)([?&](?:X-Amz-[\w-]+|sig|signature|sp|sv|se|skoid|sktid|skt|ske|sks|skv|jwt|rscd|rsct|token)=)[^&\s"']+`), "${1}[redacted]"},
	{regexp.MustCompile(`\b[0-9]{5,15}:[A-Za-z0-9_-]{30,64}\b`), "[redacted]"},
	{regexp.MustCompile(`\bsk-[A-Za-z0-9_-]{20,}`), "[redacted]"},
}

// scrub replaces secrets in s.
func scrub(s string) string {
	for _, p := range secrets {
		s = p.re.ReplaceAllString(s, p.to)
	}
	return s
}

// clip cuts s to n runes, marking the cut.
func clip(s string, n int) string {
	if utf8.RuneCountInString(s) <= n {
		return s
	}
	return string([]rune(s)[:n-1]) + "…"
}

// tailLines returns the last n lines of plain text, without trailing
// blank lines.
func tailLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n "), "\n")
	if n > 0 && len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// pre renders plain text as a <pre> block, cut from the front so the
// block fits in budget characters.
func pre(text string, budget int) string {
	for utf8.RuneCountInString(esc(text)) > budget && text != "" {
		_, rest, ok := strings.Cut(text, "\n")
		if !ok {
			r := []rune(text)
			text = string(r[len(r)-budget/2:])
			break
		}
		text = rest
	}
	return "<pre>" + esc(text) + "</pre>"
}

// option is one choice of a numbered prompt.
type option struct {
	Num   int
	Label string
}

var optionRE = regexp.MustCompile(`^\s*(?:[❯>›→▶]\s*)?(\d)[.)]\s+(.+?)\s*$`)

// parseOptions finds the numbered choices of a prompt such as Claude Code's
// permission prompt ("❯ 1. Yes", "  2. Yes, and don't ask again …", "  3.
// No …") in the last lines of a terminal: the last run of lines numbered
// 1, 2, 3… (at least two). None when the lines do not look like that.
func parseOptions(text string) []option {
	lines := strings.Split(text, "\n")
	var best []option
	var cur []option
	flush := func() {
		if len(cur) >= 2 {
			best = cur
		}
		cur = nil
	}
	for _, l := range lines {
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
		cur = append(cur, option{Num: n, Label: clip(m[2], 40)})
	}
	flush()
	if len(best) > 9 {
		return nil
	}
	return best
}

// ---- markdown to Telegram HTML

var (
	boldRE = regexp.MustCompile(`\*\*([^*\n]+?)\*\*`)
	linkRE = regexp.MustCompile(`\[([^\]\n]+)\]\((https?://[^\s)]+)\)`)
)

// inline converts one line outside code blocks: `code`, **bold** and
// [text](http link); everything else is escaped.
func inline(line string) string {
	parts := strings.Split(line, "`")
	if len(parts)%2 == 0 { // unbalanced: the last backtick is literal
		parts[len(parts)-2] += "`" + parts[len(parts)-1]
		parts = parts[:len(parts)-1]
	}
	var b strings.Builder
	for i, p := range parts {
		if i%2 == 1 {
			b.WriteString("<code>" + esc(p) + "</code>")
			continue
		}
		e := esc(p)
		e = linkRE.ReplaceAllString(e, `<a href="$2">$1</a>`)
		e = boldRE.ReplaceAllString(e, "<b>$1</b>")
		b.WriteString(e)
	}
	return b.String()
}

var headingRE = regexp.MustCompile(`^#{1,6}\s+(.*)$`)

// markdownChunks renders the assistant's markdown as Telegram HTML in
// chunks of at most limit characters each, every chunk valid on its own
// (a code block cut between chunks is closed and opened again).
func markdownChunks(md string, limit int) []string {
	var chunks []string
	var cur strings.Builder
	inFence := false
	size := 0
	flush := func() {
		if inFence {
			cur.WriteString("</pre>")
		}
		if s := strings.TrimSpace(cur.String()); s != "" && s != "<pre></pre>" {
			chunks = append(chunks, s)
		}
		cur.Reset()
		size = 0
		if inFence {
			cur.WriteString("<pre>")
			size = 5
		}
	}
	add := func(h string) {
		n := utf8.RuneCountInString(h) + 1
		if size+n+6 > limit && size > 0 {
			flush()
		}
		cur.WriteString(h)
		cur.WriteString("\n")
		size += n
	}
	for _, line := range strings.Split(md, "\n") {
		if strings.HasPrefix(strings.TrimSpace(line), "```") {
			if inFence {
				s := strings.TrimRight(cur.String(), "\n")
				cur.Reset()
				cur.WriteString(s + "</pre>\n")
				size += 6
				inFence = false
			} else {
				if size+20 > limit {
					flush()
				}
				cur.WriteString("<pre>")
				size += 5
				inFence = true
			}
			continue
		}
		var h string
		switch {
		case inFence:
			h = esc(line)
		case headingRE.MatchString(line):
			h = "<b>" + inline(headingRE.FindStringSubmatch(line)[1]) + "</b>"
		default:
			h = inline(line)
		}
		// A line longer than a chunk: split its plain text.
		for utf8.RuneCountInString(h) > limit-20 {
			r := []rune(line)
			cut := min(len(r), (limit-20)/2)
			piece := string(r[:cut])
			line = string(r[cut:])
			add(esc(piece))
			h = esc(line)
			if !inFence {
				h = inline(line)
			}
		}
		add(h)
	}
	if inFence {
		// Unclosed at the end (still streaming): close it.
		s := strings.TrimRight(cur.String(), "\n")
		cur.Reset()
		cur.WriteString(s)
	}
	flush()
	return chunks
}

// plainHTML unescapes the entities esc makes, for tests and length checks.
func plainHTML(s string) string {
	return html.UnescapeString(regexp.MustCompile(`<[^>]+>`).ReplaceAllString(s, ""))
}

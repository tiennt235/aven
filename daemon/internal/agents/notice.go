package agents

import (
	"bufio"
	"bytes"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The words an agent's status and notifications carry: its title (what it
// works on) and its status detail (what it did, wants, or what failed).
// Clients (the app's notifications, Telegram) show these as they are, so
// every client says the same thing.

const (
	// maxTitle bounds an agent title taken from a prompt, in runes.
	maxTitle = 60
	// maxSummary bounds the summary of a reply, in runes.
	maxSummary = 140
	// maxLastMessage bounds Agent.last_message, in runes.
	maxLastMessage = 2000
	// maxToolArg bounds the argument shown in a permission request.
	maxToolArg = 100
	// transcriptTail is how much of a transcript's end is read for its
	// title and last reply.
	transcriptTail = 256 << 10
)

// promptTitle is a title made from a prompt: its first non-empty line,
// cut at a word to about maxTitle runes.
func promptTitle(prompt string) string {
	for _, line := range strings.Split(prompt, "\n") {
		if line = strings.Join(strings.Fields(line), " "); line != "" {
			return cutWords(line, maxTitle)
		}
	}
	return ""
}

// summarize is what a reply says first: its first sentence (with the
// next one when the first is a short "Done."), plain text, cut at a word
// to about maxSummary runes.
func summarize(text string) string {
	var paras []string
	for _, p := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if p = plainLine(p); p != "" {
			paras = append(paras, p)
		}
	}
	if len(paras) == 0 {
		return ""
	}
	// The first paragraph line; a short heading-like line takes the next.
	s := paras[0]
	if utf8.RuneCountInString(s) < 24 && len(paras) > 1 && !endsSentence(s) {
		s += ": " + paras[1]
	}
	first := firstSentence(s)
	if utf8.RuneCountInString(first) < 24 && first != s {
		if rest := firstSentence(strings.TrimSpace(s[len(first):])); rest != "" {
			first += " " + rest
		}
	}
	return cutWords(first, maxSummary)
}

// plainLine drops Markdown marks from one line: headings, list bullets,
// quotes, bold and code ticks.
func plainLine(line string) string {
	line = strings.TrimSpace(line)
	line = strings.TrimLeft(line, "#> ")
	for _, b := range []string{"- ", "* ", "+ "} {
		line = strings.TrimPrefix(line, b)
	}
	if strings.HasPrefix(line, "```") || strings.Trim(line, "-=*_ |:") == "" {
		return ""
	}
	line = strings.NewReplacer("**", "", "__", "", "`", "").Replace(line)
	return strings.Join(strings.Fields(line), " ")
}

func endsSentence(s string) bool {
	return strings.HasSuffix(s, ".") || strings.HasSuffix(s, "!") || strings.HasSuffix(s, "?") || strings.HasSuffix(s, ":")
}

// firstSentence is s up to and including its first ". ", "! " or "? "
// (not one inside a number or a path like "v1.2" or "e.g.").
func firstSentence(s string) string {
	for i := 0; i < len(s)-1; i++ {
		c := s[i]
		if (c == '.' || c == '!' || c == '?') && s[i+1] == ' ' {
			if c == '.' && i >= 2 && s[i-2] == '.' { // "e.g. ", "i.e. "
				continue
			}
			return s[:i+1]
		}
	}
	return s
}

// cutWords cuts s to at most n runes, at a word boundary when one is near,
// with "…" when it cut.
func cutWords(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	cut := n - 1
	for i := cut; i > n*2/3; i-- {
		if unicode.IsSpace(r[i]) {
			cut = i
			break
		}
	}
	return strings.TrimRightFunc(string(r[:cut]), func(c rune) bool { return unicode.IsSpace(c) || unicode.IsPunct(c) }) + "…"
}

// clipRunes cuts s to n runes, with "…" when it cut.
func clipRunes(s string, n int) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > n {
		return strings.TrimSpace(string(r[:n-1])) + "…"
	}
	return s
}

// toolInput holds the tool_input fields a permission request names.
type toolInput struct {
	Command      string `json:"command"`
	FilePath     string `json:"file_path"`
	NotebookPath string `json:"notebook_path"`
	Path         string `json:"path"`
	URL          string `json:"url"`
	Query        string `json:"query"`
	Pattern      string `json:"pattern"`
	Description  string `json:"description"`
	Prompt       string `json:"prompt"`
	Questions    []struct {
		Question string `json:"question"`
	} `json:"questions"`
}

// permissionDetail says what a permission request asks for, e.g.
// "Allow Bash: pnpm test --filter auth", "Allow Edit: src/auth.ts",
// "Allow WebFetch: https://example.com". AskUserQuestion is its question.
// cwd shortens paths under it.
func permissionDetail(tool string, input json.RawMessage, cwd string) string {
	var in toolInput
	if len(input) > 0 {
		_ = json.Unmarshal(input, &in)
	}
	switch tool {
	case "":
		return "Claude needs your permission"
	case "AskUserQuestion":
		for _, q := range in.Questions {
			if q := strings.TrimSpace(q.Question); q != "" {
				return q
			}
		}
		return "Claude has a question"
	case "ExitPlanMode":
		return "Approve the plan"
	}
	arg := ""
	switch {
	case in.Command != "":
		arg = firstLine(in.Command)
	case in.FilePath != "" || in.NotebookPath != "" || in.Path != "":
		arg = relPath(firstNonEmpty(in.FilePath, in.NotebookPath, in.Path), cwd)
	case in.URL != "":
		arg = in.URL
	case in.Query != "":
		arg = in.Query
	case in.Pattern != "":
		arg = in.Pattern
	case in.Description != "":
		arg = firstLine(in.Description)
	case in.Prompt != "":
		arg = firstLine(in.Prompt)
	}
	name := tool
	// MCP tools: mcp__<server>__<tool> reads as "<server> <tool>".
	if rest, ok := strings.CutPrefix(tool, "mcp__"); ok {
		if server, t, ok := strings.Cut(rest, "__"); ok {
			name = server + " " + t
		}
	}
	if arg = strings.Join(strings.Fields(arg), " "); arg == "" {
		return "Allow " + name
	}
	return "Allow " + name + ": " + clipRunes(arg, maxToolArg)
}

// relPath is p relative to dir when it is inside it.
func relPath(p, dir string) string {
	// Slash paths (a Unix agent's) are cut the same way on every host OS;
	// filepath would not call them absolute on Windows.
	if strings.HasPrefix(p, "/") && strings.HasPrefix(dir, "/") {
		if rest, ok := strings.CutPrefix(p, strings.TrimSuffix(dir, "/")+"/"); ok && rest != "" {
			return rest
		}
		return p
	}
	if dir == "" || !filepath.IsAbs(p) {
		return p
	}
	if r, err := filepath.Rel(dir, p); err == nil && r != "." && !strings.HasPrefix(r, "..") {
		return r
	}
	return p
}

// isIdlePrompt reports whether a Notification hook is Claude Code's idle
// reminder ("Claude is waiting for your input", notification_type
// idle_prompt), which repeats that a finished turn waits.
func isIdlePrompt(notificationType, message string) bool {
	if notificationType != "" {
		return notificationType == "idle_prompt"
	}
	return strings.TrimSpace(message) == "Claude is waiting for your input"
}

// transcriptFacts is what the end of a Claude Code transcript says.
type transcriptFacts struct {
	// Title: the last custom-title (/rename), else the last ai-title.
	Title string
	// LastReply: the text of the last assistant message that has text.
	LastReply string
}

// readTranscript reads the last transcriptTail bytes of a Claude Code
// transcript (JSON lines) for its title and last reply. Missing or
// unreadable files give nothing.
func readTranscript(path string) transcriptFacts {
	var out transcriptFacts
	if path == "" {
		return out
	}
	f, err := os.Open(path)
	if err != nil {
		return out
	}
	defer f.Close()
	if fi, err := f.Stat(); err == nil && fi.Size() > transcriptTail {
		if _, err := f.Seek(fi.Size()-transcriptTail, io.SeekStart); err != nil {
			return out
		}
	}
	b, err := io.ReadAll(io.LimitReader(f, transcriptTail))
	if err != nil {
		return out
	}
	return parseTranscript(b)
}

// transcriptLine holds the fields read from one transcript line.
type transcriptLine struct {
	Type        string `json:"type"`
	CustomTitle string `json:"customTitle"`
	AITitle     string `json:"aiTitle"`
	Message     struct {
		Role    string          `json:"role"`
		Content json.RawMessage `json:"content"`
	} `json:"message"`
}

func parseTranscript(b []byte) transcriptFacts {
	var out transcriptFacts
	var custom, ai string
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 64<<10), transcriptTail+1)
	for sc.Scan() {
		line := sc.Bytes()
		// The first line of a tail read is usually cut: it fails to parse.
		if len(line) == 0 || line[0] != '{' {
			continue
		}
		var l transcriptLine
		if json.Unmarshal(line, &l) != nil {
			continue
		}
		switch l.Type {
		case "custom-title":
			if t := strings.TrimSpace(l.CustomTitle); t != "" {
				custom = t
			}
		case "ai-title":
			if t := strings.TrimSpace(l.AITitle); t != "" {
				ai = t
			}
		case "assistant":
			if t := assistantText(l.Message.Content); t != "" {
				out.LastReply = t
			}
		}
	}
	out.Title = firstNonEmpty(custom, ai)
	return out
}

// assistantText joins the text blocks of a message's content (a string or
// a list of blocks).
func assistantText(content json.RawMessage) string {
	if len(content) == 0 {
		return ""
	}
	var s string
	if json.Unmarshal(content, &s) == nil {
		return strings.TrimSpace(s)
	}
	var blocks []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	}
	if json.Unmarshal(content, &blocks) != nil {
		return ""
	}
	var parts []string
	for _, bl := range blocks {
		if bl.Type == "text" && strings.TrimSpace(bl.Text) != "" {
			parts = append(parts, strings.TrimSpace(bl.Text))
		}
	}
	return strings.Join(parts, "\n\n")
}

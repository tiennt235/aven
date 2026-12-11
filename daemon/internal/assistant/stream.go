package assistant

// parser turns one CLI's stdout, line by line, into stream events. Each
// CLI has its own parser file with contract tests against sample streams
// (testdata/), because these formats change between releases.
type parser interface {
	feed(line []byte) []streamEvent
}

// streamEvent is one thing a parser found; exactly one field is set.
type streamEvent struct {
	// text is assistant text to show, in order. Separate text blocks are
	// joined with a blank line.
	text string
	// tool is a tool the CLI called (logged; the UI's tool activity comes
	// from the daemon side of `avend mcp`, which sees every call).
	tool string
	// toolInput is the tool's input (JSON), for the built-in web tools.
	toolInput []byte
	// result ends the turn.
	result *streamResult
	// limit is a rate-limit status line (Claude Code's rate_limit_event).
	limit *rateLimit
}

// rateLimit is what a rate_limit_event says: status "allowed",
// "allowed_warning" or "rejected", for the limit named by kind.
type rateLimit struct {
	status, kind   string
	resetsAtUnixMs int64
}

type streamResult struct {
	// text is the final answer as the CLI reports it.
	text    string
	isError bool
	err     string
}

// textJoiner adds a blank line between separate text blocks.
type textJoiner struct{ wrote bool }

// block returns the separator to put before a new text block.
func (j *textJoiner) block() string {
	if j.wrote {
		return "\n\n"
	}
	return ""
}

// emit returns events for text, starting a new block when start is set.
func (j *textJoiner) emit(text string, start bool) []streamEvent {
	if text == "" {
		return nil
	}
	sep := ""
	if start {
		sep = j.block()
	}
	j.wrote = true
	return []streamEvent{{text: sep + text}}
}

// cliOf is the agent kind id of the CLI a parser reads.
func cliOf(p parser) string {
	if _, ok := p.(*codexParser); ok {
		return "codex"
	}
	return "claude-code"
}

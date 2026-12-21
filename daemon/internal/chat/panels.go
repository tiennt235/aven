package chat

import (
	"context"
	"regexp"
	"slices"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Claude Code's panels (/usage, /status, /config…) draw over its prompt
// and wait for keys: a rule of "▔" on top, often a tab header ("Settings
// Status Config Usage Stats"), the body, then a line of key hints ending
// "esc to close". They record nothing in the transcript, and text typed
// while one is open goes to the panel and is lost. The chat copies the
// read-only ones from the screen (run_agent_chat_panel) and closes any
// panel before it types a message.

// snapshotPanels are the Claude Code commands whose panel only shows
// figures (checked on Claude Code 2.1.353): the chat copies them.
// /doctor is a prompt there, /context prints into the transcript.
var snapshotPanels = map[string]bool{"usage": true, "cost": true, "status": true, "stats": true, "help": true}

// maxPanels is how many copied panels the daemon keeps per agent.
const maxPanels = 20

const (
	pageDown = "\x1b[6~"
	esc      = "\x1b"
)

var (
	// A panel's key hints: "←/→ to switch · esc to close", "esc to go
	// back" (a settings page). Prompts the chat answers say "esc to cancel"
	// ("enter to confirm · esc to cancel", "Esc to cancel · Tab to amend")
	// and are not panels.
	panelHintRE    = regexp.MustCompile(`(?i)\besc to (?:close|go back)\b`)
	panelConfirmRE = regexp.MustCompile(`(?i)\benter to confirm\b`)
	// A scroll mark at a body line's end: "   ↓" more below, "   ↑" above.
	scrollMarkRE = regexp.MustCompile(`\s{2,}([↑↓])$|^\s*([↑↓])$`)
	// A part still loading: "✢ Loading your Claude Code stats…", "✻
	// Scanning local sessions…" (a spinner, words, an ellipsis).
	loadingRE = regexp.MustCompile(`(?i)^\S?\s*loading\b|^[^\p{L}\p{N}\s]\s+\p{Lu}[^…]*…$`)
	digitsRE  = regexp.MustCompile(`[0-9]+`)
)

// panelScreen is what a screen shows of a panel.
type panelScreen struct {
	// body is the panel's lines below its top rule and above its hints,
	// trailing spaces and scroll marks removed.
	body []string
	// hint: its key hints show (its end is on the screen).
	hint bool
	// more: a "↓" mark says more is below.
	more bool
}

// isRule reports whether l is a rule of r (it may carry a message in its
// middle: "▔▔▔ scroll wheel is sending arrow keys ▔").
func isRule(l string, r rune) bool {
	t := strings.TrimSpace(l)
	return strings.HasPrefix(t, strings.Repeat(string(r), 8))
}

func isAnyRule(l string) bool { return isRule(l, '▔') || isRule(l, '─') || isRule(l, '━') }

// isPrompt reports whether lines[i] is Claude Code's input line: "❯"
// right under a rule of "─".
func isPrompt(lines []string, i int) bool {
	return i > 0 && strings.HasPrefix(lines[i], "❯") && isRule(lines[i-1], '─')
}

// findPanel finds an open panel on a screen: a "▔" rule below the last
// input line (the prompt is not drawn while a panel is open), else key
// hints ending "esc to close" under the last rule. The trust and
// permission menus are not panels.
func findPanel(text string) (panelScreen, bool) {
	lines := strings.Split(strings.ReplaceAll(text, "\r", ""), "\n")
	for i := range lines {
		lines[i] = strings.TrimRight(lines[i], " \t")
	}
	prompt := -1
	for i := range lines {
		if isPrompt(lines, i) {
			prompt = i
		}
	}
	top, hint := -1, -1
	for i := prompt + 1; i < len(lines); i++ {
		if isRule(lines[i], '▔') {
			top = i
		}
	}
	for i := len(lines) - 1; i > prompt && i > top; i-- {
		if strings.TrimSpace(lines[i]) == "" {
			continue
		}
		if panelHintRE.MatchString(lines[i]) && !panelConfirmRE.MatchString(lines[i]) {
			hint = i
		}
		break // only the last line written can be the hints
	}
	if top < 0 {
		if hint < 0 {
			return panelScreen{}, false
		}
		top = prompt
		for i := hint - 1; i > prompt; i-- {
			if isAnyRule(lines[i]) {
				top = i
				break
			}
		}
	}
	end := len(lines)
	if hint >= 0 {
		end = hint
	}
	p := panelScreen{hint: hint >= 0}
	for _, l := range lines[top+1 : end] {
		if m := scrollMarkRE.FindStringSubmatchIndex(l); m != nil {
			if strings.Contains(l[m[0]:], "↓") {
				p.more = true
			}
			l = strings.TrimRight(l[:m[0]], " ")
		}
		p.body = append(p.body, l)
	}
	return p, true
}

// panelOpen reports whether the screen shows a panel waiting for keys.
func panelOpen(text string) bool {
	_, ok := findPanel(text)
	return ok
}

// loading reports whether the panel still loads ("✢ Loading your Claude
// Code stats…").
func (p panelScreen) loading() bool {
	for _, l := range p.body {
		if loadingRE.MatchString(strings.TrimSpace(l)) {
			return true
		}
	}
	return false
}

// norm is a line as pages are matched: figures that tick between two
// reads ("Total duration (wall): 4m 27s") do not count.
func norm(l string) string { return digitsRE.ReplaceAllString(strings.TrimRight(l, " "), "#") }

// mergePage adds a page read after scrolling to what was read before:
// its header lines (those it shares with the first page, the tab header)
// and leading blanks are dropped, and the lines it repeats from the end
// of acc are kept once.
func mergePage(acc, first, page []string) []string {
	i := 0
	for i < len(page) && i < len(first) && i < 3 && norm(page[i]) == norm(first[i]) && strings.TrimSpace(page[i]) != "" {
		i++
	}
	for i < len(page) && strings.TrimSpace(page[i]) == "" {
		i++
	}
	page = trimBlankEnd(page[i:])
	acc = slices.Clone(trimBlankEnd(acc))
	// The page starts at line from of the panel: page[:len(acc)-from]
	// repeats acc[from:]. Page Down scrolls by less than a page, so the
	// longest such repeat holding some text wins.
	for from := max(0, len(acc)-len(page)); from < len(acc); from++ {
		match, text := true, false
		for j := from; j < len(acc); j++ {
			if norm(acc[j]) != norm(page[j-from]) {
				match = false
				break
			}
			text = text || strings.TrimSpace(acc[j]) != ""
		}
		if match && text {
			return append(acc, page[len(acc)-from:]...)
		}
	}
	return append(acc, page...)
}

func trimBlankEnd(lines []string) []string {
	for len(lines) > 0 && strings.TrimSpace(lines[len(lines)-1]) == "" {
		lines = lines[:len(lines)-1]
	}
	return lines
}

// panelText is a panel's lines as the chat shows them: blank lines at
// either end removed and the common indent taken off.
func panelText(lines []string) string {
	for len(lines) > 0 && strings.TrimSpace(lines[0]) == "" {
		lines = lines[1:]
	}
	lines = trimBlankEnd(lines)
	indent := -1
	for _, l := range lines {
		if strings.TrimSpace(l) == "" {
			continue
		}
		n := len(l) - len(strings.TrimLeft(l, " "))
		if indent < 0 || n < indent {
			indent = n
		}
	}
	out := make([]string, len(lines))
	for i, l := range lines {
		if len(l) >= indent && indent > 0 {
			l = l[indent:]
		}
		out[i] = strings.TrimRight(l, " ")
	}
	return strings.Join(out, "\n")
}

// RunPanel answers run_agent_chat_panel: command typed into the agent's
// terminal, its panel copied from the screen once it has drawn, paged
// down through when it is taller than the terminal, then closed with Esc.
func (s *Service) RunPanel(ctx context.Context, agentID, command string) (*avenv1.ChatPanel, error) {
	a, err := s.agent(ctx, agentID)
	if err != nil {
		return nil, err
	}
	name := strings.ToLower(strings.TrimPrefix(strings.TrimSpace(command), "/"))
	if a.GetKind() != kindClaude || !snapshotPanels[name] {
		return nil, rpc.InvalidArgument("%q is not a panel the chat can show; run it in the terminal", command)
	}
	sid, err := live(a)
	if err != nil {
		return nil, err
	}
	switch a.GetStatus() {
	case avenv1.AgentStatus_AGENT_STATUS_WORKING, avenv1.AgentStatus_AGENT_STATUS_STARTING:
		return nil, rpc.FailedPrecondition("agent %s is working; run /%s once it stops", agentID, name)
	case avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT:
		return nil, rpc.FailedPrecondition("agent %s is waiting for an answer; answer it first", agentID)
	}
	if _, draft, err := s.terms.UserInput(sid); err == nil && draft {
		return nil, rpc.FailedPrecondition("the terminal holds unsent text; send or clear it first")
	}
	s.mu.Lock()
	if s.panelBusy[agentID] {
		s.mu.Unlock()
		return nil, rpc.FailedPrecondition("a panel is being read from agent %s's terminal; try again in a moment", agentID)
	}
	s.panelBusy[agentID] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.panelBusy, agentID)
		s.mu.Unlock()
	}()

	if err := s.closePanel(ctx, a, sid); err != nil {
		return nil, err
	}
	if err := s.terms.SubmitUser(sid, []byte("/"+name)); err != nil {
		return nil, rpc.FailedPrecondition("typing into the terminal: %v", err)
	}
	p, ok := s.waitPanel(ctx, sid)
	if !ok {
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, rpc.FailedPrecondition("/%s did not open a panel in the terminal; look there", name)
	}
	body, cut := p.body, !p.hint
	if !p.hint {
		body, cut = s.pageThrough(ctx, sid, p)
	}
	s.closeAfter(ctx, sid)
	out := &avenv1.ChatPanel{Command: "/" + name, Text: panelText(body), Cut: cut, AtUnixMs: time.Now().UnixMilli()}
	s.mu.Lock()
	ps := append(s.panels[agentID], out)
	if len(ps) > maxPanels {
		ps = slices.Clone(ps[len(ps)-maxPanels:])
	}
	s.panels[agentID] = ps
	s.panelRev[agentID]++
	s.mu.Unlock()
	return out, nil
}

// panelWait bounds the reads while a panel draws and loads (/stats reads
// every session's history first: a few seconds).
const panelWait = 25

// waitPanel reads the screen every ModeStep until a panel shows, has
// loaded and reads the same twice.
func (s *Service) waitPanel(ctx context.Context, sid string) (panelScreen, bool) {
	prev := ""
	var last panelScreen
	found := false
	for range panelWait {
		s.sleep(ctx, s.opts.ModeStep)
		if ctx.Err() != nil {
			return panelScreen{}, false
		}
		sc, err := s.terms.Screen(sid, 0)
		if err != nil {
			continue
		}
		p, ok := findPanel(sc.Text)
		if !ok || p.loading() {
			prev = ""
			continue
		}
		found, last = true, p
		cur := strings.Join(p.body, "\n")
		if cur == prev {
			return p, true
		}
		prev = cur
	}
	return last, found
}

// maxPages bounds the pages read of a panel taller than the terminal.
const maxPages = 12

// pageThrough presses Page Down until the panel's hints show, adding
// each page; cut when its end was not reached.
func (s *Service) pageThrough(ctx context.Context, sid string, first panelScreen) ([]string, bool) {
	acc := slices.Clone(first.body)
	last := strings.Join(first.body, "\n")
	for range maxPages {
		if err := s.terms.WriteUser(sid, []byte(pageDown)); err != nil {
			return acc, true
		}
		s.sleep(ctx, s.opts.ModeStep)
		if ctx.Err() != nil {
			return acc, true
		}
		sc, err := s.terms.Screen(sid, 0)
		if err != nil {
			return acc, true
		}
		p, ok := findPanel(sc.Text)
		if !ok {
			return acc, true
		}
		cur := strings.Join(p.body, "\n")
		if cur == last {
			return acc, !p.hint // Page Down moved nothing
		}
		last = cur
		acc = mergePage(acc, first.body, p.body)
		if p.hint {
			return acc, false
		}
	}
	return acc, true
}

// closeAfter presses Esc and waits for the prompt, pressing it once more
// when the panel stays.
func (s *Service) closeAfter(ctx context.Context, sid string) {
	for range 2 {
		if s.terms.WriteUser(sid, []byte(esc)) != nil {
			return
		}
		if s.waitClosed(ctx, sid) {
			return
		}
	}
}

// waitClosed reads the screen for about a second (ModeStep/2, five times)
// until no panel shows.
func (s *Service) waitClosed(ctx context.Context, sid string) bool {
	for range 5 {
		s.sleep(ctx, s.opts.ModeStep/2)
		if ctx.Err() != nil {
			return false
		}
		if sc, err := s.terms.Screen(sid, 0); err == nil && !panelOpen(sc.Text) {
			return true
		}
	}
	return false
}

// closePanel closes a panel open in the terminal before the chat types
// into it: Esc, then the prompt waited for; a second Esc for a settings
// page ("esc to go back"). A prompt the agent asks (needs input) is left
// alone: keys answer it. FAILED_PRECONDITION when the panel stays.
func (s *Service) closePanel(ctx context.Context, a *avenv1.Agent, sid string) error {
	if a.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT {
		return nil
	}
	sc, err := s.terms.Screen(sid, 0)
	if err != nil || !panelOpen(sc.Text) {
		return nil
	}
	for range 2 {
		if err := s.terms.WriteUser(sid, []byte(esc)); err != nil {
			return rpc.FailedPrecondition("typing into the terminal: %v", err)
		}
		if s.waitClosed(ctx, sid) {
			return nil
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return rpc.FailedPrecondition("a panel is open in the terminal; close it there (Esc)")
}

// panelsOf is a copy of the panels kept for agentID and their revision.
func (s *Service) panelsOf(agentID string) ([]*avenv1.ChatPanel, uint64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return slices.Clone(s.panels[agentID]), s.panelRev[agentID]
}

// registerPanels serves run_agent_chat_panel.
func (s *Service) registerPanels(srv *rpc.Server) {
	srv.Unary("run_agent_chat_panel", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetRunAgentChatPanel()
		p, err := s.RunPanel(ctx, req.GetAgentId(), req.GetCommand())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ChatPanel{ChatPanel: p}}, nil
	})
}

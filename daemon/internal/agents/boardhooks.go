package agents

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Claude Code hooks that keep the user's board in step with the chats
// (docs/board.md, "From the chats"):
//
//   - Stop: a point the reply leaves the user (openpoints.go) is noted. The
//     board files it when the user has not written in the chat for a while
//     (board/points.go).
//   - UserPromptSubmit: the user is back, so a noted point is dropped; the
//     chat's open items are added to the prompt, so the agent closes the
//     ones this turn settles.
//
// Aven makes no model call for either.

// Board is what the hooks need of board.Service.
type Board interface {
	// OpenItems are the open items agent a may close (its own, handed to
	// it, merged from it).
	OpenItems(ctx context.Context, a *avenv1.Agent) ([]*avenv1.BoardItem, error)
	// NotePoint keeps item for the board until the user is away long
	// enough. reply is the reply it is from.
	NotePoint(ctx context.Context, agentID string, item *avenv1.AddBoardItemRequest, reply string)
	// DropPoint forgets the agent's noted point.
	DropPoint(ctx context.Context, agentID string)
}

// UseBoard turns the board hooks on. allowed reports whether agents may
// run `aven board` commands that change something. Call it before serving.
func (s *Service) UseBoard(b Board, allowed func(context.Context) bool) {
	s.board, s.boardAllowed = b, allowed
}

// chatTurn is what the Stop hook knows of an agent's turn. Kept in memory:
// after a daemon restart the turn just has no prompt to go by.
type chatTurn struct {
	prompt string
	// The user typed the prompt into this terminal or chat; only asked of
	// workers, whose replies otherwise go to their coordinator.
	typed bool
	// The agent ran `aven board add`.
	added bool
}

const (
	// boardHookTimeout bounds what a hook waits for the board; past it the
	// agent goes on as if there were no board.
	boardHookTimeout = 150 * time.Millisecond
	// typedWithin: input this shortly before a prompt was the prompt.
	typedWithin = 10 * time.Second
	// Items listed to the agent, and the characters of each title.
	maxListed      = 8
	maxListedTitle = 90
	// maxTurnPrompt is how much of a prompt is kept, in bytes: a longer one
	// is not matched against the reply anyway.
	maxTurnPrompt = maxDeferPrompt + 1
)

// hookReply applies a hook as ReportHook does and returns what `avend
// hook` prints for Claude Code to act on; nil for nothing.
func (s *Service) hookReply(ctx context.Context, r *avenv1.ReportAgentHookRequest) (*avenv1.AgentHookReply, error) {
	if err := s.ReportHook(ctx, r.GetAgentId(), r.GetEvent(), r.GetPayloadJson()); err != nil {
		return nil, err
	}
	if r.GetEvent() == "UserPromptSubmit" && r.GetAcceptsReply() {
		if text := s.boardContext(ctx, r.GetAgentId()); text != "" {
			return hookOutput(map[string]any{"hookSpecificOutput": map[string]any{"hookEventName": "UserPromptSubmit", "additionalContext": text}})
		}
	}
	return nil, nil
}

func hookOutput(v map[string]any) (*avenv1.AgentHookReply, error) {
	b, err := json.Marshal(v)
	return &avenv1.AgentHookReply{OutputJson: b}, err
}

// noteChatTurn keeps what the Stop hook needs of a hook before it.
func (s *Service) noteChatTurn(a *avenv1.Agent, event string, p *hookPayload) {
	switch event {
	case "UserPromptSubmit":
		if automatic(p.Prompt) {
			// The user's turn goes on, for the prompt the user gave.
			return
		}
		t := chatTurn{prompt: p.Prompt, typed: a.GetParentAgentId() == "" || s.justTyped(a.GetSessionId())}
		if len(t.prompt) > maxTurnPrompt {
			t.prompt = t.prompt[:maxTurnPrompt]
		}
		s.flagMu.Lock()
		s.chatTurns[a.GetId()] = t
		s.flagMu.Unlock()
	case "PreToolUse":
		var in struct {
			Command string `json:"command"`
		}
		if p.ToolName != "Bash" || json.Unmarshal(p.ToolInput, &in) != nil || !strings.Contains(in.Command, "aven board add") {
			return
		}
		s.flagMu.Lock()
		t := s.chatTurns[a.GetId()]
		t.added = true
		s.chatTurns[a.GetId()] = t
		s.flagMu.Unlock()
	}
}

func (s *Service) justTyped(sessionID string) bool {
	t, ok := s.terms.(interface {
		UserInput(id string) (time.Time, bool, error)
	})
	if !ok {
		return false
	}
	at, _, err := t.UserInput(sessionID)
	return err == nil && time.Since(at) < typedWithin
}

// automatic: the prompt was not written by the user but by Claude Code (a
// background task ended) or Aven (a message from another agent).
func automatic(prompt string) bool {
	return strings.HasPrefix(prompt, "<task-notification>") ||
		strings.HasPrefix(prompt, "You have ") && strings.HasSuffix(strings.TrimSpace(prompt), "Run `aven orchestration check`.")
}

// trackPoint notes the point a Stop's reply leaves the user, and drops it
// when the user writes again. After an automatic turn that leaves nothing,
// the point from before it still stands.
func (s *Service) trackPoint(ctx context.Context, agentID, event string, p *hookPayload) {
	if s.board == nil {
		return
	}
	switch {
	case event == "UserPromptSubmit" && !automatic(p.Prompt),
		event == "SessionEnd" && (p.Reason == "clear" || p.Reason == "resume"):
		s.board.DropPoint(ctx, agentID)
	case event == "Stop" && p.LastAssistantMessage != "":
		s.notePoint(ctx, agentID, p.LastAssistantMessage)
	}
}

func (s *Service) notePoint(ctx context.Context, agentID, reply string) {
	a, err := s.Get(ctx, agentID)
	if err != nil || a.GetKind() != KindClaudeCode || !s.live(a) {
		return
	}
	s.flagMu.Lock()
	t := s.chatTurns[agentID]
	s.flagMu.Unlock()
	if t.added || a.GetParentAgentId() != "" && !t.typed {
		return
	}
	if _, on := s.PointsAfter(ctx); !on {
		return
	}
	pt := openPoint(t.prompt, reply, nil)
	if pt == nil {
		return
	}
	ctx, cancel := context.WithTimeout(ctx, boardHookTimeout)
	defer cancel()
	if own, err := s.board.OpenItems(ctx, a); err == nil && len(own) > 0 {
		if pt = openPoint(t.prompt, reply, own); pt == nil {
			return
		}
	}
	s.board.NotePoint(ctx, agentID, &avenv1.AddBoardItemRequest{Kind: pt.kind(), Title: pt.title, Body: pt.body}, reply)
}

// decidesRE: what waits on the user is a decision, not something to do.
var decidesRE = regexp.MustCompile(`(?i)decisi|decide|choose|choice|which|approv| or |your call|chốt|quyết|duyệt|chọn| hay `)

func (p *point) kind() avenv1.BoardItemKind {
	switch {
	case p.why == "question":
		return avenv1.BoardItemKind_BOARD_ITEM_KIND_QUESTION
	case p.why == "deferred":
		return avenv1.BoardItemKind_BOARD_ITEM_KIND_FOLLOW_UP
	case decidesRE.MatchString(p.title):
		return avenv1.BoardItemKind_BOARD_ITEM_KIND_DECISION
	}
	return avenv1.BoardItemKind_BOARD_ITEM_KIND_ACTION
}

// boardContext is what a prompt gets when its chat has open items.
func (s *Service) boardContext(ctx context.Context, agentID string) string {
	if s.board == nil {
		return ""
	}
	ctx, cancel := context.WithTimeout(ctx, boardHookTimeout)
	defer cancel()
	a, err := s.Get(ctx, agentID)
	if err != nil || a.GetKind() != KindClaudeCode || !s.boardAllowed(ctx) {
		return ""
	}
	own, err := s.board.OpenItems(ctx, a)
	if err != nil || len(own) == 0 {
		return ""
	}
	return `Open on the user's board from this chat: ` + listItems(own) + `. Close the ones this turn settles with aven board close <id> --resolution "<what was decided or done>"; leave the rest.`
}

// listItems is `itm_1 "Keep the old API?"; itm_2 "Try the build"`, cut to
// maxListed items with their titles on one line.
func listItems(items []*avenv1.BoardItem) string {
	var parts []string
	for i, it := range items {
		if i == maxListed {
			parts = append(parts, fmt.Sprintf("and %d more (aven board list)", len(items)-i))
			break
		}
		title := strings.Join(strings.Fields(it.GetTitle()), " ")
		if utf8.RuneCountInString(title) > maxListedTitle {
			title = strings.TrimSpace(string([]rune(title)[:maxListedTitle-1])) + "…"
		}
		parts = append(parts, fmt.Sprintf("%s %q", it.GetId(), title))
	}
	return strings.Join(parts, "; ")
}

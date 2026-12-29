package board

import (
	"context"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Dismissing: the user does not need the item. It closes, and an agent that
// waits for it is told to go on alone, like an answer (answer.go). What was
// dismissed is remembered by agent and title (board_dismissed), also once
// the item left Done, so the same point does not come back.

// DismissedText is what a waiting agent gets as the answer.
const DismissedText = "The user dismissed this: decide yourself and say what you chose."

// dismissedAs is the item's resolution, for clients from before dismissed.
const dismissedAs = "Dismissed"

// dismissHold is how long the agent is not told yet, so that Undo in the
// app's toast (shown for as long) comes before it.
const dismissHold = 12 * time.Second

// waitingAgent is the agent that waits for the user on it; empty when none
// does, or when it has its answer.
func waitingAgent(it *avenv1.BoardItem) string {
	switch {
	case it.GetAnswer() != "" && it.GetAnswerSent():
		return ""
	case it.GetBlocksAgentId() != "":
		return it.GetBlocksAgentId()
	case it.GetSource().GetFromReply() && it.GetKind() != avenv1.BoardItemKind_BOARD_ITEM_KIND_FOLLOW_UP:
		return it.GetSource().GetAgentId()
	}
	return ""
}

// Dismiss answers dismiss_board_item. Only the user dismisses. Dismissing a
// closed item changes nothing.
func (s *Service) Dismiss(ctx context.Context, c Caller, id string) (*avenv1.BoardItem, error) {
	if !c.user() {
		return nil, rpc.PermissionDenied("only the user dismisses board items; when item %s no longer matters, close it with aven board close %s --resolution", id, id)
	}
	it, err := s.item(ctx, id)
	if err != nil {
		return nil, err
	}
	// Looked up without mu, like every call to the agents.
	labels := map[string]string{}
	for _, x := range append(s.mergedInto(ctx, it), it) {
		if a := waitingAgent(x); a != "" && labels[a] == "" && s.running(ctx, a) != nil {
			labels[a] = s.agentLabel(ctx, a)
		}
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if it, err = s.item(ctx, id); err != nil {
		return nil, err
	}
	if it.GetClosedAtUnixMs() > 0 {
		return it, nil
	}
	// Each agent hears it once.
	tell := func(x *avenv1.BoardItem) bool {
		a := waitingAgent(x)
		label := labels[a]
		if label == "" {
			return false
		}
		delete(labels, a)
		x.Answer, x.AnsweredAtUnixMs, x.AnswerSent = DismissedText, s.nowMs(), false
		x.AnswerToAgentId, x.AnswerToLabel = a, label
		return true
	}
	if err := s.rememberDismissed(ctx, it); err != nil {
		return nil, err
	}
	if !tell(it) {
		if !it.GetAnswerSent() {
			clearAnswer(it) // one that was not sent yet is taken back
		}
		it.AnswerToAgentId, it.AnswerToLabel = "", ""
	}
	it.Dismissed = true
	if err := s.close(ctx, it, avenv1.BoardClosedBy_BOARD_CLOSED_BY_USER, "", dismissedAs); err != nil {
		return nil, err
	}
	for _, m := range s.mergedInto(ctx, it) {
		if err := s.rememberDismissed(ctx, m); err != nil {
			return nil, err
		}
		if tell(m) {
			if err := s.save(ctx, m); err != nil {
				return nil, err
			}
		}
	}
	return it, nil
}

// mergedInto are the items merged into it that are still in Done.
func (s *Service) mergedInto(ctx context.Context, it *avenv1.BoardItem) []*avenv1.BoardItem {
	var out []*avenv1.BoardItem
	for _, m := range it.GetMerged() {
		if x, err := s.item(ctx, m.GetItemId()); err == nil && x.GetMergedInto() != "" {
			out = append(out, x)
		}
	}
	return out
}

func clearAnswer(it *avenv1.BoardItem) {
	it.Answer, it.AnsweredAtUnixMs, it.AnswerSent, it.AnswerToAgentId, it.AnswerToLabel = "", 0, false, "", ""
}

// undismiss forgets that it was dismissed; the caller reopens and saves it.
func (s *Service) undismiss(ctx context.Context, it *avenv1.BoardItem) error {
	forget := func(id string) error {
		_, err := s.db.ExecContext(ctx, `DELETE FROM board_dismissed WHERE item_id = ?`, id)
		return err
	}
	if err := forget(it.GetId()); err != nil || !it.GetDismissed() {
		return err
	}
	it.Dismissed = false
	for _, m := range s.mergedInto(ctx, it) {
		if err := forget(m.GetId()); err != nil {
			return err
		}
		if m.GetAnswer() == DismissedText {
			clearAnswer(m)
			if err := s.save(ctx, m); err != nil {
				return err
			}
		}
	}
	return nil
}

// ---- what was dismissed

// pointKey is the point of a title: agents repeat one with or without its
// question mark.
func pointKey(title string) string {
	return strings.ToLower(strings.TrimRight(title, " ?!.:…"))
}

// asker is the chat an item came from: an agent's id or a terminal's.
func asker(agentID, sessionID string) string {
	if agentID != "" {
		return agentID
	}
	return sessionID
}

func (s *Service) rememberDismissed(ctx context.Context, it *avenv1.BoardItem) error {
	from := asker(it.GetSource().GetAgentId(), it.GetSource().GetSessionId())
	if from == "" {
		return nil
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO board_dismissed(asker, point, item_id) VALUES(?, ?, ?)
		ON CONFLICT(asker, point) DO UPDATE SET item_id = excluded.item_id`, from, pointKey(it.GetTitle()), it.GetId())
	return err
}

// wasDismissed: the user dismissed this point from the caller's chat.
func (s *Service) wasDismissed(ctx context.Context, c Caller, title string) bool {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM board_dismissed WHERE asker = ? AND point = ?`, asker(c.AgentID, c.SessionID), pointKey(title)).Scan(&n)
	return err == nil && n > 0
}

func (s *Service) forgetDismissed(ctx context.Context, agentID string) {
	_, err := s.db.ExecContext(ctx, `DELETE FROM board_dismissed WHERE asker = ?`, agentID)
	s.logErr("forgetting what was dismissed", err)
}

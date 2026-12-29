package board

import (
	"context"
	"fmt"
	"slices"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Two items for one point: agents mark the second with duplicate_of, the
// user merges them (or keeps both, clearing the hint). The merged item
// closes and its source goes along with the one that stays, so its chat
// gets the answer and may close that item too. Moving the merged item out
// of Done undoes it.

// original follows id to the item a duplicate of it should name: what it
// was merged into, or what it is itself an open duplicate of.
func (s *Service) original(ctx context.Context, id string) (*avenv1.BoardItem, error) {
	seen := map[string]bool{}
	for {
		it, err := s.item(ctx, id)
		if err != nil {
			return nil, err
		}
		seen[id] = true
		next := it.GetMergedInto()
		if next == "" && it.GetClosedAtUnixMs() == 0 {
			next = it.GetDuplicateOf()
		}
		if next == "" || seen[next] {
			return it, nil
		}
		if _, err := s.item(ctx, next); err != nil {
			return it, nil // deleted since
		}
		id = next
	}
}

// Merge answers merge_board_item.
func (s *Service) Merge(ctx context.Context, id string) (*avenv1.BoardItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	it, err := s.item(ctx, id)
	if err != nil {
		return nil, err
	}
	if it.GetDuplicateOf() == "" {
		return nil, rpc.FailedPrecondition("the item is marked as no other's duplicate")
	}
	into, err := s.item(ctx, it.GetDuplicateOf())
	if err != nil {
		return nil, err
	}
	if it.GetClosedAtUnixMs() > 0 || into.GetClosedAtUnixMs() > 0 {
		return nil, rpc.FailedPrecondition("one of the two items is already closed")
	}
	if it.GetProjectId() != into.GetProjectId() {
		return nil, rpc.FailedPrecondition("the two items are on different boards")
	}
	m := &avenv1.BoardMerged{ItemId: it.GetId(), Title: it.GetTitle(), Source: it.GetSource()}
	if into.GetBlocks() == "" && it.GetBlocks() != "" {
		into.Blocks, into.BlocksAgentId, m.GaveBlocks = it.GetBlocks(), it.GetBlocksAgentId(), true
	}
	into.Merged = append(append(into.Merged, m), it.GetMerged()...)
	it.MergedInto = into.GetId()
	if err := s.close(ctx, it, avenv1.BoardClosedBy_BOARD_CLOSED_BY_USER, "", fmt.Sprintf("Merged into “%s”", into.GetTitle())); err != nil {
		return nil, err
	}
	return into, s.save(ctx, into)
}

// unmerge takes it back out of the item it was merged into; the caller
// reopens and saves it.
func (s *Service) unmerge(ctx context.Context, it *avenv1.BoardItem) error {
	id := it.GetMergedInto()
	if id == "" {
		return nil
	}
	it.MergedInto = ""
	into, err := s.item(ctx, id)
	if err != nil {
		return nil // deleted since
	}
	own := func(m *avenv1.BoardMerged) bool {
		return m.GetItemId() == it.GetId() ||
			slices.ContainsFunc(it.GetMerged(), func(o *avenv1.BoardMerged) bool { return o.GetItemId() == m.GetItemId() })
	}
	for _, m := range into.GetMerged() {
		if m.GetItemId() == it.GetId() && m.GetGaveBlocks() && into.GetBlocks() == it.GetBlocks() {
			into.Blocks, into.BlocksAgentId = "", ""
		}
	}
	into.Merged = slices.DeleteFunc(into.Merged, own)
	return s.save(ctx, into)
}

// answerMerged passes the user's answer to the chats whose items were
// merged into it, besides the agent who gets it anyway.
func (s *Service) answerMerged(ctx context.Context, it *avenv1.BoardItem, answer, besides string) {
	told := map[string]bool{besides: true, "": true}
	var ids []string
	for _, m := range it.GetMerged() {
		to := m.GetSource().GetAgentId()
		if told[to] || s.running(ctx, to) == nil {
			continue
		}
		told[to] = true
		label := s.agentLabel(ctx, to)
		s.mu.Lock()
		dup, err := s.item(ctx, m.GetItemId())
		if err == nil && dup.GetMergedInto() != "" {
			dup.Answer, dup.AnsweredAtUnixMs, dup.AnswerSent = answer, s.nowMs(), false
			dup.AnswerToAgentId, dup.AnswerToLabel = to, label
			if err = s.save(ctx, dup); err == nil {
				ids = append(ids, dup.GetId())
			}
		}
		s.mu.Unlock()
	}
	for _, id := range ids {
		s.deliver(ctx, id)
	}
}

// awaitsSending: it holds an answer that its agent has not got yet.
func awaitsSending(it *avenv1.BoardItem) bool {
	return it.GetAnswer() != "" && !it.GetAnswerSent() && it.GetAnswerToAgentId() != "" &&
		(it.GetClosedAtUnixMs() == 0 || it.GetMergedInto() != "" || it.GetDismissed())
}

// OpenItems are the open items agent a may close itself, oldest first
// (agents.Board).
func (s *Service) OpenItems(ctx context.Context, a *avenv1.Agent) ([]*avenv1.BoardItem, error) {
	open, err := s.query(ctx, `WHERE closed_at = 0 ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	c := Caller{AgentID: a.GetId(), SessionID: a.GetSessionId()}
	return slices.DeleteFunc(open, func(it *avenv1.BoardItem) bool {
		return !c.asked(it) && it.GetHandedToAgentId() != a.GetId()
	}), nil
}

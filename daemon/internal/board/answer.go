package board

import (
	"context"
	"fmt"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Text typed into an agent's chat: the user's answer to its item, and an
// item handed to an agent.

// running is the agent when it has a terminal that takes messages, now or
// once it has started; nil when it ended.
func (s *Service) running(ctx context.Context, id string) *avenv1.Agent {
	if id == "" {
		return nil
	}
	a, err := s.opts.Agents.Get(ctx, id)
	if err != nil || a.GetKind() == agents.KindShell {
		return nil
	}
	switch a.GetStatus() {
	case avenv1.AgentStatus_AGENT_STATUS_DONE, avenv1.AgentStatus_AGENT_STATUS_ERROR:
		return nil
	}
	return a
}

// busy says why nothing may be typed into the agent now: Enter would
// answer the prompt it shows or submit the user's draft. Empty when it can
// take a message; Claude Code queues one that arrives while it works.
func (s *Service) busy(a *avenv1.Agent) string {
	switch a.GetStatus() {
	case avenv1.AgentStatus_AGENT_STATUS_IDLE, avenv1.AgentStatus_AGENT_STATUS_WORKING:
	case avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT:
		return "it is waiting for an answer in its chat"
	default:
		return "it is starting"
	}
	at, draft, err := s.opts.Terminals.UserInput(a.GetSessionId())
	switch {
	case err != nil:
		return ""
	case draft:
		return "its input line holds an unsent message"
	case !at.IsZero() && time.Since(at) < s.opts.TypingQuiet:
		return "you are typing there"
	}
	return ""
}

// Answer sends the user's answer to the agent that asked, at once or as
// soon as it can take a message; the item stays open until the agent closes
// it. With no running agent the answer becomes the resolution and the item
// closes. An agent may answer for agents it started.
func (s *Service) Answer(ctx context.Context, c Caller, r *avenv1.AnswerBoardItemRequest) (*avenv1.BoardItem, error) {
	ans, err := text(r.GetText(), "the answer")
	if err != nil {
		return nil, err
	}
	if ans == "" {
		return nil, rpc.InvalidArgument("the answer is empty")
	}
	it, err := s.item(ctx, r.GetItemId())
	if err != nil {
		return nil, err
	}
	if !c.user() && !c.ofChild(it) {
		return nil, rpc.PermissionDenied("item %s is for the user to answer; when they answered in your chat, close it with aven board close %s --resolution", it.GetId(), it.GetId())
	}
	if it.GetClosedAtUnixMs() > 0 {
		return nil, rpc.FailedPrecondition("the item is already closed")
	}
	var to *avenv1.Agent
	for _, id := range []string{it.GetSource().GetAgentId(), it.GetBlocksAgentId(), it.GetHandedToAgentId()} {
		if to = s.running(ctx, id); to != nil {
			break
		}
	}
	if to == nil {
		closed, err := s.Close(ctx, c, &avenv1.CloseBoardItemRequest{ItemId: it.GetId(), Resolution: ans})
		if err == nil {
			s.answerMerged(ctx, it, ans, "")
		}
		return closed, err
	}
	label := s.agentLabel(ctx, to.GetId())

	s.mu.Lock()
	it, err = s.item(ctx, r.GetItemId())
	if err == nil && it.GetClosedAtUnixMs() > 0 {
		err = rpc.FailedPrecondition("the item is already closed")
	}
	if err == nil {
		it.Answer, it.AnsweredAtUnixMs, it.AnswerSent = ans, s.nowMs(), false
		it.AnswerToAgentId, it.AnswerToLabel = to.GetId(), label
		err = s.save(ctx, it)
	}
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	s.deliver(ctx, it.GetId())
	s.answerMerged(ctx, it, ans, to.GetId())
	return s.item(ctx, it.GetId())
}

// AnswerText is what the asking agent gets.
func AnswerText(it *avenv1.BoardItem) string {
	if it.GetMergedInto() != "" {
		return fmt.Sprintf("Answer from the board to %q (%s, merged into %s; it needs no closing):\n%s", it.GetTitle(), it.GetId(), it.GetMergedInto(), it.GetAnswer())
	}
	if it.GetDismissed() {
		return fmt.Sprintf("Answer from the board to %q (%s; it needs no closing):\n%s", it.GetTitle(), it.GetId(), it.GetAnswer())
	}
	return fmt.Sprintf("Answer from the board to %q (%s):\n%s\n\nOnce handled, run: aven board close %s", it.GetTitle(), it.GetId(), it.GetAnswer(), it.GetId())
}

// deliver types a waiting answer into its agent's chat when the agent can
// take it. An agent that ended meanwhile leaves the answer as the item's
// resolution.
func (s *Service) deliver(ctx context.Context, id string) {
	s.sendMu.Lock()
	defer s.sendMu.Unlock()
	it, err := s.item(ctx, id)
	if err != nil || !awaitsSending(it) {
		return
	}
	if it.GetAnswer() == DismissedText && s.nowMs()-it.GetAnsweredAtUnixMs() < dismissHold.Milliseconds() {
		return // the user may still undo it
	}
	a := s.running(ctx, it.GetAnswerToAgentId())
	if a == nil && it.GetClosedAtUnixMs() > 0 {
		s.mu.Lock()
		delete(s.waiting, id)
		s.mu.Unlock()
		return
	}
	if a == nil {
		_, _ = s.Close(ctx, Caller{}, &avenv1.CloseBoardItemRequest{ItemId: id})
		return
	}
	if s.busy(a) != "" {
		return
	}
	if err := s.opts.Chat.Send(ctx, a.GetId(), AnswerText(it), nil); err != nil {
		s.opts.Log.Warn("board answer not sent", "item", id, "agent", a.GetId(), "err", err)
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	sent := it.GetAnsweredAtUnixMs()
	if it, err = s.item(ctx, id); err != nil || it.GetAnsweredAtUnixMs() != sent {
		return // deleted, or answered again meanwhile
	}
	it.AnswerSent = true
	if err := s.save(ctx, it); err != nil {
		s.opts.Log.Warn("board answer", "item", id, "err", err)
	}
}

// deliverWaiting tries every waiting answer (of one agent when agentID is
// set).
func (s *Service) deliverWaiting(ctx context.Context, agentID string) {
	s.mu.Lock()
	var list []string
	for id := range s.waiting {
		list = append(list, id)
	}
	s.mu.Unlock()
	for _, id := range list {
		if agentID != "" {
			if it, err := s.item(ctx, id); err != nil || it.GetAnswerToAgentId() != agentID {
				continue
			}
		}
		s.deliver(ctx, id)
	}
}

// HandOffText is what an agent gets with an item handed to it.
func HandOffText(it *avenv1.BoardItem) string {
	var b strings.Builder
	fmt.Fprintf(&b, "Handed to you from the board (%s): %s\n", it.GetId(), it.GetTitle())
	if it.GetBody() != "" {
		fmt.Fprintf(&b, "\n%s\n", it.GetBody())
	}
	if u := it.GetSource().GetUrl(); u != "" {
		fmt.Fprintf(&b, "\nLink: %s\n", u)
	}
	fmt.Fprintf(&b, "\nWhen it is done, run: aven board close %s --resolution \"<what was done>\"", it.GetId())
	return b.String()
}

// HandOff sends an item to a running agent, or starts a Claude Code agent
// on it in a new worktree of its project.
func (s *Service) HandOff(ctx context.Context, r *avenv1.HandOffBoardItemRequest) (*avenv1.BoardItem, error) {
	it, err := s.item(ctx, r.GetItemId())
	if err != nil {
		return nil, err
	}
	if it.GetClosedAtUnixMs() > 0 {
		return nil, rpc.FailedPrecondition("the item is already closed")
	}
	to := r.GetAgentId()
	if to != "" {
		a := s.running(ctx, to)
		if a == nil {
			return nil, rpc.FailedPrecondition("that agent has ended")
		}
		if why := s.busy(a); why != "" {
			return nil, rpc.FailedPrecondition("%s cannot take a message now: %s", s.agentLabel(ctx, to), why)
		}
		if err := s.opts.Chat.Send(ctx, to, HandOffText(it), nil); err != nil {
			return nil, err
		}
	} else if to, err = s.startWorker(ctx, it); err != nil {
		return nil, err
	}
	label := s.agentLabel(ctx, to)
	s.mu.Lock()
	defer s.mu.Unlock()
	if it, err = s.item(ctx, r.GetItemId()); err != nil {
		return nil, err
	}
	it.HandedToAgentId, it.HandedToLabel = to, label
	return it, s.save(ctx, it)
}

func (s *Service) startWorker(ctx context.Context, it *avenv1.BoardItem) (string, error) {
	if it.GetProjectId() == "" {
		return "", rpc.FailedPrecondition("the item has no project to start a worker in; send it to a chat instead")
	}
	wt, err := s.opts.Projects.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{
		ProjectId: it.GetProjectId(), Name: ids.Slug(it.GetTitle(), "item") + "-" + ids.Suffix(), RunSetup: true,
	})
	if err != nil {
		return "", err
	}
	a, err := s.opts.Agents.Start(ctx, &avenv1.StartAgentRequest{WorktreeId: wt.GetId(), Kind: agents.KindClaudeCode, Name: it.GetTitle(), Prompt: HandOffText(it)})
	if err != nil {
		// Nothing ran in it yet: do not leave an empty worktree behind.
		_ = s.opts.Projects.RemoveWorktree(context.WithoutCancel(ctx), &avenv1.RemoveWorktreeRequest{WorktreeId: wt.GetId(), Force: true, DeleteBranch: true})
		return "", err
	}
	return a.GetId(), nil
}

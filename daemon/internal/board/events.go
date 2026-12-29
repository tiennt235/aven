package board

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"slices"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ids"
)

// Items GitHub events add and close: a pull request of a worktree's branch
// that is ready for the user's review, and failing checks on the user's
// own. The daemon watches no releases, so draft releases add none.

// retryEvery is how often waiting answers are tried besides agent changes:
// a draft sent or typing that stopped is no event.
const retryEvery = 5 * time.Second

// Start follows GitHub, project and agent changes until ctx is done. It
// subscribes before it returns, so a poll started after it is not missed.
func (s *Service) Start(ctx context.Context) {
	evs := s.bus.Subscribe(ctx)
	go s.run(ctx, evs)
}

func (s *Service) run(ctx context.Context, evs <-chan *avenv1.Event) {
	s.dropGone(ctx)
	tick := time.NewTicker(retryEvery)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			s.deliverWaiting(ctx, "")
			s.FilePoints(ctx)
		case e, ok := <-evs:
			if !ok {
				if ctx.Err() != nil {
					return
				}
				// Fell behind: subscribe again and catch up.
				evs = s.bus.Subscribe(ctx)
				s.dropGone(ctx)
				for _, w := range s.opts.GitHub.ListPullRequests(ctx, "") {
					s.pullRequest(ctx, w)
				}
				continue
			}
			switch k := e.GetKind().(type) {
			case *avenv1.Event_PullRequestUpserted:
				s.pullRequest(ctx, k.PullRequestUpserted)
			case *avenv1.Event_WorktreeRemoved:
				s.settleWorktree(ctx, k.WorktreeRemoved, nil, "worktree removed, no longer watched")
			case *avenv1.Event_ProjectRemoved:
				s.logErr("forgetting a project's board", s.forgetProject(ctx, k.ProjectRemoved))
			case *avenv1.Event_AgentUpserted:
				s.deliverWaiting(ctx, k.AgentUpserted.GetId())
			case *avenv1.Event_AgentRemoved:
				s.deliverWaiting(ctx, k.AgentRemoved)
				s.forgetDismissed(ctx, k.AgentRemoved)
			}
		}
	}
}

func (s *Service) logErr(what string, err error) {
	if err != nil {
		s.opts.Log.Warn(what, "err", err)
	}
}

// dropGone settles what changed while no one was listening: boards of
// removed projects and events of removed worktrees.
func (s *Service) dropGone(ctx context.Context) {
	projects, err := s.opts.Projects.ListProjects(ctx)
	if err != nil {
		return
	}
	wts, err := s.opts.Projects.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{})
	if err != nil {
		return
	}
	for _, p := range s.strings(ctx, `SELECT project_id FROM board_items UNION SELECT project_id FROM board_columns`) {
		if p != "" && !slices.ContainsFunc(projects, func(x *avenv1.Project) bool { return x.GetId() == p }) {
			s.logErr("forgetting a project's board", s.forgetProject(ctx, p))
		}
	}
	for _, id := range s.strings(ctx, `SELECT DISTINCT worktree_id FROM board_events`) {
		if !slices.ContainsFunc(wts, func(x *avenv1.Worktree) bool { return x.GetId() == id }) {
			s.settleWorktree(ctx, id, nil, "worktree removed, no longer watched")
		}
	}
}

func (s *Service) strings(ctx context.Context, q string, args ...any) []string {
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var v string
		if rows.Scan(&v) == nil {
			out = append(out, v)
		}
	}
	return out
}

func reviewKey(repo string, n int32) string { return fmt.Sprintf("review:%s#%d", repo, n) }
func checksKey(repo string, n int32) string { return fmt.Sprintf("checks:%s#%d", repo, n) }

// pullRequest brings the items of one worktree's pull request in step with
// its state.
func (s *Service) pullRequest(ctx context.Context, w *avenv1.WorktreePullRequest) {
	if w.GetError() != "" {
		return // GitHub was not reached: nothing is known to have changed
	}
	pr := w.GetPullRequest()
	if pr == nil {
		s.settleWorktree(ctx, w.GetWorktreeId(), nil, "no longer watched")
		return
	}
	review, checks := reviewKey(w.GetRepo(), pr.GetNumber()), checksKey(w.GetRepo(), pr.GetNumber())
	// Of another pull request: the worktree switched branches.
	s.settleWorktree(ctx, w.GetWorktreeId(), []string{review, checks}, "no longer watched")

	switch {
	case pr.GetState() == avenv1.PullRequestState_PULL_REQUEST_STATE_MERGED:
		s.settle(ctx, review, "merged")
		s.settle(ctx, checks, "merged")
		return
	case pr.GetState() != avenv1.PullRequestState_PULL_REQUEST_STATE_OPEN:
		s.settle(ctx, review, "closed")
		s.settle(ctx, checks, "closed")
		return
	}

	failing, pending := pr.GetChecksFailed() > 0, pr.GetChecksPending() > 0
	switch {
	case pr.GetIsDraft():
		s.settle(ctx, review, "back to draft")
	case pr.GetReviewDecision() == avenv1.ReviewDecision_REVIEW_DECISION_CHANGES_REQUESTED:
		s.settle(ctx, review, "changes requested")
	case !failing && !pending:
		s.raise(ctx, review, w, avenv1.BoardSourceKind_BOARD_SOURCE_KIND_PULL_REQUEST, "Review")
	}
	// Otherwise the item stays as it is while checks run or fail.
	switch {
	case failing:
		if s.mine(ctx, checks, pr.GetAuthor()) {
			s.raise(ctx, checks, w, avenv1.BoardSourceKind_BOARD_SOURCE_KIND_CI_RUN, "Checks fail on")
		}
	case !pending:
		s.settle(ctx, checks, "checks passed")
	}
}

// mine: the pull request is the user's (one of gh's accounts); also when
// the accounts are not known, since it is on a branch in their worktree.
func (s *Service) mine(ctx context.Context, key, author string) bool {
	if s.raised(ctx, key) != "" {
		return true // known already; asking gh again starts a process
	}
	logins := s.opts.GitHub.Status(ctx).GetLogins()
	return len(logins) == 0 || author == "" || slices.Contains(logins, author)
}

// raised is the worktree an event was raised for; empty when it does not
// hold.
func (s *Service) raised(ctx context.Context, key string) string {
	var wt string
	if err := s.db.QueryRowContext(ctx, `SELECT worktree_id FROM board_events WHERE key = ?`, key).Scan(&wt); err != nil {
		return ""
	}
	return wt
}

// raise adds the event's item once for as long as the event holds.
func (s *Service) raise(ctx context.Context, key string, w *avenv1.WorktreePullRequest, kind avenv1.BoardSourceKind, verb string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.raised(ctx, key) != "" {
		return
	}
	pr := w.GetPullRequest()
	label := fmt.Sprintf("PR #%d", pr.GetNumber())
	it := &avenv1.BoardItem{
		Id: ids.New("itm"), ProjectId: w.GetProjectId(), Kind: avenv1.BoardItemKind_BOARD_ITEM_KIND_ACTION,
		Title: cut(fmt.Sprintf("%s %s: %s", verb, label, pr.GetTitle()), maxTitle), Priority: avenv1.BoardPriority_BOARD_PRIORITY_P2,
		Source:          &avenv1.BoardSource{Kind: kind, Label: label, WorktreeId: w.GetWorktreeId(), Url: pr.GetUrl()},
		CreatedAtUnixMs: s.nowMs(),
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO board_events(key, worktree_id, item_id) VALUES(?, ?, ?)`, key, w.GetWorktreeId(), it.Id); err != nil {
		s.logErr("board event", err)
		return
	}
	s.logErr("board event", s.save(ctx, it))
}

// settle ends an event: its item closes itself.
func (s *Service) settle(ctx context.Context, key, why string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT item_id FROM board_events WHERE key = ?`, key).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return
	}
	if err == nil {
		_, err = s.db.ExecContext(ctx, `DELETE FROM board_events WHERE key = ?`, key)
	}
	if err != nil {
		s.logErr("board event", err)
		return
	}
	if it, err := s.item(ctx, id); err == nil && it.GetClosedAtUnixMs() == 0 {
		s.logErr("board event", s.close(ctx, it, avenv1.BoardClosedBy_BOARD_CLOSED_BY_EVENT, "", why))
	}
}

// settleWorktree ends a worktree's events except those in keep.
func (s *Service) settleWorktree(ctx context.Context, worktreeID string, keep []string, why string) {
	for _, key := range s.strings(ctx, `SELECT key FROM board_events WHERE worktree_id = ?`, worktreeID) {
		if !slices.Contains(keep, key) {
			s.settle(ctx, key, why)
		}
	}
}

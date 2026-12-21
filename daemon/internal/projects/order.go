package projects

import (
	"context"
	"database/sql"
	"errors"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// The user's sidebar order: Project.sort_order and Worktree.sort_order,
// kept in the database so every client of this machine (desktop, phone)
// draws the same order. 0 means never placed; the app puts those after the
// placed ones, in its default order.

// ReorderProjects gives req.project_ids[i] sort_order i+1.
func (s *Service) ReorderProjects(ctx context.Context, req *avenv1.ReorderProjectsRequest) error {
	ids := req.GetProjectIds()
	if err := distinct(ids, "project"); err != nil {
		return err
	}
	s.mu.Lock()
	changed, err := s.reorder(ctx, ids, `SELECT sort_order FROM projects WHERE id = ?`, `UPDATE projects SET sort_order = ? WHERE id = ?`,
		func(id string) error { return rpc.NotFound("project %q not found", id) }, nil)
	s.mu.Unlock()
	if err != nil {
		return err
	}
	for _, id := range changed {
		p, err := s.project(ctx, id)
		if err != nil {
			continue // removed meanwhile
		}
		s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_ProjectUpserted{ProjectUpserted: p}})
	}
	return nil
}

// ReorderWorktrees gives req.worktree_ids[i] sort_order i+1, all within
// req.project_id.
func (s *Service) ReorderWorktrees(ctx context.Context, req *avenv1.ReorderWorktreesRequest) error {
	ids := req.GetWorktreeIds()
	if err := distinct(ids, "worktree"); err != nil {
		return err
	}
	p, err := s.project(ctx, req.GetProjectId())
	if err != nil {
		return err
	}
	s.mu.Lock()
	changed, err := s.reorder(ctx, ids, `SELECT sort_order FROM worktrees WHERE id = ?`, `UPDATE worktrees SET sort_order = ? WHERE id = ?`,
		func(id string) error { return rpc.NotFound("worktree %q not found", id) },
		func(tx *sql.Tx, id string) error {
			var pid string
			if err := tx.QueryRowContext(ctx, `SELECT project_id FROM worktrees WHERE id = ?`, id).Scan(&pid); err != nil {
				return err
			}
			if pid != p.Id {
				return rpc.InvalidArgument("worktree %q is not in project %q", id, p.Id)
			}
			return nil
		})
	s.mu.Unlock()
	if err != nil || len(changed) == 0 {
		return err
	}
	list, err := s.worktrees(ctx, p)
	if err != nil {
		return nil // stored; the next list shows it
	}
	want := map[string]bool{}
	for _, id := range changed {
		want[id] = true
	}
	var pub []*avenv1.Worktree
	for _, wt := range list {
		if want[wt.Id] {
			pub = append(pub, wt)
		}
	}
	if err := s.fillState(ctx, pub); err != nil {
		return nil
	}
	for _, wt := range pub {
		s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_WorktreeUpserted{WorktreeUpserted: wt}})
	}
	return nil
}

// distinct refuses an empty id or one listed twice.
func distinct(ids []string, what string) error {
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		if id == "" {
			return rpc.InvalidArgument("empty %s id", what)
		}
		if seen[id] {
			return rpc.InvalidArgument("%s %q is listed twice", what, id)
		}
		seen[id] = true
	}
	return nil
}

// reorder sets ids[i]'s sort_order to i+1 in one transaction, after check
// (when set) accepts each id, and returns the ids whose value changed.
func (s *Service) reorder(ctx context.Context, ids []string, get, set string, missing func(string) error, check func(*sql.Tx, string) error) ([]string, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback() //nolint:errcheck // after Commit it is a no-op
	var changed []string
	for i, id := range ids {
		var cur int64
		if err := tx.QueryRowContext(ctx, get, id).Scan(&cur); errors.Is(err, sql.ErrNoRows) {
			return nil, missing(id)
		} else if err != nil {
			return nil, err
		}
		if check != nil {
			if err := check(tx, id); err != nil {
				return nil, err
			}
		}
		pos := int64(i + 1)
		if cur == pos {
			continue
		}
		if _, err := tx.ExecContext(ctx, set, pos, id); err != nil {
			return nil, err
		}
		changed = append(changed, id)
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return changed, nil
}

package board

import (
	"context"
	"database/sql"
	"strings"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Points Claude Code replies leave the user (agents/boardhooks.go). Most are
// answered in the chat within minutes, so one is only noted at first; it
// becomes an item when the user has not written there for
// Options.PointsAfter. They are kept in the database, so a restart loses
// none.

const (
	// replyWithin: how many of the chat's newest messages are searched for
	// the reply a point is from; automatic turns may have followed it.
	replyWithin = 200
	replyStart  = 200 // bytes of the reply kept to find it by
)

// NotePoint keeps the point an agent's reply left (agents.Board). A point already
// noted since the user last wrote is replaced but keeps its time: replies to
// automatic prompts must not put it off.
func (s *Service) NotePoint(ctx context.Context, agentID string, item *avenv1.AddBoardItemRequest, reply string) {
	b, err := proto.Marshal(item)
	if err != nil {
		s.logErr("noting a point", err)
		return
	}
	reply = strings.TrimSpace(reply)
	if len(reply) > replyStart {
		reply = strings.ToValidUTF8(reply[:replyStart], "")
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO board_points(agent_id, at, item, reply) VALUES(?, ?, ?, ?)
		ON CONFLICT(agent_id) DO UPDATE SET item = excluded.item, reply = excluded.reply`, agentID, s.nowMs(), b, reply)
	s.logErr("noting a point", err)
}

// DropPoint forgets the agent's noted point (agents.Board).
func (s *Service) DropPoint(ctx context.Context, agentID string) {
	_, err := s.db.ExecContext(ctx, `DELETE FROM board_points WHERE agent_id = ?`, agentID)
	s.logErr("dropping a point", err)
}

// FilePoints files the points that waited long enough. Start calls it every
// few seconds.
func (s *Service) FilePoints(ctx context.Context) {
	if s.opts.PointsAfter == nil {
		return
	}
	after, on := s.opts.PointsAfter(ctx)
	if ctx.Err() != nil {
		return
	}
	if !on {
		_, err := s.db.ExecContext(ctx, `DELETE FROM board_points`)
		s.logErr("dropping points", err)
		return
	}
	for _, id := range s.strings(ctx, `SELECT agent_id FROM board_points WHERE at <= ? ORDER BY at`, s.nowMs()-after.Milliseconds()) {
		err := s.filePoint(ctx, id)
		if ctx.Err() != nil {
			return // kept for the next start
		}
		s.logErr("filing a point from a chat", err)
		// Filed, or it never will be.
		s.DropPoint(ctx, id)
	}
}

func (s *Service) filePoint(ctx context.Context, agentID string) error {
	var b []byte
	var reply string
	err := s.db.QueryRowContext(ctx, `SELECT item, reply FROM board_points WHERE agent_id = ?`, agentID).Scan(&b, &reply)
	if err == sql.ErrNoRows {
		return nil // the user wrote just now
	}
	if err != nil {
		return err
	}
	r := &avenv1.AddBoardItemRequest{}
	if err := proto.Unmarshal(b, r); err != nil {
		return err
	}
	a, err := s.opts.Agents.Get(ctx, agentID)
	if err != nil {
		return nil // removed
	}
	if a.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_DONE && !a.GetEndedByRestart() {
		return nil // the user closed the chat
	}
	if id := a.GetWorktreeId(); id != "" {
		if r.ProjectId, err = s.opts.Projects.ProjectOf(ctx, id); err != nil {
			return err
		}
	}
	c := Caller{AgentID: agentID, SessionID: a.GetSessionId(), WorktreeID: a.GetWorktreeId(), reply: reply}
	if s.wasDismissed(ctx, c, r.GetTitle()) {
		return nil
	}
	_, err = s.Add(ctx, c, r)
	return err
}

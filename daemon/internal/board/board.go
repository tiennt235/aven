// Package board keeps what waits on the user (proto: board.proto): one
// board per project and one for items with no project. Agents add items
// through the `aven` CLI, the user in the app, and GitHub events add and
// close their own (events.go). An answer goes to the asking agent's chat
// (answer.go).
package board

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"math"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

const (
	maxTitle  = 200     // characters
	maxText   = 8 << 10 // bytes of a body, an answer or a resolution
	maxBlocks = 80      // characters
	maxColumn = 40      // characters
	maxLabel  = 40      // characters
	// MaxOpenPerAgent: open items one agent may have, against runaway loops.
	MaxOpenPerAgent  = 50
	maxColumns       = 20
	defaultDoneLimit = 20
	maxDoneLimit     = 500
)

// Agents is what the service needs of agents.Service.
type Agents interface {
	Get(ctx context.Context, id string) (*avenv1.Agent, error)
	Start(ctx context.Context, req *avenv1.StartAgentRequest) (*avenv1.Agent, error)
}

// Projects is what the service needs of projects.Service.
type Projects interface {
	ListProjects(ctx context.Context) ([]*avenv1.Project, error)
	ListWorktrees(ctx context.Context, req *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error)
	ProjectOf(ctx context.Context, worktreeID string) (string, error)
	CreateWorktree(ctx context.Context, req *avenv1.CreateWorktreeRequest) (*avenv1.Worktree, error)
	RemoveWorktree(ctx context.Context, req *avenv1.RemoveWorktreeRequest) error
}

// Terminals is what the service needs of sessions.Manager.
type Terminals interface {
	UserInput(id string) (at time.Time, draft bool, err error)
}

// Chat is what the service needs of chat.Service.
type Chat interface {
	Send(ctx context.Context, agentID, text string, attachments []string) error
	Read(ctx context.Context, agentID string, beforeIndex, limit int) (*avenv1.AgentChat, error)
}

// GitHub is what the service needs of github.Service.
type GitHub interface {
	ListPullRequests(ctx context.Context, projectID string) []*avenv1.WorktreePullRequest
	Status(ctx context.Context) *avenv1.GitHubStatus
}

// Options configure a Service.
type Options struct {
	Agents    Agents
	Projects  Projects
	Terminals Terminals
	Chat      Chat
	GitHub    GitHub
	// TypingQuiet: no answer is typed into a terminal the user typed into
	// this recently; default 10 s.
	TypingQuiet time.Duration
	// PointsAfter is how long a point a reply left waits for the user before
	// it is filed; false: points are not filed. nil: never.
	PointsAfter func(context.Context) (time.Duration, bool)
	Log         *slog.Logger
	Now         func() time.Time
}

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	bus  *events.Bus
	opts Options

	// mu serialises changes and the events that announce them.
	mu sync.Mutex
	// sendMu keeps an answer from being typed twice.
	sendMu sync.Mutex
	// waiting: items whose answer was not sent yet, by id.
	waiting map[string]bool
}

// data is the item as a BoardItem message; the other columns are for
// queries.
var migrations = []string{
	`CREATE TABLE board_items (
		id TEXT PRIMARY KEY,
		project_id TEXT NOT NULL,
		column_id TEXT NOT NULL,
		created_at INTEGER NOT NULL,
		closed_at INTEGER NOT NULL,
		data BLOB NOT NULL
	)`,
	`CREATE INDEX board_items_project ON board_items(project_id, closed_at)`,
	`CREATE TABLE board_columns (
		id TEXT PRIMARY KEY,
		project_id TEXT NOT NULL,
		name TEXT NOT NULL,
		position INTEGER NOT NULL
	)`,
	// Events that hold now (a PR waits for review) and the item each one
	// added. A row outlives an item the user closed or deleted, so the same
	// event does not add it again.
	`CREATE TABLE board_events (
		key TEXT PRIMARY KEY,
		worktree_id TEXT NOT NULL,
		item_id TEXT NOT NULL
	)`,
	// Points replies left the user, one per agent, until the user writes in
	// the chat or is away long enough for the board (points.go). item: an
	// AddBoardItemRequest.
	`CREATE TABLE board_points (
		agent_id TEXT PRIMARY KEY,
		at INTEGER NOT NULL,
		item BLOB NOT NULL,
		reply TEXT NOT NULL
	)`,
	// Points the user dismissed, by the agent (or terminal) that raised them
	// (dismiss.go). A row outlives its item: it goes when the item is
	// reopened or the agent removed.
	`CREATE TABLE board_dismissed (
		asker TEXT NOT NULL,
		point TEXT NOT NULL,
		item_id TEXT NOT NULL,
		PRIMARY KEY (asker, point)
	)`,
}

// New migrates the schema and returns the service. Call Start to follow
// GitHub events and send waiting answers.
func New(ctx context.Context, db *store.DB, bus *events.Bus, opts Options) (*Service, error) {
	if err := db.Migrate(ctx, "board", migrations); err != nil {
		return nil, err
	}
	if opts.Log == nil {
		opts.Log = slog.New(slog.DiscardHandler)
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.TypingQuiet == 0 {
		opts.TypingQuiet = 10 * time.Second
	}
	s := &Service{db: db, bus: bus, opts: opts, waiting: map[string]bool{}}
	// Merged and dismissed items are closed but may still have an answer to pass on.
	all, err := s.query(ctx, ``)
	if err != nil {
		return nil, err
	}
	for _, it := range all {
		if awaitsSending(it) {
			s.waiting[it.GetId()] = true
		}
	}
	return s, nil
}

// Register serves the board calls.
func (s *Service) Register(srv *rpc.Server) {
	item := func(it *avenv1.BoardItem, err error) (*avenv1.ServerFrame, error) {
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_BoardItem{BoardItem: it}}, nil
	}
	board := func(b *avenv1.Board, err error) (*avenv1.ServerFrame, error) {
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Board{Board: b}}, nil
	}
	srv.Unary("list_board", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		l, err := s.List(ctx, f.GetListBoard())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_BoardList{BoardList: l}}, nil
	})
	srv.Unary("add_board_item", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return item(s.Add(ctx, Caller{}, f.GetAddBoardItem()))
	})
	srv.Unary("update_board_item", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return item(s.Update(ctx, f.GetUpdateBoardItem()))
	})
	srv.Unary("close_board_item", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return item(s.Close(ctx, Caller{}, f.GetCloseBoardItem()))
	})
	srv.Unary("dismiss_board_item", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return item(s.Dismiss(ctx, Caller{}, f.GetDismissBoardItem().GetItemId()))
	})
	srv.Unary("merge_board_item", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return item(s.Merge(ctx, f.GetMergeBoardItem().GetItemId()))
	})
	srv.Unary("delete_board_item", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.Delete(ctx, f.GetDeleteBoardItem().GetItemId())
	})
	srv.Unary("answer_board_item", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return item(s.Answer(ctx, Caller{}, f.GetAnswerBoardItem()))
	})
	srv.Unary("hand_off_board_item", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return item(s.HandOff(ctx, f.GetHandOffBoardItem()))
	})
	srv.Unary("save_board_column", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return board(s.SaveColumn(ctx, f.GetSaveBoardColumn()))
	})
	srv.Unary("remove_board_column", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return board(s.RemoveColumn(ctx, f.GetRemoveBoardColumn().GetColumnId()))
	})
	srv.Unary("clear_board_history", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return board(s.ClearHistory(ctx, f.GetClearBoardHistory().GetProjectId()))
	})
}

// Caller is who changes the board. The zero value is the user.
type Caller struct {
	AgentID, SessionID, WorktreeID string
	// Owns reports whether the caller started the agent (or terminal),
	// directly or through its children.
	Owns func(sessionID, agentID string) bool
	// The start of the reply the item is from; empty: the chat's newest
	// message.
	reply string
}

func (c Caller) user() bool { return c.AgentID == "" && c.SessionID == "" }

// asked: the item, or one merged into it, came from the caller's own chat.
func (c Caller) asked(it *avenv1.BoardItem) bool {
	return c.from(it.GetSource()) || slices.ContainsFunc(it.GetMerged(), func(m *avenv1.BoardMerged) bool { return c.from(m.GetSource()) })
}

func (c Caller) from(src *avenv1.BoardSource) bool {
	if src.GetAgentId() != "" {
		return src.GetAgentId() == c.AgentID
	}
	return src.GetSessionId() != "" && src.GetSessionId() == c.SessionID
}

// ofChild: the item came from an agent the caller started.
func (c Caller) ofChild(it *avenv1.BoardItem) bool {
	src := it.GetSource()
	return !c.asked(it) && src.GetKind() == avenv1.BoardSourceKind_BOARD_SOURCE_KIND_AGENT_CHAT &&
		c.Owns != nil && c.Owns(src.GetSessionId(), src.GetAgentId())
}

// ---- reads

func (s *Service) query(ctx context.Context, where string, args ...any) ([]*avenv1.BoardItem, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT data FROM board_items `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*avenv1.BoardItem
	for rows.Next() {
		var b []byte
		if err := rows.Scan(&b); err != nil {
			return nil, err
		}
		it := &avenv1.BoardItem{}
		if err := proto.Unmarshal(b, it); err != nil {
			return nil, err
		}
		out = append(out, it)
	}
	return out, rows.Err()
}

func (s *Service) item(ctx context.Context, id string) (*avenv1.BoardItem, error) {
	list, err := s.query(ctx, `WHERE id = ?`, id)
	if err != nil {
		return nil, err
	}
	if len(list) == 0 {
		return nil, rpc.NotFound("board item %q not found", id)
	}
	return list[0], nil
}

func (s *Service) board(ctx context.Context, projectID string) (*avenv1.Board, error) {
	b := &avenv1.Board{ProjectId: projectID}
	rows, err := s.db.QueryContext(ctx, `SELECT id, name FROM board_columns WHERE project_id = ? ORDER BY position, id`, projectID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		c := &avenv1.BoardColumn{}
		if err := rows.Scan(&c.Id, &c.Name); err != nil {
			return nil, err
		}
		b.Columns = append(b.Columns, c)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	rows.Close() // an in-memory database has one connection
	return b, s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM board_items WHERE project_id = ? AND closed_at > 0`, projectID).Scan(&b.DoneCount)
}

// List answers list_board.
func (s *Service) List(ctx context.Context, r *avenv1.ListBoardRequest) (*avenv1.BoardList, error) {
	limit := int(r.GetDoneLimit())
	if limit == 0 {
		limit = defaultDoneLimit
	}
	limit = min(limit, maxDoneLimit)
	// A list and the events after it must agree.
	s.mu.Lock()
	defer s.mu.Unlock()
	scopes := []string{r.GetProjectId()}
	if r.ProjectId == nil {
		scopes = nil
		rows, err := s.db.QueryContext(ctx, `SELECT project_id FROM board_items UNION SELECT project_id FROM board_columns ORDER BY 1`)
		if err != nil {
			return nil, err
		}
		defer rows.Close()
		for rows.Next() {
			var p string
			if err := rows.Scan(&p); err != nil {
				return nil, err
			}
			scopes = append(scopes, p)
		}
		if err := rows.Err(); err != nil {
			return nil, err
		}
		rows.Close()
	}
	out := &avenv1.BoardList{}
	for _, p := range scopes {
		b, err := s.board(ctx, p)
		if err != nil {
			return nil, err
		}
		open, err := s.query(ctx, `WHERE project_id = ? AND closed_at = 0 ORDER BY created_at, id`, p)
		if err != nil {
			return nil, err
		}
		done, err := s.query(ctx, `WHERE project_id = ? AND closed_at > 0 ORDER BY closed_at DESC, id LIMIT ?`, p, limit)
		if err != nil {
			return nil, err
		}
		out.Boards = append(out.Boards, b)
		out.Items = append(append(out.Items, open...), done...)
	}
	return out, nil
}

// ---- writes; call the lower-case ones with mu held

func (s *Service) nowMs() int64 { return s.opts.Now().UnixMilli() }

// save stores it, announces it, and keeps waiting in step.
func (s *Service) save(ctx context.Context, it *avenv1.BoardItem) error {
	it.UpdatedAtUnixMs = s.nowMs()
	b, err := proto.Marshal(it)
	if err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO board_items(id, project_id, column_id, created_at, closed_at, data) VALUES(?, ?, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET column_id = excluded.column_id, closed_at = excluded.closed_at, data = excluded.data`,
		it.Id, it.ProjectId, it.ColumnId, it.CreatedAtUnixMs, it.ClosedAtUnixMs, b); err != nil {
		return err
	}
	if awaitsSending(it) {
		s.waiting[it.GetId()] = true
	} else {
		delete(s.waiting, it.GetId())
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_BoardItemUpserted{BoardItemUpserted: proto.Clone(it).(*avenv1.BoardItem)}})
	return nil
}

func (s *Service) publishBoard(ctx context.Context, projectID string) (*avenv1.Board, error) {
	b, err := s.board(ctx, projectID)
	if err != nil {
		return nil, err
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_BoardUpserted{BoardUpserted: proto.Clone(b).(*avenv1.Board)}})
	return b, nil
}

func (s *Service) close(ctx context.Context, it *avenv1.BoardItem, by avenv1.BoardClosedBy, label, resolution string) error {
	it.ClosedAtUnixMs, it.ClosedBy, it.ClosedByLabel, it.Resolution = s.nowMs(), by, label, resolution
	if err := s.save(ctx, it); err != nil {
		return err
	}
	_, err := s.publishBoard(ctx, it.GetProjectId())
	return err
}

func (s *Service) checkProject(ctx context.Context, id string) error {
	if id == "" {
		return nil
	}
	list, err := s.opts.Projects.ListProjects(ctx)
	if err != nil {
		return err
	}
	for _, p := range list {
		if p.GetId() == id {
			return nil
		}
	}
	return rpc.NotFound("project %q not found", id)
}

func (s *Service) checkColumn(ctx context.Context, projectID, id string) error {
	if id == "" {
		return nil
	}
	var p string
	err := s.db.QueryRowContext(ctx, `SELECT project_id FROM board_columns WHERE id = ?`, id).Scan(&p)
	if errors.Is(err, sql.ErrNoRows) || (err == nil && p != projectID) {
		return rpc.NotFound("board column %q not found", id)
	}
	return err
}

// line makes s one line and refuses an empty or overlong one.
func line(s, what string, limit int, required bool) (string, error) {
	s = strings.Join(strings.Fields(s), " ")
	if s == "" && required {
		return "", rpc.InvalidArgument("%s is empty", what)
	}
	if utf8.RuneCountInString(s) > limit {
		return "", rpc.InvalidArgument("%s is longer than %d characters", what, limit)
	}
	return s, nil
}

func text(s, what string) (string, error) {
	s = strings.TrimSpace(s)
	if len(s) > maxText {
		return "", rpc.InvalidArgument("%s is longer than %d KB", what, maxText>>10)
	}
	return s, nil
}

func cut(s string, limit int) string {
	if s = strings.Join(strings.Fields(s), " "); utf8.RuneCountInString(s) <= limit {
		return s
	}
	return strings.TrimRight(string([]rune(s)[:limit-1]), " ") + "…"
}

func validKind(k avenv1.BoardItemKind) bool {
	_, ok := avenv1.BoardItemKind_name[int32(k)]
	return ok && k != avenv1.BoardItemKind_BOARD_ITEM_KIND_UNSPECIFIED
}

func validPriority(p avenv1.BoardPriority) bool {
	_, ok := avenv1.BoardPriority_name[int32(p)]
	return ok && p != avenv1.BoardPriority_BOARD_PRIORITY_UNSPECIFIED
}

// Add puts an item on a board. From an agent it is linked to the caller's
// chat; a title the caller already has open there answers that item, since
// agents repeat their pending lists, and one the user dismissed is refused.
func (s *Service) Add(ctx context.Context, c Caller, r *avenv1.AddBoardItemRequest) (*avenv1.BoardItem, error) {
	title, err := line(r.GetTitle(), "the title", maxTitle, true)
	if err != nil {
		return nil, err
	}
	body, err := text(r.GetBody(), "the body")
	if err != nil {
		return nil, err
	}
	blocks, err := line(r.GetBlocks(), "what it blocks", maxBlocks, false)
	if err != nil {
		return nil, err
	}
	it := &avenv1.BoardItem{
		Id: ids.New("itm"), ProjectId: r.GetProjectId(), Kind: r.GetKind(), Title: title, Body: body, ColumnId: r.GetColumnId(),
		Priority: r.GetPriority(), PrioritySetByUser: c.user() && r.GetPriority() != 0,
		Blocks: blocks, DuplicateOf: r.GetDuplicateOf(), CreatedAtUnixMs: s.nowMs(),
		Source: &avenv1.BoardSource{Kind: avenv1.BoardSourceKind_BOARD_SOURCE_KIND_MANUAL},
	}
	if it.Kind == avenv1.BoardItemKind_BOARD_ITEM_KIND_UNSPECIFIED {
		it.Kind = avenv1.BoardItemKind_BOARD_ITEM_KIND_ACTION
	}
	if it.Priority == avenv1.BoardPriority_BOARD_PRIORITY_UNSPECIFIED {
		it.Priority = avenv1.BoardPriority_BOARD_PRIORITY_P2
	}
	if !validKind(it.Kind) || !validPriority(it.Priority) {
		return nil, rpc.InvalidArgument("unknown kind or priority")
	}
	if err := s.checkProject(ctx, it.ProjectId); err != nil {
		return nil, err
	}
	if !c.user() {
		s.fromCaller(ctx, it, c, r.BlocksCaller)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkColumn(ctx, it.ProjectId, it.ColumnId); err != nil {
		return nil, err
	}
	if it.DuplicateOf != "" {
		of, err := s.original(ctx, it.DuplicateOf)
		if err != nil {
			return nil, err
		}
		it.DuplicateOf = of.GetId()
	}
	if !c.user() {
		if _, err := s.db.ExecContext(ctx, `DELETE FROM board_points WHERE agent_id = ?`, c.AgentID); err != nil {
			return nil, err
		}
		if s.wasDismissed(ctx, c, title) {
			return nil, rpc.FailedPrecondition("the user dismissed %q: decide yourself and say what you chose", title)
		}
		open, err := s.query(ctx, `WHERE closed_at = 0`)
		if err != nil {
			return nil, err
		}
		n := 0
		for _, o := range open {
			if !c.asked(o) {
				continue
			}
			if o.GetProjectId() == it.ProjectId && (strings.EqualFold(o.GetTitle(), title) ||
				slices.ContainsFunc(o.GetMerged(), func(m *avenv1.BoardMerged) bool { return strings.EqualFold(m.GetTitle(), title) })) {
				return o, nil
			}
			n++
		}
		if n >= MaxOpenPerAgent {
			return nil, rpc.FailedPrecondition("you already have %d open board items (at most %d): close the handled ones with aven board close", n, MaxOpenPerAgent)
		}
	}
	return it, s.save(ctx, it)
}

// fromCaller links it to the calling agent's chat and marks the agent as
// waiting when blocksCaller says so (unset: for a decision or question that
// names nothing else).
func (s *Service) fromCaller(ctx context.Context, it *avenv1.BoardItem, c Caller, blocksCaller *bool) {
	src := &avenv1.BoardSource{
		Kind: avenv1.BoardSourceKind_BOARD_SOURCE_KIND_AGENT_CHAT, Label: "terminal",
		AgentId: c.AgentID, SessionId: c.SessionID, WorktreeId: c.WorktreeID, FromReply: c.reply != "",
	}
	if c.AgentID != "" {
		src.Label = s.agentLabel(ctx, c.AgentID)
		limit := 1
		if c.reply != "" {
			limit = replyWithin
		}
		if ch, err := s.opts.Chat.Read(ctx, c.AgentID, math.MaxInt32, limit); err == nil && len(ch.GetMessages()) > 0 {
			m := ch.GetMessages()[len(ch.GetMessages())-1]
			for _, o := range slices.Backward(ch.GetMessages()) {
				if c.reply != "" && strings.Contains(o.GetText(), c.reply) {
					m = o
					break
				}
			}
			src.MessageIndex = proto.Uint32(m.GetIndex())
		}
	}
	it.Source = src
	waits := it.Blocks == "" && (it.Kind == avenv1.BoardItemKind_BOARD_ITEM_KIND_DECISION || it.Kind == avenv1.BoardItemKind_BOARD_ITEM_KIND_QUESTION)
	if blocksCaller != nil {
		waits = *blocksCaller
	}
	if waits {
		it.BlocksAgentId = c.AgentID
		if it.Blocks == "" {
			it.Blocks = src.Label
		}
	}
}

// agentLabel is what to call an agent on a card: its name or title, else
// its worktree, else its kind.
func (s *Service) agentLabel(ctx context.Context, id string) string {
	a, err := s.opts.Agents.Get(ctx, id)
	if err != nil {
		return "an agent"
	}
	for _, v := range []string{a.GetName(), a.GetTitle()} {
		if v = cut(v, maxLabel); v != "" {
			return v
		}
	}
	if wts, err := s.opts.Projects.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{}); err == nil {
		for _, wt := range wts {
			if wt.GetId() == a.GetWorktreeId() {
				return cut(filepath.Base(wt.GetPath()), maxLabel)
			}
		}
	}
	return a.GetKind()
}

// Update changes the fields set in r.
func (s *Service) Update(ctx context.Context, r *avenv1.UpdateBoardItemRequest) (*avenv1.BoardItem, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	it, err := s.item(ctx, r.GetItemId())
	if err != nil {
		return nil, err
	}
	if r.Title != nil {
		if it.Title, err = line(r.GetTitle(), "the title", maxTitle, true); err != nil {
			return nil, err
		}
	}
	if r.Body != nil {
		if it.Body, err = text(r.GetBody(), "the body"); err != nil {
			return nil, err
		}
	}
	if r.Kind != nil {
		if !validKind(r.GetKind()) {
			return nil, rpc.InvalidArgument("unknown kind")
		}
		it.Kind = r.GetKind()
	}
	if r.Priority != nil {
		if !validPriority(r.GetPriority()) {
			return nil, rpc.InvalidArgument("unknown priority")
		}
		it.Priority, it.PrioritySetByUser = r.GetPriority(), true
	}
	if r.Blocks != nil {
		b, err := line(r.GetBlocks(), "what it blocks", maxBlocks, false)
		if err != nil {
			return nil, err
		}
		if b != it.Blocks {
			it.Blocks, it.BlocksAgentId = b, ""
		}
	}
	if r.DuplicateOf != nil {
		if r.GetDuplicateOf() == it.Id {
			return nil, rpc.InvalidArgument("an item is no duplicate of itself")
		}
		if r.GetDuplicateOf() != "" {
			if _, err := s.item(ctx, r.GetDuplicateOf()); err != nil {
				return nil, err
			}
		}
		it.DuplicateOf = r.GetDuplicateOf()
	}
	reopened := false
	if r.ColumnId != nil {
		if err := s.checkColumn(ctx, it.ProjectId, r.GetColumnId()); err != nil {
			return nil, err
		}
		it.ColumnId = r.GetColumnId()
		if it.ClosedAtUnixMs > 0 {
			reopened = true
			it.ClosedAtUnixMs, it.ClosedBy, it.ClosedByLabel, it.Resolution = 0, 0, "", ""
			if err := s.unmerge(ctx, it); err != nil {
				return nil, err
			}
			if err := s.undismiss(ctx, it); err != nil {
				return nil, err
			}
			clearAnswer(it) // it waits for the user again
		}
	}
	if err := s.save(ctx, it); err != nil {
		return nil, err
	}
	if reopened {
		if _, err := s.publishBoard(ctx, it.ProjectId); err != nil {
			return nil, err
		}
	}
	return it, nil
}

// Close moves an item to Done. An agent may close items from its own chat,
// ones handed to it, and those of agents it started. Closing a closed item
// changes nothing.
func (s *Service) Close(ctx context.Context, c Caller, r *avenv1.CloseBoardItemRequest) (*avenv1.BoardItem, error) {
	res, err := text(r.GetResolution(), "the resolution")
	if err != nil {
		return nil, err
	}
	by, label := avenv1.BoardClosedBy_BOARD_CLOSED_BY_USER, ""
	if !c.user() {
		by, label = avenv1.BoardClosedBy_BOARD_CLOSED_BY_AGENT, "a terminal"
		if c.AgentID != "" {
			label = s.agentLabel(ctx, c.AgentID)
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	it, err := s.item(ctx, r.GetItemId())
	if err != nil {
		return nil, err
	}
	if !c.user() && !c.asked(it) && (c.AgentID == "" || it.GetHandedToAgentId() != c.AgentID) && !c.ofChild(it) {
		return nil, rpc.PermissionDenied("item %s did not come from your chat; the user closes it on the board", it.GetId())
	}
	if it.GetClosedAtUnixMs() > 0 {
		return it, nil
	}
	if res == "" {
		res = it.GetAnswer()
	}
	return it, s.close(ctx, it, by, label, res)
}

// Delete removes an item for good.
func (s *Service) Delete(ctx context.Context, id string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	it, err := s.item(ctx, id)
	if err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM board_items WHERE id = ?`, id); err != nil {
		return err
	}
	delete(s.waiting, id)
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_BoardItemRemoved{BoardItemRemoved: id}})
	if it.GetClosedAtUnixMs() > 0 {
		_, err = s.publishBoard(ctx, it.GetProjectId())
	}
	return err
}

// SaveColumn adds or renames a column.
func (s *Service) SaveColumn(ctx context.Context, r *avenv1.SaveBoardColumnRequest) (*avenv1.Board, error) {
	name, err := line(r.GetName(), "the column's name", maxColumn, true)
	if err != nil {
		return nil, err
	}
	if err := s.checkProject(ctx, r.GetProjectId()); err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if err := s.checkColumn(ctx, r.GetProjectId(), r.GetColumnId()); err != nil {
		return nil, err
	}
	b, err := s.board(ctx, r.GetProjectId())
	if err != nil {
		return nil, err
	}
	taken := strings.EqualFold(name, "Inbox") || strings.EqualFold(name, "Done")
	for _, c := range b.GetColumns() {
		taken = taken || (c.GetId() != r.GetColumnId() && strings.EqualFold(c.GetName(), name))
	}
	if taken {
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS, "this board already has a column %q", name)
	}
	if r.GetColumnId() != "" {
		_, err = s.db.ExecContext(ctx, `UPDATE board_columns SET name = ? WHERE id = ?`, name, r.GetColumnId())
	} else {
		if len(b.GetColumns()) >= maxColumns {
			return nil, rpc.FailedPrecondition("a board has at most %d columns", maxColumns)
		}
		_, err = s.db.ExecContext(ctx, `INSERT INTO board_columns(id, project_id, name, position)
			SELECT ?, ?, ?, COALESCE(MAX(position), 0) + 1 FROM board_columns WHERE project_id = ?`, ids.New("col"), r.GetProjectId(), name, r.GetProjectId())
	}
	if err != nil {
		return nil, err
	}
	return s.publishBoard(ctx, r.GetProjectId())
}

// RemoveColumn deletes a column; its items move to Inbox.
func (s *Service) RemoveColumn(ctx context.Context, id string) (*avenv1.Board, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var project string
	err := s.db.QueryRowContext(ctx, `SELECT project_id FROM board_columns WHERE id = ?`, id).Scan(&project)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, rpc.NotFound("board column %q not found", id)
	}
	if err != nil {
		return nil, err
	}
	items, err := s.query(ctx, `WHERE column_id = ?`, id)
	if err != nil {
		return nil, err
	}
	for _, it := range items {
		it.ColumnId = ""
		if err := s.save(ctx, it); err != nil {
			return nil, err
		}
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM board_columns WHERE id = ?`, id); err != nil {
		return nil, err
	}
	return s.publishBoard(ctx, project)
}

// ClearHistory deletes a board's closed items.
func (s *Service) ClearHistory(ctx context.Context, projectID string) (*avenv1.Board, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.db.ExecContext(ctx, `DELETE FROM board_items WHERE project_id = ? AND closed_at > 0`, projectID); err != nil {
		return nil, err
	}
	return s.publishBoard(ctx, projectID)
}

// forgetProject deletes the board of a project removed from Aven.
func (s *Service) forgetProject(ctx context.Context, projectID string) error {
	if projectID == "" {
		return nil
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	items, err := s.query(ctx, `WHERE project_id = ?`, projectID)
	if err != nil {
		return err
	}
	for _, it := range items {
		delete(s.waiting, it.GetId())
		if _, err := s.db.ExecContext(ctx, `DELETE FROM board_events WHERE item_id = ?`, it.GetId()); err != nil {
			return err
		}
	}
	if _, err := s.db.ExecContext(ctx, `DELETE FROM board_items WHERE project_id = ?`, projectID); err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `DELETE FROM board_columns WHERE project_id = ?`, projectID)
	return err
}

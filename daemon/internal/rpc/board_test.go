package rpc_test

import (
	"context"
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/board"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

const (
	decision = avenv1.BoardItemKind_BOARD_ITEM_KIND_DECISION
	action   = avenv1.BoardItemKind_BOARD_ITEM_KIND_ACTION
	inUse    = avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
	idle     = avenv1.AgentStatus_AGENT_STATUS_IDLE
	ended    = avenv1.AgentStatus_AGENT_STATUS_DONE
)

type boardAgents struct {
	chatAgents
	started []*avenv1.StartAgentRequest
}

func (f *boardAgents) Start(_ context.Context, r *avenv1.StartAgentRequest) (*avenv1.Agent, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.started = append(f.started, r)
	a := &avenv1.Agent{Id: fmt.Sprintf("agt_new%d", len(f.started)), Kind: r.Kind, Name: r.Name, WorktreeId: r.WorktreeId, SessionId: "ses_new", Status: idle}
	f.m[a.Id] = a
	return proto.Clone(a).(*avenv1.Agent), nil
}

type boardProjects struct {
	mu       sync.Mutex
	projects []*avenv1.Project
	wts      []*avenv1.Worktree
}

func (p *boardProjects) ListProjects(context.Context) ([]*avenv1.Project, error) {
	return p.projects, nil
}
func (p *boardProjects) ListWorktrees(context.Context, *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]*avenv1.Worktree(nil), p.wts...), nil
}
func (p *boardProjects) ProjectOf(_ context.Context, id string) (string, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	for _, wt := range p.wts {
		if wt.Id == id {
			return wt.ProjectId, nil
		}
	}
	return "", fmt.Errorf("no worktree %q", id)
}
func (p *boardProjects) CreateWorktree(_ context.Context, r *avenv1.CreateWorktreeRequest) (*avenv1.Worktree, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	wt := &avenv1.Worktree{Id: "wt_new", ProjectId: r.ProjectId, Path: "/w/" + r.Name}
	p.wts = append(p.wts, wt)
	return wt, nil
}
func (p *boardProjects) RemoveWorktree(context.Context, *avenv1.RemoveWorktreeRequest) error {
	return nil
}

type boardChat struct {
	mu    sync.Mutex
	sent  []string
	draft bool
	msgs  []*avenv1.ChatMessage
}

func (c *boardChat) Send(_ context.Context, id, text string, _ []string) error {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.sent = append(c.sent, id+": "+text)
	return nil
}
func (c *boardChat) Read(context.Context, string, int, int) (*avenv1.AgentChat, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.msgs != nil {
		return &avenv1.AgentChat{Messages: c.msgs}, nil
	}
	return &avenv1.AgentChat{Messages: []*avenv1.ChatMessage{{Index: 41}}}, nil
}
func (c *boardChat) UserInput(string) (time.Time, bool, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return time.Time{}, c.draft, nil
}
func (c *boardChat) took() []string {
	c.mu.Lock()
	defer c.mu.Unlock()
	out := c.sent
	c.sent = nil
	return out
}

type boardGitHub struct{ logins []string }

func (g boardGitHub) ListPullRequests(context.Context, string) []*avenv1.WorktreePullRequest {
	return nil
}
func (g boardGitHub) Status(context.Context) *avenv1.GitHubStatus {
	return &avenv1.GitHubStatus{Logins: g.logins}
}

type boardFixture struct {
	t    *testing.T
	s    *board.Service
	c    *rpc.TestClient
	bus  *events.Bus
	ag   *boardAgents
	proj *boardProjects
	chat *boardChat
	db   *store.DB
}

func newBoard(t *testing.T, agents ...*avenv1.Agent) *boardFixture {
	t.Helper()
	f := &boardFixture{t: t, bus: events.New(), chat: &boardChat{}, db: store.OpenTest(t),
		ag: &boardAgents{chatAgents: chatAgents{m: map[string]*avenv1.Agent{}}},
		proj: &boardProjects{
			projects: []*avenv1.Project{{Id: "prj_1", Name: "aven"}, {Id: "prj_2", Name: "kbp"}},
			wts:      []*avenv1.Worktree{{Id: "wt_1", ProjectId: "prj_1", Path: "/w/web-gzip"}},
		}}
	for _, a := range agents {
		f.ag.m[a.Id] = a
	}
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	s, err := board.New(ctx, f.db, f.bus, board.Options{Agents: f.ag, Projects: f.proj, Terminals: f.chat, Chat: f.chat, GitHub: boardGitHub{logins: []string{"me"}}})
	if err != nil {
		t.Fatal(err)
	}
	f.s = s
	s.Start(ctx)
	srv := rpc.NewTestServer(t)
	f.bus.Register(srv)
	s.Register(srv)
	// The phone: every board call is open to paired devices.
	f.c = rpc.StartDeviceTest(t, srv, rpc.Origin{Remote: true, DeviceID: "dev_1", Address: "100.64.0.2"})
	return f
}

func (f *boardFixture) ok(r *avenv1.ServerFrame) *avenv1.ServerFrame {
	f.t.Helper()
	if r.GetError() != nil {
		f.t.Fatalf("error: %v", r.GetError())
	}
	return r
}

func (f *boardFixture) code(r *avenv1.ServerFrame, want avenv1.ErrorCode) {
	f.t.Helper()
	if r.GetError().GetCode() != want {
		f.t.Fatalf("got %v, want %v", r, want)
	}
}

func (f *boardFixture) list(project *string) *avenv1.BoardList {
	f.t.Helper()
	return f.ok(f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListBoard{ListBoard: &avenv1.ListBoardRequest{ProjectId: project}}})).GetBoardList()
}

func (f *boardFixture) add(r *avenv1.AddBoardItemRequest) *avenv1.BoardItem {
	f.t.Helper()
	return f.ok(f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddBoardItem{AddBoardItem: r}})).GetBoardItem()
}

func (f *boardFixture) update(r *avenv1.UpdateBoardItemRequest) *avenv1.ServerFrame {
	return f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpdateBoardItem{UpdateBoardItem: r}})
}

func (f *boardFixture) answer(id, text string) *avenv1.ServerFrame {
	return f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AnswerBoardItem{AnswerBoardItem: &avenv1.AnswerBoardItemRequest{ItemId: id, Text: text}}})
}

func (f *boardFixture) closeItem(id, res string) *avenv1.ServerFrame {
	return f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CloseBoardItem{CloseBoardItem: &avenv1.CloseBoardItemRequest{ItemId: id, Resolution: res}}})
}

func (f *boardFixture) handOff(id, agent string) *avenv1.ServerFrame {
	return f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_HandOffBoardItem{HandOffBoardItem: &avenv1.HandOffBoardItemRequest{ItemId: id, AgentId: agent}}})
}

func (f *boardFixture) column(project, id, name string) *avenv1.ServerFrame {
	return f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SaveBoardColumn{SaveBoardColumn: &avenv1.SaveBoardColumnRequest{ProjectId: project, ColumnId: id, Name: name}}})
}

func (f *boardFixture) byID(id string) *avenv1.BoardItem {
	f.t.Helper()
	for _, it := range f.list(nil).GetItems() {
		if it.GetId() == id {
			return it
		}
	}
	return nil
}

func (f *boardFixture) until(what string, ok func() bool) {
	f.t.Helper()
	for deadline := time.Now().Add(8 * time.Second); !ok(); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(deadline) {
			f.t.Fatalf("timed out: %s", what)
		}
	}
}

// Items and columns by hand: add, edit, move, close, reopen, delete, clear.
func TestBoardItemsAndColumns(t *testing.T) {
	f := newBoard(t)
	if l := f.list(proto.String("prj_1")); len(l.Boards) != 1 || len(l.Boards[0].Columns) != 0 || len(l.Items) != 0 {
		t.Fatalf("new board = %v", l)
	}
	watch := f.c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchEvents{WatchEvents: &avenv1.WatchEventsRequest{}}})
	time.Sleep(50 * time.Millisecond) // the stream subscribes

	it := f.add(&avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: "  Try it\non my Mac ", Kind: action})
	if it.Title != "Try it on my Mac" || it.Priority != avenv1.BoardPriority_BOARD_PRIORITY_P2 || it.PrioritySetByUser || it.Source.Kind != avenv1.BoardSourceKind_BOARD_SOURCE_KIND_MANUAL {
		t.Fatalf("item = %v", it)
	}
	if e := f.c.Next(watch).GetEvent().GetBoardItemUpserted(); e.GetId() != it.Id {
		t.Fatalf("event = %v", e)
	}
	f.code(f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddBoardItem{AddBoardItem: &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: " "}}}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT)
	f.code(f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddBoardItem{AddBoardItem: &avenv1.AddBoardItemRequest{ProjectId: "prj_9", Title: "x"}}}), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND)

	b := f.ok(f.column("prj_1", "", "Later")).GetBoard()
	later := b.Columns[0].Id
	b = f.ok(f.column("prj_1", "", "Test on my Mac")).GetBoard()
	if b.Columns[0].Name != "Later" || b.Columns[1].Name != "Test on my Mac" {
		t.Fatalf("columns = %v", b.Columns)
	}
	f.code(f.column("prj_1", "", "inbox"), avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS)
	f.code(f.column("prj_1", "", "LATER"), avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS)
	f.code(f.column("prj_2", later, "x"), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND)
	if b = f.ok(f.column("prj_1", later, "Someday")).GetBoard(); b.Columns[0].Name != "Someday" {
		t.Fatalf("renamed = %v", b.Columns)
	}

	p1 := avenv1.BoardPriority_BOARD_PRIORITY_P1
	it = f.ok(f.update(&avenv1.UpdateBoardItemRequest{ItemId: it.Id, ColumnId: &later, Priority: &p1, Blocks: proto.String("5 fixes"), Body: proto.String("steps")})).GetBoardItem()
	if it.ColumnId != later || it.Priority != p1 || !it.PrioritySetByUser || it.Blocks != "5 fixes" || it.Body != "steps" || it.Title != "Try it on my Mac" {
		t.Fatalf("updated = %v", it)
	}
	f.code(f.update(&avenv1.UpdateBoardItemRequest{ItemId: it.Id, ColumnId: proto.String("col_x")}), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND)

	it = f.ok(f.closeItem(it.Id, "works")).GetBoardItem()
	if it.ClosedAtUnixMs == 0 || it.ClosedBy != avenv1.BoardClosedBy_BOARD_CLOSED_BY_USER || it.Resolution != "works" {
		t.Fatalf("closed = %v", it)
	}
	if l := f.list(nil); l.Boards[0].DoneCount != 1 {
		t.Fatalf("done count = %v", l.Boards)
	}
	// Dragged out of Done: open again.
	if it = f.ok(f.update(&avenv1.UpdateBoardItemRequest{ItemId: it.Id, ColumnId: &later})).GetBoardItem(); it.ClosedAtUnixMs != 0 || it.Resolution != "" {
		t.Fatalf("reopened = %v", it)
	}
	// A removed column's items go to Inbox.
	b = f.ok(f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveBoardColumn{RemoveBoardColumn: &avenv1.RemoveBoardColumnRequest{ColumnId: later}}})).GetBoard()
	if len(b.Columns) != 1 || f.byID(it.Id).GetColumnId() != "" {
		t.Fatalf("after removing the column: %v %v", b, f.byID(it.Id))
	}

	other := f.add(&avenv1.AddBoardItemRequest{Title: "no project"})
	f.ok(f.closeItem(it.Id, ""))
	f.ok(f.closeItem(other.Id, ""))
	b = f.ok(f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ClearBoardHistory{ClearBoardHistory: &avenv1.ClearBoardHistoryRequest{ProjectId: "prj_1"}}})).GetBoard()
	if l := f.list(nil); b.DoneCount != 0 || len(l.Items) != 1 || l.Items[0].Id != other.Id {
		t.Fatalf("after clearing: %v %v", b, l)
	}
	f.ok(f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_DeleteBoardItem{DeleteBoardItem: &avenv1.DeleteBoardItemRequest{ItemId: other.Id}}}))
	f.code(f.closeItem(other.Id, ""), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND)
}

// Only the newest closed items are listed; the board says how many there are.
func TestBoardDoneLimit(t *testing.T) {
	f := newBoard(t)
	for i := range 5 {
		f.ok(f.closeItem(f.add(&avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: fmt.Sprint("n", i)}).Id, ""))
	}
	l := f.ok(f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListBoard{ListBoard: &avenv1.ListBoardRequest{DoneLimit: 2}}})).GetBoardList()
	if len(l.Items) != 2 || l.Boards[0].DoneCount != 5 {
		t.Fatalf("list = %v", l)
	}
}

func asker(id string) (*avenv1.Agent, board.Caller) {
	return &avenv1.Agent{Id: id, Kind: "claude-code", WorktreeId: "wt_1", SessionId: "ses_" + id, Status: idle}, board.Caller{AgentID: id, SessionID: "ses_" + id, WorktreeID: "wt_1"}
}

// An agent's question links to its chat, the user's answer is sent there,
// and the agent closes the item.
func TestBoardAnswer(t *testing.T) {
	a, who := asker("agt_1")
	f := newBoard(t, a)
	ctx := context.Background()
	req := &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: decision, Title: "Approve it?"}
	it, err := f.s.Add(ctx, who, req)
	if err != nil {
		t.Fatal(err)
	}
	if it.Blocks != "web-gzip" || it.BlocksAgentId != "agt_1" || it.Source.Label != "web-gzip" || it.Source.GetMessageIndex() != 41 || it.PrioritySetByUser {
		t.Fatalf("item = %v", it)
	}
	// Repeated: the same item.
	if again, err := f.s.Add(ctx, who, &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: decision, Title: "approve it?"}); err != nil || again.Id != it.Id {
		t.Fatalf("again = %v %v", again, err)
	}
	todo, err := f.s.Add(ctx, who, &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: action, Title: "Try it"})
	if err != nil || todo.Blocks != "" {
		t.Fatalf("an action blocks no one by itself: %v %v", todo, err)
	}

	got := f.ok(f.answer(it.Id, "Yes, but\ncollapse Done")).GetBoardItem()
	if !got.AnswerSent || got.AnswerToLabel != "web-gzip" || got.ClosedAtUnixMs != 0 {
		t.Fatalf("answered = %v", got)
	}
	sent := f.chat.took()
	if len(sent) != 1 || !strings.HasPrefix(sent[0], "agt_1: Answer from the board to \"Approve it?\"") || !strings.Contains(sent[0], "Yes, but\ncollapse Done") || !strings.Contains(sent[0], "aven board close "+it.Id) {
		t.Fatalf("sent = %q", sent)
	}

	// Someone else's agent may neither close nor answer it.
	other := board.Caller{AgentID: "agt_2", SessionID: "ses_2"}
	if _, err := f.s.Close(ctx, other, &avenv1.CloseBoardItemRequest{ItemId: it.Id}); err == nil {
		t.Fatal("another agent closed it")
	}
	if _, err := f.s.Answer(ctx, who, &avenv1.AnswerBoardItemRequest{ItemId: it.Id, Text: "yes"}); err == nil {
		t.Fatal("the asker answered itself")
	}
	// The one that started the asker may.
	parent := board.Caller{AgentID: "agt_0", SessionID: "ses_0", Owns: func(_, id string) bool { return id == "agt_1" }}
	if _, err := f.s.Close(ctx, parent, &avenv1.CloseBoardItemRequest{ItemId: todo.Id}); err != nil {
		t.Fatal(err)
	}
	done, err := f.s.Close(ctx, who, &avenv1.CloseBoardItemRequest{ItemId: it.Id})
	if err != nil || done.ClosedBy != avenv1.BoardClosedBy_BOARD_CLOSED_BY_AGENT || done.ClosedByLabel != "web-gzip" || done.Resolution != "Yes, but\ncollapse Done" {
		t.Fatalf("closed = %v %v", done, err)
	}
	f.code(f.answer(it.Id, "late"), avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)
}

// An answer waits while the agent is at a prompt or its input line holds a
// draft: Enter there would answer the prompt or send the draft.
func TestBoardAnswerWaits(t *testing.T) {
	a, who := asker("agt_1")
	a.Status = inUse
	f := newBoard(t, a)
	it, err := f.s.Add(context.Background(), who, &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: decision, Title: "Which?"})
	if err != nil {
		t.Fatal(err)
	}
	if got := f.ok(f.answer(it.Id, "A")).GetBoardItem(); got.AnswerSent || got.Answer != "A" || got.ClosedAtUnixMs != 0 {
		t.Fatalf("answered = %v", got)
	}
	if sent := f.chat.took(); len(sent) != 0 {
		t.Fatalf("typed into a prompt: %q", sent)
	}
	free := proto.Clone(a).(*avenv1.Agent)
	free.Status = idle
	f.ag.set(f.bus, free)
	f.until("the answer is sent", func() bool { return f.byID(it.Id).GetAnswerSent() })
	if sent := f.chat.took(); len(sent) != 1 {
		t.Fatalf("sent = %q", sent)
	}

	// A draft; then the agent ends: the answer closes the item.
	f.chat.mu.Lock()
	f.chat.draft = true
	f.chat.mu.Unlock()
	if got := f.ok(f.answer(it.Id, "B")).GetBoardItem(); got.AnswerSent {
		t.Fatalf("typed onto a draft: %v", got)
	}
	gone := proto.Clone(a).(*avenv1.Agent)
	gone.Status = ended
	f.ag.set(f.bus, gone)
	f.until("the item closes", func() bool { return f.byID(it.Id).GetClosedAtUnixMs() > 0 })
	if got := f.byID(it.Id); got.Resolution != "B" || len(f.chat.took()) != 0 {
		t.Fatalf("closed = %v", got)
	}
	// Nobody to send it to: the answer is the resolution at once.
	it2, err := f.s.Add(context.Background(), who, &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: decision, Title: "And?"})
	if err != nil {
		t.Fatal(err)
	}
	if got := f.ok(f.answer(it2.Id, "ok")).GetBoardItem(); got.ClosedAtUnixMs == 0 || got.Resolution != "ok" {
		t.Fatalf("answered an ended agent: %v", got)
	}
}

func TestBoardHandOff(t *testing.T) {
	a, who := asker("agt_1")
	f := newBoard(t, a)
	it := f.add(&avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: "Queued bubble", Body: "for messages sent while busy"})
	got := f.ok(f.handOff(it.Id, "agt_1")).GetBoardItem()
	if got.HandedToAgentId != "agt_1" || got.HandedToLabel != "web-gzip" {
		t.Fatalf("handed = %v", got)
	}
	if sent := f.chat.took(); len(sent) != 1 || !strings.Contains(sent[0], "for messages sent while busy") {
		t.Fatalf("sent = %q", sent)
	}
	// It is theirs to close now.
	if _, err := f.s.Close(context.Background(), who, &avenv1.CloseBoardItemRequest{ItemId: it.Id, Resolution: "done"}); err != nil {
		t.Fatal(err)
	}

	it = f.add(&avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: "Queued bubble"})
	if got = f.ok(f.handOff(it.Id, "")).GetBoardItem(); got.HandedToAgentId != "agt_new1" || got.HandedToLabel != "Queued bubble" {
		t.Fatalf("new worker = %v", got)
	}
	if r := f.ag.started[0]; r.WorktreeId != "wt_new" || !strings.Contains(r.Prompt, it.Id) {
		t.Fatalf("started = %v", r)
	}
	busy := proto.Clone(a).(*avenv1.Agent)
	busy.Status = inUse
	f.ag.set(f.bus, busy)
	f.code(f.handOff(it.Id, "agt_1"), avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)
	f.code(f.handOff(f.add(&avenv1.AddBoardItemRequest{Title: "no project"}).Id, ""), avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)
}

func (f *boardFixture) pr(change func(*avenv1.PullRequest)) {
	pr := &avenv1.PullRequest{Number: 185, Title: "aven project CLI", Url: "https://github.com/me/aven/pull/185", Author: "me", State: avenv1.PullRequestState_PULL_REQUEST_STATE_OPEN}
	change(pr)
	f.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_PullRequestUpserted{PullRequestUpserted: &avenv1.WorktreePullRequest{WorktreeId: "wt_1", ProjectId: "prj_1", Repo: "me/aven", Branch: "cli", PullRequest: pr}}})
}

func (f *boardFixture) items(kind avenv1.BoardSourceKind) (open, done []*avenv1.BoardItem) {
	for _, it := range f.list(nil).GetItems() {
		switch {
		case it.GetSource().GetKind() != kind:
		case it.GetClosedAtUnixMs() == 0:
			open = append(open, it)
		default:
			done = append(done, it)
		}
	}
	return open, done
}

// A pull request ready for review and failing checks add items that close
// themselves; one the user closed does not come back.
func TestBoardGitHubEvents(t *testing.T) {
	const review, checks = avenv1.BoardSourceKind_BOARD_SOURCE_KIND_PULL_REQUEST, avenv1.BoardSourceKind_BOARD_SOURCE_KIND_CI_RUN
	f := newBoard(t)
	pending := func(p *avenv1.PullRequest) { p.ChecksPending = 1 }
	failing := func(p *avenv1.PullRequest) { p.ChecksFailed = 1 }
	passing := func(*avenv1.PullRequest) {}
	one := func(kind avenv1.BoardSourceKind) func() bool {
		return func() bool { open, _ := f.items(kind); return len(open) == 1 }
	}
	none := func(kind avenv1.BoardSourceKind) func() bool {
		return func() bool { open, _ := f.items(kind); return len(open) == 0 }
	}

	f.pr(pending)
	f.pr(failing)
	f.until("failing checks", one(checks))
	if !none(review)() {
		t.Fatal("asked for a review while checks fail")
	}
	open, _ := f.items(checks)
	if it := open[0]; it.Title != "Checks fail on PR #185: aven project CLI" || it.Blocks != "" || it.Source.Url == "" || it.Source.Label != "PR #185" {
		t.Fatalf("item = %v", it)
	}
	f.pr(pending) // a new push: not passed yet
	f.pr(passing)
	f.until("checks passed", none(checks))
	f.until("ready for review", one(review))
	if _, done := f.items(checks); len(done) != 1 || done[0].Resolution != "checks passed" || done[0].ClosedBy != avenv1.BoardClosedBy_BOARD_CLOSED_BY_EVENT {
		t.Fatalf("done = %v", done)
	}

	// Closed by hand: stays closed while the PR is open.
	open, _ = f.items(review)
	f.ok(f.closeItem(open[0].Id, ""))
	f.pr(func(p *avenv1.PullRequest) { p.Title = "renamed" })
	// Someone else's PR: its checks are not the user's.
	f.pr(func(p *avenv1.PullRequest) { p.Number, p.Author, p.ChecksFailed = 7, "other", 1 })
	f.pr(func(p *avenv1.PullRequest) { p.Number, p.Title = 8, "next" })
	f.until("the next PR", one(review))
	if open, _ = f.items(review); open[0].Source.Label != "PR #8" || !none(checks)() {
		t.Fatalf("open = %v", open)
	}
	f.pr(func(p *avenv1.PullRequest) { p.Number, p.State = 8, avenv1.PullRequestState_PULL_REQUEST_STATE_MERGED })
	f.until("merged", none(review))
	if _, done := f.items(review); done[0].Resolution != "merged" && done[1].Resolution != "merged" {
		t.Fatalf("done = %v", done)
	}

	f.pr(func(p *avenv1.PullRequest) { p.Number = 9 })
	f.until("PR 9", one(review))
	f.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_WorktreeRemoved{WorktreeRemoved: "wt_1"}})
	f.until("worktree removed", none(review))

	f.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_ProjectRemoved{ProjectRemoved: "prj_1"}})
	f.until("project removed", func() bool { return len(f.list(nil).GetBoards()) == 0 })
}

func (f *boardFixture) merge(id string) *avenv1.ServerFrame {
	return f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_MergeBoardItem{MergeBoardItem: &avenv1.MergeBoardItemRequest{ItemId: id}}})
}

// Two agents ask the same: merged, both sources stay, both get the answer,
// either may close it; moving the merged one out of Done undoes it.
func TestBoardMergeDuplicates(t *testing.T) {
	agent := func(id string) *avenv1.Agent {
		return &avenv1.Agent{Id: id, Kind: "claude-code", Name: "worker " + id, WorktreeId: "wt_1", SessionId: "ses_" + id, Status: idle}
	}
	f := newBoard(t, agent("agt_a"), agent("agt_b"), agent("agt_c"))
	ctx := context.Background()
	as := func(id string) board.Caller {
		return board.Caller{AgentID: id, SessionID: "ses_" + id, WorktreeID: "wt_1"}
	}
	add := func(id, title, dup string) *avenv1.BoardItem {
		t.Helper()
		it, err := f.s.Add(ctx, as(id), &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: decision, Title: title, DuplicateOf: dup})
		if err != nil {
			t.Fatal(err)
		}
		return it
	}
	first := f.add(&avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: "Upgrade the build box?", Kind: decision})
	b := add("agt_b", "Can we upgrade now?", first.Id)
	c := add("agt_c", "Upgrade ok?", b.Id)
	if b.DuplicateOf != first.Id || c.DuplicateOf != first.Id {
		t.Fatalf("a duplicate of a duplicate names the first: %q %q", b.DuplicateOf, c.DuplicateOf)
	}
	if _, err := f.s.Add(ctx, as("agt_b"), &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: action, Title: "x", DuplicateOf: "itm_nope"}); err == nil {
		t.Fatal("a duplicate of nothing was added")
	}
	f.code(f.merge(first.Id), avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)

	kept := f.ok(f.merge(b.Id)).GetBoardItem()
	if kept.Id != first.Id || kept.Title != "Upgrade the build box?" || len(kept.Merged) != 1 || kept.Merged[0].Source.AgentId != "agt_b" || kept.BlocksAgentId != "agt_b" {
		t.Fatalf("kept = %v", kept)
	}
	if got := f.byID(b.Id); got.MergedInto != first.Id || got.ClosedAtUnixMs == 0 {
		t.Fatalf("merged = %v", got)
	}
	f.code(f.merge(b.Id), avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)
	// The agent repeating its point gets the item it went into.
	if again := add("agt_b", "can we upgrade NOW?", ""); again.Id != first.Id {
		t.Fatalf("repeated = %v", again)
	}

	// Undo, then again.
	if got := f.ok(f.update(&avenv1.UpdateBoardItemRequest{ItemId: b.Id, ColumnId: proto.String("")})).GetBoardItem(); got.MergedInto != "" || got.ClosedAtUnixMs != 0 || got.DuplicateOf != first.Id {
		t.Fatalf("undone = %v", got)
	}
	if got := f.byID(first.Id); len(got.Merged) != 0 || got.Blocks != "" || got.BlocksAgentId != "" {
		t.Fatalf("first after undo = %v", got)
	}
	f.ok(f.merge(b.Id))
	f.ok(f.merge(c.Id))

	own, err := f.s.OpenItems(ctx, agent("agt_c"))
	if err != nil || len(own) != 1 || own[0].Id != first.Id {
		t.Fatalf("open items of agt_c = %v, %v", own, err)
	}
	if own, _ = f.s.OpenItems(ctx, agent("agt_a")); len(own) != 0 {
		t.Fatalf("open items of agt_a = %v", own)
	}

	// The user's own item blocks agt_b since the merge: both hear the answer.
	f.ok(f.answer(first.Id, "Tonight"))
	f.until("both answers", func() bool { return f.byID(c.Id).AnswerSent && f.byID(first.Id).AnswerSent })
	sent := strings.Join(f.chat.took(), "\n---\n")
	if !strings.Contains(sent, "agt_b: Answer from the board to \"Upgrade the build box?\"") || !strings.Contains(sent, "agt_c: Answer from the board to \"Upgrade ok?\"") ||
		strings.Count(sent, "Tonight") != 2 || strings.Contains(sent, "board close "+c.Id) {
		t.Fatalf("sent = %s", sent)
	}
	if _, err := f.s.Close(ctx, as("agt_a"), &avenv1.CloseBoardItemRequest{ItemId: first.Id}); err == nil {
		t.Fatal("a stranger closed it")
	}
	if got, err := f.s.Close(ctx, as("agt_c"), &avenv1.CloseBoardItemRequest{ItemId: first.Id}); err != nil || got.Resolution != "Tonight" {
		t.Fatalf("closed = %v, %v", got, err)
	}
}

// Keep both clears the hint; items on two boards do not merge.
func TestBoardKeepBoth(t *testing.T) {
	f := newBoard(t)
	first := f.add(&avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: "A"})
	dup := f.add(&avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: "B", DuplicateOf: first.Id})
	if got := f.ok(f.update(&avenv1.UpdateBoardItemRequest{ItemId: dup.Id, DuplicateOf: proto.String("")})).GetBoardItem(); got.DuplicateOf != "" {
		t.Fatalf("kept both = %v", got)
	}
	other := f.add(&avenv1.AddBoardItemRequest{ProjectId: "prj_2", Title: "C", DuplicateOf: first.Id})
	f.code(f.merge(other.Id), avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION)
}

// Points replies left the user are filed once the user has been away long
// enough, also after a restart of the daemon.
func TestBoardFilesPoints(t *testing.T) {
	f := newBoard(t, &avenv1.Agent{Id: "agt_1", Kind: "claude-code", Name: "web-gzip", WorktreeId: "wt_1", SessionId: "ses_1", Status: idle},
		&avenv1.Agent{Id: "agt_2", Kind: "claude-code", WorktreeId: "wt_1", SessionId: "ses_2", Status: idle})
	reply := "The cache is off.\n\nShould I turn it on?"
	f.chat.msgs = []*avenv1.ChatMessage{{Index: 6, Text: "go"}, {Index: 7, Text: reply}, {Index: 8, Text: "CI passed"}}
	ctx, now, after, on := context.Background(), time.Now(), 15*time.Minute, true
	open := func() *board.Service {
		s, err := board.New(ctx, f.db, f.bus, board.Options{Agents: f.ag, Projects: f.proj, Terminals: f.chat, Chat: f.chat, GitHub: boardGitHub{},
			Now: func() time.Time { return now }, PointsAfter: func(context.Context) (time.Duration, bool) { return after, on }})
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	ask := func(title string) *avenv1.AddBoardItemRequest {
		return &avenv1.AddBoardItemRequest{Kind: avenv1.BoardItemKind_BOARD_ITEM_KIND_QUESTION, Title: title, Body: "I recommend it."}
	}
	items := func(s *board.Service) []*avenv1.BoardItem {
		t.Helper()
		s.FilePoints(ctx)
		return f.list(proto.String("prj_1")).Items
	}
	s := open()
	s.NotePoint(ctx, "agt_1", ask("Turn the cache on?"), reply)
	s.NotePoint(ctx, "agt_2", ask("Answered in the chat"), "x")
	s.DropPoint(ctx, "agt_2")
	now = now.Add(14 * time.Minute)
	if got := items(s); len(got) != 0 {
		t.Fatalf("early: %v", got)
	}
	// A reply to an automatic prompt replaces the point, not its time.
	s.NotePoint(ctx, "agt_1", ask("Should I turn it on?"), reply)
	now = now.Add(time.Minute)
	s = open()
	got := items(s)
	if len(got) != 1 || got[0].Title != "Should I turn it on?" || got[0].Body == "" || got[0].Blocks != "web-gzip" || got[0].Source.GetAgentId() != "agt_1" || got[0].Source.GetMessageIndex() != 7 {
		t.Fatalf("filed %v", got)
	}
	if got := items(s); len(got) != 1 {
		t.Fatalf("filed twice: %v", got)
	}

	// Dropped: the agent added an item itself, its chat was closed, or the
	// setting is off.
	s.NotePoint(ctx, "agt_1", ask("one"), "x")
	if _, err := s.Add(ctx, board.Caller{AgentID: "agt_1", SessionID: "ses_1", WorktreeID: "wt_1"}, &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: "Own words"}); err != nil {
		t.Fatal(err)
	}
	s.NotePoint(ctx, "agt_2", ask("two"), "x")
	f.ag.set(f.bus, &avenv1.Agent{Id: "agt_2", Kind: "claude-code", WorktreeId: "wt_1", SessionId: "ses_2", Status: ended})
	now = now.Add(time.Hour)
	if got := items(s); len(got) != 2 {
		t.Fatalf("dropped ones filed: %v", got)
	}
	s.NotePoint(ctx, "agt_1", ask("three"), "x")
	now, on = now.Add(time.Hour), false
	items(s)
	on = true
	if got := items(s); len(got) != 2 {
		t.Fatalf("filed though off: %v", got)
	}
}

func (f *boardFixture) dismiss(id string) *avenv1.ServerFrame {
	return f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_DismissBoardItem{DismissBoardItem: &avenv1.DismissBoardItemRequest{ItemId: id}}})
}

const dismissedText = "The user dismissed this: decide yourself and say what you chose."

// clocked is a running service on the fixture's database whose clock the
// test moves on.
func (f *boardFixture) clocked() (s *board.Service, forward func(time.Duration)) {
	f.t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	f.t.Cleanup(cancel)
	var ahead atomic.Int64
	s, err := board.New(ctx, f.db, f.bus, board.Options{Agents: f.ag, Projects: f.proj, Terminals: f.chat, Chat: f.chat, GitHub: boardGitHub{},
		Now:         func() time.Time { return time.Now().Add(time.Duration(ahead.Load())) },
		PointsAfter: func(context.Context) (time.Duration, bool) { return 15 * time.Minute, true }})
	if err != nil {
		f.t.Fatal(err)
	}
	s.Start(ctx)
	return s, func(d time.Duration) { ahead.Add(int64(d)) }
}

// An item no agent waits for: only the board changes, and Reopen brings it
// back.
func TestBoardDismiss(t *testing.T) {
	a, who := asker("agt_1")
	f := newBoard(t, a)
	mine := f.add(&avenv1.AddBoardItemRequest{ProjectId: "prj_1", Title: "Try it"})
	got := f.ok(f.dismiss(mine.Id)).GetBoardItem()
	if !got.Dismissed || got.ClosedAtUnixMs == 0 || got.ClosedBy != avenv1.BoardClosedBy_BOARD_CLOSED_BY_USER || got.Resolution != "Dismissed" || got.Answer != "" {
		t.Fatalf("dismissed = %v", got)
	}
	if got = f.ok(f.update(&avenv1.UpdateBoardItemRequest{ItemId: mine.Id, ColumnId: proto.String("")})).GetBoardItem(); got.Dismissed || got.ClosedAtUnixMs != 0 || got.Resolution != "" {
		t.Fatalf("reopened = %v", got)
	}
	// Already done: it stays as it was.
	f.ok(f.closeItem(mine.Id, "works"))
	if got = f.ok(f.dismiss(mine.Id)).GetBoardItem(); got.Dismissed || got.Resolution != "works" {
		t.Fatalf("dismissed a closed item = %v", got)
	}
	f.code(f.dismiss("itm_nope"), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND)

	todo, err := f.s.Add(context.Background(), who, &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: action, Title: "Try the build"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.s.Dismiss(context.Background(), who, todo.Id); err == nil {
		t.Fatal("an agent dismissed an item")
	}
	if got = f.ok(f.dismiss(todo.Id)).GetBoardItem(); got.AnswerToAgentId != "" {
		t.Fatalf("an agent that does not wait is told: %v", got)
	}
}

// The agent that waits is told once, not before Undo had its time.
func TestBoardDismissTellsAgent(t *testing.T) {
	a, who := asker("agt_1")
	b, whoB := asker("agt_2")
	f := newBoard(t, a, b)
	s, forward := f.clocked()
	ctx := context.Background()
	add := func(c board.Caller, title, dup string) *avenv1.BoardItem {
		t.Helper()
		it, err := s.Add(ctx, c, &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: decision, Title: title, DuplicateOf: dup})
		if err != nil {
			t.Fatal(err)
		}
		return it
	}
	it := add(who, "Approve it?", "")
	dup := add(whoB, "Is it ok?", it.Id)
	if _, err := s.Merge(ctx, dup.Id); err != nil {
		t.Fatal(err)
	}
	dismiss := func() {
		t.Helper()
		if got, err := s.Dismiss(ctx, board.Caller{}, it.Id); err != nil || got.AnswerToLabel != "web-gzip" || got.AnswerSent {
			t.Fatalf("dismissed = %v, %v", got, err)
		}
		f.ag.set(f.bus, a) // tries what waits for the agent
		f.ag.set(f.bus, b)
	}

	// Undone in time: no agent hears of it, and both wait again.
	dismiss()
	if _, err := s.Update(ctx, &avenv1.UpdateBoardItemRequest{ItemId: it.Id, ColumnId: proto.String("")}); err != nil {
		t.Fatal(err)
	}
	forward(time.Minute)
	f.ag.set(f.bus, a)
	f.ag.set(f.bus, b)
	time.Sleep(100 * time.Millisecond)
	if sent := f.chat.took(); len(sent) != 0 {
		t.Fatalf("told after the undo: %q", sent)
	}
	if got := f.byID(dup.Id); got.Answer != "" || got.MergedInto != it.Id {
		t.Fatalf("merged one after the undo = %v", got)
	}

	dismiss()
	time.Sleep(100 * time.Millisecond)
	if sent := f.chat.took(); len(sent) != 0 {
		t.Fatalf("told at once: %q", sent)
	}
	forward(time.Minute)
	f.ag.set(f.bus, a)
	f.ag.set(f.bus, b)
	f.until("both are told", func() bool { return f.byID(it.Id).AnswerSent && f.byID(dup.Id).AnswerSent })
	sent := strings.Join(f.chat.took(), "\n---\n")
	if strings.Count(sent, dismissedText) != 2 || !strings.Contains(sent, `agt_1: Answer from the board to "Approve it?"`) || !strings.Contains(sent, "agt_2: ") || strings.Contains(sent, "aven board close") {
		t.Fatalf("sent = %s", sent)
	}
	if got := f.byID(it.Id); !got.Dismissed || got.ClosedAtUnixMs == 0 {
		t.Fatalf("after telling = %v", got)
	}

	// One that has its answer waits no longer.
	answered := add(who, "Which name?", "")
	if _, err := s.Answer(ctx, board.Caller{}, &avenv1.AnswerBoardItemRequest{ItemId: answered.Id, Text: "aven"}); err != nil {
		t.Fatal(err)
	}
	if got, err := s.Dismiss(ctx, board.Caller{}, answered.Id); err != nil || got.Answer != "aven" || got.AnswerToAgentId != "" {
		t.Fatalf("dismissed an answered one = %v, %v", got, err)
	}
}

// A dismissed point is not filed again, also once it left Done; reopening it
// lifts that.
func TestBoardDismissStaysDismissed(t *testing.T) {
	a, who := asker("agt_1")
	b, whoB := asker("agt_2")
	f := newBoard(t, a, b)
	s, forward := f.clocked()
	ctx := context.Background()
	note := func(kind avenv1.BoardItemKind, title string) []*avenv1.BoardItem {
		t.Helper()
		s.NotePoint(ctx, "agt_1", &avenv1.AddBoardItemRequest{Kind: kind, Title: title}, "x")
		forward(time.Hour)
		s.FilePoints(ctx)
		var open []*avenv1.BoardItem
		for _, it := range f.list(proto.String("prj_1")).Items {
			if it.ClosedAtUnixMs == 0 {
				open = append(open, it)
			}
		}
		return open
	}
	// "I need the log from you": filed as an action, but the agent waits.
	got := note(action, "Please send me the log.")
	if len(got) != 1 || !got[0].Source.FromReply || got[0].Blocks != "" {
		t.Fatalf("filed = %v", got)
	}
	it, err := s.Dismiss(ctx, board.Caller{}, got[0].Id)
	if err != nil || it.AnswerToAgentId != "agt_1" {
		t.Fatalf("dismissed = %v, %v", it, err)
	}
	if got = note(action, "please send me the log"); len(got) != 0 {
		t.Fatalf("filed again: %v", got)
	}
	if _, err := s.Add(ctx, who, &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: action, Title: "Please send me the log", DuplicateOf: it.Id}); err == nil || !strings.Contains(err.Error(), "decide yourself") {
		t.Fatalf("added again: %v", err)
	}
	// Another point, and another agent's, are their own.
	if got = note(action, "Please send me the config."); len(got) != 1 {
		t.Fatalf("another point: %v", got)
	}
	if _, err := s.Add(ctx, whoB, &avenv1.AddBoardItemRequest{ProjectId: "prj_1", Kind: action, Title: "Please send me the log"}); err != nil {
		t.Fatal(err)
	}

	if _, err := s.Update(ctx, &avenv1.UpdateBoardItemRequest{ItemId: it.Id, ColumnId: proto.String("")}); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Close(ctx, board.Caller{}, &avenv1.CloseBoardItemRequest{ItemId: it.Id}); err != nil {
		t.Fatal(err)
	}
	if got = note(action, "Please send me the log."); len(got) != 3 {
		t.Fatalf("not filed after reopening and closing: %v", got)
	}
	for _, x := range got {
		if x.Source.AgentId == "agt_1" {
			if _, err := s.Dismiss(ctx, board.Caller{}, x.Id); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err := s.ClearHistory(ctx, "prj_1"); err != nil {
		t.Fatal(err)
	}
	if got = note(action, "Please send me the log."); len(got) != 1 {
		t.Fatalf("filed again after clearing: %v", got)
	}
}

package projects

import (
	"context"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func sortOrders[T interface {
	GetId() string
	GetSortOrder() int64
}](list []T) map[string]int64 {
	out := map[string]int64{}
	for _, x := range list {
		out[x.GetId()] = x.GetSortOrder()
	}
	return out
}

func TestReorderHandlers(t *testing.T) {
	f := newFixture(t, Options{})
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	a := f.add(t, newRepo(t, "alpha"))
	b := f.add(t, newRepo(t, "beta"))
	cp := f.add(t, newRepo(t, "gamma"))
	if a.GetSortOrder() != 0 {
		t.Fatalf("new project sort_order = %d, want 0 (never placed)", a.GetSortOrder())
	}

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	events := f.bus.Subscribe(ctx)

	// Projects: gamma, alpha placed; beta left out keeps 0.
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReorderProjects{ReorderProjects: &avenv1.ReorderProjectsRequest{ProjectIds: []string{cp.Id, a.Id}}}})
	if r.GetError() != nil {
		t.Fatalf("reorder_projects: %v", r.GetError())
	}
	list, err := f.svc.ListProjects(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if got := sortOrders(list); got[cp.Id] != 1 || got[a.Id] != 2 || got[b.Id] != 0 {
		t.Fatalf("sort orders after reorder: %v", got)
	}
	seen := map[string]int64{}
	for len(seen) < 2 {
		e, ok := <-events
		if !ok {
			t.Fatalf("project_upserted events: got %v", seen)
		}
		if p := e.GetProjectUpserted(); p != nil {
			seen[p.Id] = p.SortOrder
		}
	}
	if seen[cp.Id] != 1 || seen[a.Id] != 2 {
		t.Fatalf("project_upserted: %v", seen)
	}

	// Refusals change nothing.
	for name, req := range map[string]*avenv1.ReorderProjectsRequest{
		"duplicate": {ProjectIds: []string{a.Id, a.Id}},
		"empty id":  {ProjectIds: []string{""}},
	} {
		r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReorderProjects{ReorderProjects: req}})
		if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Fatalf("%s: %v", name, r)
		}
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReorderProjects{ReorderProjects: &avenv1.ReorderProjectsRequest{ProjectIds: []string{b.Id, "prj_nope"}}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown project: %v", r)
	}
	if p, _ := f.svc.project(ctx, b.Id); p.GetSortOrder() != 0 {
		t.Fatalf("a refused reorder placed beta: %d", p.GetSortOrder())
	}

	// Worktrees: within one project.
	w1 := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: a.Id, Name: "one"})
	w2 := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: a.Id, Name: "two"})
	other := f.create(t, &avenv1.CreateWorktreeRequest{ProjectId: b.Id, Name: "elsewhere"})
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReorderWorktrees{ReorderWorktrees: &avenv1.ReorderWorktreesRequest{ProjectId: a.Id, WorktreeIds: []string{w2.Id, w1.Id}}}})
	if r.GetError() != nil {
		t.Fatalf("reorder_worktrees: %v", r.GetError())
	}
	got := sortOrders(f.list(t, a.Id))
	if got[w2.Id] != 1 || got[w1.Id] != 2 {
		t.Fatalf("worktree sort orders: %v", got)
	}
	for {
		e, ok := <-events
		if !ok {
			t.Fatal("no worktree_upserted event")
		}
		// Skips the events of the creates above.
		if w := e.GetWorktreeUpserted(); w != nil && w.Id == w2.Id && w.SortOrder == 1 {
			break
		}
	}

	// A worktree of another project cannot be placed in this one.
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReorderWorktrees{ReorderWorktrees: &avenv1.ReorderWorktreesRequest{ProjectId: a.Id, WorktreeIds: []string{other.Id, w1.Id}}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("cross-project reorder: %v", r)
	}
	if got := sortOrders(f.list(t, b.Id)); got[other.Id] != 0 {
		t.Fatalf("cross-project reorder placed the other worktree: %v", got)
	}
	if got := sortOrders(f.list(t, a.Id)); got[w1.Id] != 2 {
		t.Fatalf("a refused reorder changed the order: %v", got)
	}
}

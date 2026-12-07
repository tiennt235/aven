// Package github tracks the GitHub pull request of every worktree branch:
// state, checks, reviews and mergeability. It polls GitHub's GraphQL API,
// serves get_github_status, list/refresh/create_pull_request(s) and
// get_check_log, and publishes pull_request_upserted events.
//
// Tokens come from GITHUB_TOKEN or the gh CLI on every use; the daemon
// never stores them.
package github

import (
	"context"
	"sort"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Worktrees is the part of *projects.Service this package uses.
type Worktrees interface {
	ListProjects(ctx context.Context) ([]*avenv1.Project, error)
	ListWorktrees(ctx context.Context, req *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error)
}

// Options configures the service.
type Options struct {
	// APIURL overrides https://api.github.com (tests point it at httptest).
	APIURL string
}

// entry is the cached state of one worktree.
type entry struct {
	item   *avenv1.WorktreePullRequest // never mutated once stored
	checks []check                     // every check of the PR head
}

// Service is safe for concurrent use.
type Service struct {
	bus  *events.Bus
	wts  Worktrees
	opts Options
	api  *client

	// Timing; tests shorten these before calling Run.
	now      func() time.Time
	slow     time.Duration // poll interval
	fast     time.Duration // poll interval while a check is pending
	debounce time.Duration // delay after a worktree_upserted event
	listWait time.Duration // how long a first list waits for the first fetch

	fetchSem chan struct{} // held while fetching: one fetch at a time
	wake     chan struct{} // tells Run the cache changed outside its loop

	mu       sync.Mutex
	cache    map[string]*entry // by worktree id
	fullGen  int               // completed fetches of every worktree
	lastFull time.Time
}

// New returns the service. Call Run to start polling.
func New(bus *events.Bus, wts Worktrees, opts Options) *Service {
	s := &Service{
		bus:      bus,
		wts:      wts,
		opts:     opts,
		now:      time.Now,
		slow:     60 * time.Second,
		fast:     15 * time.Second,
		debounce: time.Second,
		listWait: 10 * time.Second,
		fetchSem: make(chan struct{}, 1),
		wake:     make(chan struct{}, 1),
		cache:    map[string]*entry{},
	}
	s.api = newClient(opts.APIURL, func() time.Time { return s.now() })
	return s
}

// Register serves the GitHub calls on s.
func (s *Service) Register(srv *rpc.Server) {
	srv.Unary("get_github_status", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_GithubStatus{GithubStatus: s.Status(ctx)}}, nil
	})
	srv.Unary("list_pull_requests", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		items := s.ListPullRequests(ctx, f.GetListPullRequests().GetProjectId())
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_WorktreePullRequestList{
			WorktreePullRequestList: &avenv1.WorktreePullRequestList{Items: items},
		}}, nil
	})
	srv.Unary("refresh_pull_requests", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetRefreshPullRequests()
		return nil, s.refresh(ctx, scope{projectID: req.GetProjectId(), worktreeID: req.GetWorktreeId()})
	})
	srv.Unary("create_pull_request", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		pr, err := s.CreatePullRequest(ctx, f.GetCreatePullRequest())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_PullRequest{PullRequest: pr}}, nil
	})
	srv.Unary("get_check_log", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		log, err := s.GetCheckLog(ctx, f.GetGetCheckLog())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_CheckLog{CheckLog: log}}, nil
	})
}

// Run polls until ctx is done: every slow interval, every fast interval
// while a PR has pending checks, soon after a worktree is created or
// changed, and never before a rate limit resets.
func (s *Service) Run(ctx context.Context) {
	evs := s.bus.Subscribe(ctx)
	for ctx.Err() == nil {
		_ = s.refresh(ctx, scope{})
		evs = s.waitNext(ctx, evs)
	}
}

// waitNext blocks until the next poll is due and returns the event
// channel to keep using.
func (s *Service) waitNext(ctx context.Context, evs <-chan *avenv1.Event) <-chan *avenv1.Event {
	deadline := s.nextPoll()
	timer := time.NewTimer(deadline.Sub(s.now()))
	defer timer.Stop()
	reset := func(d time.Time) {
		if d.Before(deadline) {
			deadline = d
			timer.Reset(d.Sub(s.now()))
		}
	}
	for {
		select {
		case <-ctx.Done():
			return evs
		case <-timer.C:
			return evs
		case <-s.wake:
			// A handler refreshed: checks may now be pending.
			reset(s.nextPoll())
		case ev, ok := <-evs:
			if !ok {
				// Dropped by the bus for falling behind: we may have missed
				// worktree changes, so poll now.
				if ctx.Err() != nil {
					return evs
				}
				return s.bus.Subscribe(ctx)
			}
			if ev.GetWorktreeUpserted() != nil {
				reset(s.now().Add(s.debounce))
			}
		}
	}
}

// nextPoll returns when the next full fetch is due.
func (s *Service) nextPoll() time.Time {
	s.mu.Lock()
	interval := s.slow
	for _, e := range s.cache {
		if pr := e.item.GetPullRequest(); pr.GetState() == avenv1.PullRequestState_PULL_REQUEST_STATE_OPEN && pr.GetChecksPending() > 0 {
			interval = s.fast
			break
		}
	}
	next := s.lastFull.Add(interval)
	s.mu.Unlock()
	if until := s.api.backoff(); until.After(next) {
		next = until
	}
	return next
}

// ListPullRequests returns the cached state of every worktree (of one
// project when projectID is set). The first call, before any fetch has
// finished, waits a bounded time for one.
func (s *Service) ListPullRequests(ctx context.Context, projectID string) []*avenv1.WorktreePullRequest {
	s.mu.Lock()
	gen := s.fullGen
	s.mu.Unlock()
	if gen == 0 {
		done := make(chan struct{})
		go func() {
			defer close(done)
			// Not tied to ctx: a client giving up should not waste the fetch.
			fctx, cancel := context.WithTimeout(context.Background(), 2*time.Minute)
			defer cancel()
			s.ensureFull(fctx, gen)
		}()
		wait := time.NewTimer(s.listWait)
		defer wait.Stop()
		select {
		case <-done:
		case <-wait.C:
		case <-ctx.Done():
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	var items []*avenv1.WorktreePullRequest
	for _, e := range s.cache {
		if projectID == "" || e.item.ProjectId == projectID {
			items = append(items, proto.Clone(e.item).(*avenv1.WorktreePullRequest))
		}
	}
	sortItems(items)
	return items
}

func sortItems(items []*avenv1.WorktreePullRequest) {
	sort.Slice(items, func(i, j int) bool {
		a, b := items[i], items[j]
		if a.ProjectId != b.ProjectId {
			return a.ProjectId < b.ProjectId
		}
		if a.Branch != b.Branch {
			return a.Branch < b.Branch
		}
		return a.WorktreeId < b.WorktreeId
	})
}

// scope limits a fetch; the zero value fetches every worktree.
type scope struct {
	projectID  string
	worktreeID string
}

func (sc scope) full() bool { return sc.projectID == "" && sc.worktreeID == "" }

func (s *Service) acquire(ctx context.Context) error {
	select {
	case s.fetchSem <- struct{}{}:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (s *Service) release() { <-s.fetchSem }

// refresh fetches the worktrees in sc now and publishes what changed.
func (s *Service) refresh(ctx context.Context, sc scope) error {
	if err := s.acquire(ctx); err != nil {
		return err
	}
	defer s.release()
	return s.fetch(ctx, sc)
}

// ensureFull fetches everything unless a full fetch finished after gen.
func (s *Service) ensureFull(ctx context.Context, gen int) {
	if s.acquire(ctx) != nil {
		return
	}
	defer s.release()
	s.mu.Lock()
	done := s.fullGen != gen
	s.mu.Unlock()
	if !done {
		_ = s.fetch(ctx, scope{})
	}
}

type target struct {
	project *avenv1.Project
	wt      *avenv1.Worktree
	e       *entry
}

// fetch does the work of refresh; the caller holds fetchSem.
func (s *Service) fetch(ctx context.Context, sc scope) error {
	projects, err := s.wts.ListProjects(ctx)
	if err != nil {
		return err
	}
	wts, err := s.wts.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{ProjectId: sc.projectID})
	if err != nil {
		return err
	}
	if sc.worktreeID != "" {
		wts = filterWorktree(wts, sc.worktreeID)
		if len(wts) == 0 {
			return rpc.NotFound("worktree %q not found", sc.worktreeID)
		}
	}
	byID := map[string]*avenv1.Project{}
	for _, p := range projects {
		byID[p.Id] = p
	}

	now := s.now().UnixMilli()
	repos := map[string]string{} // project id → owner/name
	byRepo := map[string][]*target{}
	var all []*target
	for _, wt := range wts {
		p := byID[wt.ProjectId]
		if p == nil {
			continue
		}
		repo, ok := repos[p.Id]
		if !ok {
			repo = originRepo(ctx, p.Path)
			repos[p.Id] = repo
		}
		t := &target{project: p, wt: wt, e: &entry{item: &avenv1.WorktreePullRequest{
			WorktreeId:      wt.Id,
			ProjectId:       wt.ProjectId,
			Repo:            repo,
			Branch:          wt.Branch,
			FetchedAtUnixMs: now,
		}}}
		all = append(all, t)
		// Detached HEADs, the base branch itself and non-GitHub repos have
		// no PR to look up.
		if repo != "" && wt.Branch != "" && wt.Branch != p.DefaultBaseBranch {
			byRepo[repo] = append(byRepo[repo], t)
		}
	}

	auth := newResolver()
	for repo, ts := range byRepo {
		owner, _, _ := strings.Cut(repo, "/")
		var results map[string]prResult
		token, err := auth.token(ctx, owner)
		if err == nil {
			branches := make([]string, len(ts))
			for i, t := range ts {
				branches[i] = t.wt.Branch
			}
			results, err = s.api.fetchRepo(ctx, token, repo, branches)
		}
		for _, t := range ts {
			if err != nil {
				t.e.item.Error = err.Error()
				// Keep showing the last known PR while GitHub is unreachable.
				if old := s.cached(t.wt.Id); old != nil && old.item.Branch == t.wt.Branch {
					t.e.item.PullRequest, t.e.checks = old.item.PullRequest, old.checks
				}
				continue
			}
			r := results[t.wt.Branch]
			t.e.item.PullRequest, t.e.checks = r.pr, r.checks
		}
	}
	if ctx.Err() != nil {
		// Cancelled mid-way: the errors say nothing about GitHub.
		return ctx.Err()
	}
	s.store(sc, all)
	return nil
}

func filterWorktree(wts []*avenv1.Worktree, id string) []*avenv1.Worktree {
	for _, wt := range wts {
		if wt.Id == id {
			return []*avenv1.Worktree{wt}
		}
	}
	return nil
}

func (s *Service) cached(worktreeID string) *entry {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.cache[worktreeID]
}

// store saves fetched entries, forgets worktrees that are gone from sc and
// publishes the items that changed.
func (s *Service) store(sc scope, ts []*target) {
	var changed []*avenv1.WorktreePullRequest
	s.mu.Lock()
	seen := map[string]bool{}
	for _, t := range ts {
		id := t.wt.Id
		seen[id] = true
		if old := s.cache[id]; old == nil || !sameItem(old.item, t.e.item) {
			changed = append(changed, t.e.item)
		}
		s.cache[id] = t.e
	}
	if sc.worktreeID == "" {
		for id, e := range s.cache {
			if !seen[id] && (sc.projectID == "" || e.item.ProjectId == sc.projectID) {
				delete(s.cache, id)
			}
		}
	}
	if sc.full() {
		s.fullGen++
		s.lastFull = s.now()
	}
	s.mu.Unlock()

	sortItems(changed)
	for _, it := range changed {
		s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_PullRequestUpserted{PullRequestUpserted: it}})
	}
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

// sameItem compares two items ignoring fetched_at.
func sameItem(a, b *avenv1.WorktreePullRequest) bool {
	a = proto.Clone(a).(*avenv1.WorktreePullRequest)
	b = proto.Clone(b).(*avenv1.WorktreePullRequest)
	a.FetchedAtUnixMs, b.FetchedAtUnixMs = 0, 0
	return proto.Equal(a, b)
}

// Status reports how the daemon would authenticate right now.
func (s *Service) Status(ctx context.Context) *avenv1.GitHubStatus {
	auth := newResolver()
	st := &avenv1.GitHubStatus{Source: auth.source()}
	if auth.source() == "env" {
		var user struct {
			Login string `json:"login"`
		}
		if err := s.api.rest(ctx, auth.env, "GET", "/user", nil, &user); err != nil {
			st.Source, st.Error = "", "GITHUB_TOKEN: "+err.Error()
			return st
		}
		st.Authenticated, st.Login, st.Logins = true, user.Login, []string{user.Login}
		return st
	}
	active, logins, err := auth.accounts(ctx)
	if err == nil {
		_, err = auth.token(ctx, "")
	}
	if err != nil {
		st.Source, st.Error = "", err.Error()
		return st
	}
	st.Authenticated, st.Login, st.Logins = true, active, logins
	return st
}

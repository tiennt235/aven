package orchestration

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/skills"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// ---- fakes

type fakeProjects struct {
	mu       sync.Mutex
	projects []*avenv1.Project
	wts      []*avenv1.Worktree
	created  []*avenv1.CreateWorktreeRequest
	removed  []*avenv1.RemoveWorktreeRequest
	unmerged map[string]bool
}

func (p *fakeProjects) ListProjects(context.Context) ([]*avenv1.Project, error) {
	return p.projects, nil
}
func (p *fakeProjects) AddProject(_ context.Context, r *avenv1.AddProjectRequest) (*avenv1.Project, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	pr := &avenv1.Project{Id: "prj_new", Name: r.Name, Path: r.Path}
	p.projects = append(p.projects, pr)
	return pr, nil
}
func (p *fakeProjects) ListWorktrees(context.Context, *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]*avenv1.Worktree(nil), p.wts...), nil
}
func (p *fakeProjects) CreateWorktree(_ context.Context, r *avenv1.CreateWorktreeRequest) (*avenv1.Worktree, error) {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.created = append(p.created, r)
	wt := &avenv1.Worktree{Id: fmt.Sprintf("wt_new%d", len(p.created)), ProjectId: r.ProjectId, Path: "/w/" + r.Name, Branch: r.Name}
	p.wts = append(p.wts, wt)
	return wt, nil
}
func (p *fakeProjects) RemoveWorktree(_ context.Context, r *avenv1.RemoveWorktreeRequest) error {
	p.mu.Lock()
	defer p.mu.Unlock()
	p.removed = append(p.removed, r)
	return nil
}
func (p *fakeProjects) BranchMerged(_ context.Context, id string) (bool, string, error) {
	return !p.unmerged[id], "master", nil
}

type fakeAgents struct {
	mu      sync.Mutex
	bus     *events.Bus
	agents  map[string]*avenv1.Agent
	started []*avenv1.StartAgentRequest
	stopped []string
	// stoppedBy: agent → the agent StopBy named.
	stoppedBy map[string]string
	profiles  map[string]bool
	n         int
}

func (a *fakeAgents) Start(_ context.Context, r *avenv1.StartAgentRequest) (*avenv1.Agent, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.n++
	a.started = append(a.started, r)
	ag := &avenv1.Agent{Id: fmt.Sprintf("agt_w%d", a.n), Kind: r.Kind, WorktreeId: r.WorktreeId, SessionId: fmt.Sprintf("ses_w%d", a.n),
		Status: avenv1.AgentStatus_AGENT_STATUS_STARTING, ParentAgentId: r.ParentAgentId, Profile: r.Profile}
	a.agents[ag.Id] = ag
	return proto.Clone(ag).(*avenv1.Agent), nil
}
func (a *fakeAgents) Stop(_ context.Context, id string) error {
	a.mu.Lock()
	a.stopped = append(a.stopped, id)
	a.mu.Unlock()
	a.set(id, avenv1.AgentStatus_AGENT_STATUS_DONE, "stopped")
	return nil
}
func (a *fakeAgents) StopBy(ctx context.Context, id, by string) error {
	a.mu.Lock()
	if a.stoppedBy == nil {
		a.stoppedBy = map[string]string{}
	}
	a.stoppedBy[id] = by
	a.agents[id].StoppedByAgentId = by
	a.mu.Unlock()
	return a.Stop(ctx, id)
}
func (a *fakeAgents) Get(_ context.Context, id string) (*avenv1.Agent, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	ag, ok := a.agents[id]
	if !ok {
		return nil, rpc.NotFound("agent %q not found", id)
	}
	return proto.Clone(ag).(*avenv1.Agent), nil
}
func (a *fakeAgents) List(_ context.Context, worktreeID string, _ bool) ([]*avenv1.Agent, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	var out []*avenv1.Agent
	for _, ag := range a.agents {
		if worktreeID == "" || ag.WorktreeId == worktreeID {
			out = append(out, proto.Clone(ag).(*avenv1.Agent))
		}
	}
	return out, nil
}
func (a *fakeAgents) Profile(name string) (*avenv1.AgentProfile, error) {
	if a.profiles[name] {
		return &avenv1.AgentProfile{Name: name}, nil
	}
	return nil, rpc.NotFound("no profile %q", name)
}
func (a *fakeAgents) add(ag *avenv1.Agent) {
	a.mu.Lock()
	a.agents[ag.Id] = ag
	a.mu.Unlock()
}

// set changes an agent's status and publishes it, as agents.Service does.
func (a *fakeAgents) set(id string, st avenv1.AgentStatus, detail string) {
	a.mu.Lock()
	ag := a.agents[id]
	ag.Status, ag.StatusDetail, ag.UpdatedAtUnixMs = st, detail, time.Now().UnixMilli()
	c := proto.Clone(ag).(*avenv1.Agent)
	a.mu.Unlock()
	a.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentUpserted{AgentUpserted: c}})
}

type fakeTerms struct {
	mu       sync.Mutex
	sessions map[string]*avenv1.Session
	writes   map[string][]string
	killed   []string
	// closing: sessions CloseWhenExited was called for.
	closing []string
	// typed: user input per session (UserInput).
	typedAt map[string]time.Time
	drafts  map[string]bool
	n       int
	// logged: sessions created with CreateOptions.Log.
	logged []string
	// legacy: sessions without a token (handed over from a daemon before
	// tokens). Every other session's token is tokenOf(id).
	legacy map[string]bool
}

func tokenOf(sessionID string) string { return "tok-" + sessionID }

func (t *fakeTerms) Authenticate(id, token string) (bool, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.sessions[id]; !ok {
		return false, rpc.NotFound("session %q not found", id)
	}
	if t.legacy[id] {
		if token != "" {
			return true, sessions.ErrBadToken
		}
		return true, nil
	}
	if token != tokenOf(id) {
		return false, sessions.ErrBadToken
	}
	return false, nil
}

// Create records a running session; like sessions.Manager it keeps the
// parent only when that is a live session of the same worktree.
func (t *fakeTerms) Create(_ context.Context, o sessions.CreateOptions) (*avenv1.Session, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.n++
	s := &avenv1.Session{Id: fmt.Sprintf("ses_t%d", t.n), WorktreeId: o.WorktreeID, Cwd: o.Cwd, Title: o.Title,
		State: avenv1.SessionState_SESSION_STATE_RUNNING}
	if p, ok := t.sessions[o.ParentSessionID]; ok && p.WorktreeId == o.WorktreeID && p.State != avenv1.SessionState_SESSION_STATE_EXITED {
		s.ParentSessionId = p.Id
		s.AutoClose = o.AutoClose
	}
	t.sessions[s.Id] = s
	if o.Log {
		t.logged = append(t.logged, s.Id)
	}
	return proto.Clone(s).(*avenv1.Session), nil
}

func (t *fakeTerms) Get(id string) (*avenv1.Session, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	s, ok := t.sessions[id]
	if !ok {
		return nil, rpc.NotFound("session %q not found", id)
	}
	return s, nil
}
func (t *fakeTerms) Write(id string, data []byte) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.writes[id] = append(t.writes[id], string(data))
	return nil
}

// Submit records what the session writes: the text, then Enter on its own.
func (t *fakeTerms) Submit(id string, text []byte) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if len(text) > 0 {
		t.writes[id] = append(t.writes[id], string(text))
	}
	t.writes[id] = append(t.writes[id], "\r")
	return nil
}
func (t *fakeTerms) Kill(id string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.killed = append(t.killed, id)
	return nil
}
func (t *fakeTerms) CloseWhenExited(id string) error {
	t.mu.Lock()
	defer t.mu.Unlock()
	if _, ok := t.sessions[id]; !ok {
		return rpc.NotFound("session %q not found", id)
	}
	t.closing = append(t.closing, id)
	return nil
}
func (t *fakeTerms) List(worktreeID string) []*avenv1.Session {
	t.mu.Lock()
	defer t.mu.Unlock()
	var out []*avenv1.Session
	for _, s := range t.sessions {
		if worktreeID == "" || s.WorktreeId == worktreeID {
			out = append(out, s)
		}
	}
	return out
}
func (t *fakeTerms) UserInput(id string) (time.Time, bool, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	return t.typedAt[id], t.drafts[id], nil
}
func (t *fakeTerms) userTyped(id string, at time.Time, draft bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.typedAt[id], t.drafts[id] = at, draft
}
func (t *fakeTerms) written(id string) []string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return append([]string(nil), t.writes[id]...)
}

type fixture struct {
	s     *Service
	bus   *events.Bus
	proj  *fakeProjects
	ag    *fakeAgents
	terms *fakeTerms
	free  uint64
}

// newFixture: project prj_1 with main checkout wt_main and worktree
// wt_coord, where coordinator agent agt_coord (IDLE) runs in ses_coord.
// A plain shell ses_shell runs in wt_coord too.
func newFixture(t *testing.T, opts Options) *fixture {
	t.Helper()
	bus := events.New()
	f := &fixture{
		bus: bus,
		proj: &fakeProjects{
			projects: []*avenv1.Project{{Id: "prj_1", Name: "aven", DefaultBaseBranch: "master"}},
			wts: []*avenv1.Worktree{
				{Id: "wt_main", ProjectId: "prj_1", Path: "/r/aven", Branch: "master", IsMain: true},
				{Id: "wt_coord", ProjectId: "prj_1", Path: "/w/coord", Branch: "coord"},
			},
			unmerged: map[string]bool{},
		},
		ag:    &fakeAgents{bus: bus, agents: map[string]*avenv1.Agent{}, profiles: map[string]bool{"reviewer": true}},
		terms: &fakeTerms{sessions: map[string]*avenv1.Session{}, writes: map[string][]string{}, typedAt: map[string]time.Time{}, drafts: map[string]bool{}, legacy: map[string]bool{}},
		free:  8 << 30,
	}
	f.ag.add(&avenv1.Agent{Id: "agt_coord", Kind: "claude-code", WorktreeId: "wt_coord", SessionId: "ses_coord", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE})
	f.terms.sessions["ses_coord"] = &avenv1.Session{Id: "ses_coord", WorktreeId: "wt_coord", AgentId: "agt_coord"}
	f.terms.sessions["ses_shell"] = &avenv1.Session{Id: "ses_shell", WorktreeId: "wt_coord"}
	opts.FreeMemory = func() (uint64, bool) { return f.free, true }
	if opts.SelfCloseDelay == 0 {
		opts.SelfCloseDelay = 20 * time.Millisecond
	}
	if opts.TypingQuiet == 0 {
		opts.TypingQuiet = 50 * time.Millisecond
	}
	if opts.QuietIdleGrace == 0 {
		opts.QuietIdleGrace = 50 * time.Millisecond
	}
	if opts.SkillDirs == (skills.Dirs{}) {
		opts.SkillDirs = skills.Dirs{Claude: t.TempDir(), Codex: t.TempDir()}
	}
	s, err := New(context.Background(), store.OpenTest(t), bus, f.proj, f.ag, f.terms, opts)
	if err != nil {
		t.Fatal(err)
	}
	f.s = s
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	go s.Run(ctx)
	time.Sleep(10 * time.Millisecond) // Run subscribed
	return f
}

var coord = &avenv1.AgentCaller{SessionId: "ses_coord", AgentId: "agt_coord"}

// coordFromTerminal is coord as the CLI in its terminal sends it, for calls
// that do not go through fixture.cmd.
var coordFromTerminal = &avenv1.AgentCaller{SessionId: "ses_coord", AgentId: "agt_coord", SessionToken: tokenOf("ses_coord")}

// cmd runs req as who from its terminal: like the CLI there, it sends the
// terminal's token (the agent's terminal's, for an agent alone). Tests of
// a missing or wrong token call Service.Command themselves.
func (f *fixture) cmd(t *testing.T, who *avenv1.AgentCaller, req *avenv1.AgentCommandRequest) (*avenv1.ServerFrame, error) {
	t.Helper()
	who = proto.Clone(who).(*avenv1.AgentCaller)
	if !who.GetUser() && who.GetSessionToken() == "" {
		sid := who.GetSessionId()
		if sid == "" && who.GetAgentId() != "" {
			if a, err := f.ag.Get(context.Background(), who.GetAgentId()); err == nil {
				sid = a.GetSessionId()
			}
		}
		f.terms.mu.Lock()
		legacy := f.terms.legacy[sid]
		f.terms.mu.Unlock()
		if sid != "" && !legacy {
			who.SessionToken = tokenOf(sid)
		}
	}
	req.Caller = who
	return f.s.Command(context.Background(), req)
}

func (f *fixture) mustCmd(t *testing.T, who *avenv1.AgentCaller, req *avenv1.AgentCommandRequest) *avenv1.ServerFrame {
	t.Helper()
	fr, err := f.cmd(t, who, req)
	if err != nil {
		t.Fatal(err)
	}
	return fr
}

func workerStart(r *avenv1.WorkerStart) *avenv1.AgentCommandRequest {
	return &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_WorkerStart{WorkerStart: r}}
}

func sendMsg(r *avenv1.SendOrchestrationMessage) *avenv1.AgentCommandRequest {
	return &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_SendMessage{SendMessage: r}}
}

func check() *avenv1.AgentCommandRequest {
	return &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_CheckMessages{CheckMessages: &avenv1.CheckOrchestrationMessages{}}}
}

// startWorker starts a worker of coordinator who and returns its dispatch
// and caller.
func (f *fixture) startWorker(t *testing.T, who *avenv1.AgentCaller, title string) (*avenv1.Dispatch, *avenv1.AgentCaller) {
	t.Helper()
	d := f.mustCmd(t, who, workerStart(&avenv1.WorkerStart{TaskTitle: title, Spec: "Do the thing."})).GetDispatch()
	a, _ := f.ag.Get(context.Background(), d.GetWorkerAgentId())
	f.terms.mu.Lock()
	f.terms.sessions[a.GetSessionId()] = &avenv1.Session{Id: a.GetSessionId(), WorktreeId: a.GetWorktreeId(), AgentId: a.GetId()}
	f.terms.mu.Unlock()
	return d, &avenv1.AgentCaller{SessionId: a.GetSessionId(), AgentId: a.GetId()}
}

func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// ---- tests

func TestWorkerStartCreatesWorktreeAndAgent(t *testing.T) {
	f := newFixture(t, Options{})
	d, _ := f.startWorker(t, coord, "Fix the login page!")
	if d.GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_RUNNING || d.GetDepth() != 1 || d.GetCoordinatorAgentId() != "agt_coord" {
		t.Fatalf("dispatch = %v", d)
	}
	cr := f.proj.created[0]
	if cr.GetProjectId() != "prj_1" || !cr.GetRunSetup() || !strings.HasPrefix(cr.GetName(), "fix-the-login-page-") {
		t.Fatalf("create = %v", cr)
	}
	st := f.ag.started[0]
	if st.GetKind() != "claude-code" || st.GetParentAgentId() != "agt_coord" || st.GetWorktreeId() != d.GetWorktreeId() {
		t.Fatalf("start = %v", st)
	}
	if !strings.HasPrefix(st.GetPrompt(), "You are a worker agent") || !strings.Contains(st.GetPrompt(), d.GetId()) ||
		!strings.Contains(st.GetPrompt(), "aven orchestration worker-done") || !strings.HasSuffix(st.GetPrompt(), "=== TASK ===\nDo the thing.") {
		t.Fatalf("prompt = %q", st.GetPrompt())
	}

	// current worktree, a profile, and a named worktree.
	f.mustCmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s", Worktree: "current", Agent: "reviewer"}))
	if st := f.ag.started[1]; st.GetWorktreeId() != "wt_coord" || st.GetProfile() != "reviewer" || st.GetKind() != "" {
		t.Fatalf("start = %v", st)
	}
	f.mustCmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s", Worktree: "/w/coord/sub/dir", Agent: "codex"}))
	if st := f.ag.started[2]; st.GetWorktreeId() != "wt_coord" || st.GetKind() != "codex" {
		t.Fatalf("start = %v", st)
	}
	if _, err := f.cmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s", Agent: "nope"})); err == nil {
		t.Fatal("unknown --agent accepted")
	}
	if _, err := f.cmd(t, coord, workerStart(&avenv1.WorkerStart{Spec: "s"})); err == nil {
		t.Fatal("worker without a title accepted")
	}
	if len(f.proj.created) != 1 {
		t.Fatalf("refused starts created worktrees: %v", f.proj.created)
	}
}

func TestWorkerDoneNotifiesIdleCoordinator(t *testing.T) {
	f := newFixture(t, Options{})
	d, worker := f.startWorker(t, coord, "Task A")
	m := f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{
		Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE, Body: "Did it.", ReportPath: "/tmp/r.md",
	})).GetOrchestrationMessage()
	if m.GetToAgentId() != "agt_coord" || m.GetDispatchId() != d.GetId() || m.GetSubject() != "Done: Task A" {
		t.Fatalf("message = %v", m)
	}
	eventually(t, "notice typed", func() bool { return len(f.terms.written("ses_coord")) == 2 })
	if w := f.terms.written("ses_coord"); w[0] != NoticeText(1, 0) || w[1] != "\r" {
		t.Fatalf("typed %q", w)
	}
	list, _ := f.s.ListDispatches(context.Background(), "agt_coord")
	if list[0].GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_DONE || list[0].GetSummary() != "Did it." || list[0].GetReportPath() != "/tmp/r.md" {
		t.Fatalf("dispatch = %v", list[0])
	}
	got := f.mustCmd(t, coord, check()).GetOrchestrationMessageList().GetMessages()
	if len(got) != 1 || got[0].GetId() != m.GetId() {
		t.Fatalf("check = %v", got)
	}
	if again := f.mustCmd(t, coord, check()).GetOrchestrationMessageList().GetMessages(); len(again) != 0 {
		t.Fatalf("second check = %v", again)
	}
	// Reported once only.
	if _, err := f.cmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE, Body: "x"})); err == nil {
		t.Fatal("second worker-done accepted")
	}
	// The worker exiting afterwards changes nothing.
	f.ag.set(worker.AgentId, avenv1.AgentStatus_AGENT_STATUS_DONE, "")
	time.Sleep(20 * time.Millisecond)
	if list, _ := f.s.ListDispatches(context.Background(), ""); list[0].GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_DONE {
		t.Fatalf("dispatch = %v", list[0])
	}
}

func TestNoticeWaitsForIdleOncePerBatch(t *testing.T) {
	f := newFixture(t, Options{})
	_, worker := f.startWorker(t, coord, "Task")
	f.ag.set("agt_coord", avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
	time.Sleep(10 * time.Millisecond)
	f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_QUESTION, Body: "Which?"}))
	f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Body: "Also this."}))
	time.Sleep(30 * time.Millisecond)
	if w := f.terms.written("ses_coord"); len(w) != 0 {
		t.Fatalf("typed into a working agent: %q", w)
	}
	f.ag.set("agt_coord", avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "Allow Bash?")
	time.Sleep(20 * time.Millisecond)
	if w := f.terms.written("ses_coord"); len(w) != 0 {
		t.Fatalf("typed into a permission prompt: %q", w)
	}
	f.ag.set("agt_coord", avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
	eventually(t, "notice on idle", func() bool { return len(f.terms.written("ses_coord")) == 2 })
	if w := f.terms.written("ses_coord"); w[0] != NoticeText(2, 0) {
		t.Fatalf("typed %q", w)
	}
	// Idle again without new messages: no second notice.
	f.ag.set("agt_coord", avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
	f.ag.set("agt_coord", avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
	time.Sleep(30 * time.Millisecond)
	if w := f.terms.written("ses_coord"); len(w) != 2 {
		t.Fatalf("notice repeated: %q", w)
	}
}

func TestAskAndReply(t *testing.T) {
	f := newFixture(t, Options{})
	d, worker := f.startWorker(t, coord, "Task")
	q := f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_QUESTION, Subject: "Keep API?", Body: "Keep API?"})).GetOrchestrationMessage()
	r := f.mustCmd(t, coord, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_REPLY, ReplyTo: q.GetId(), Body: "Keep it."})).GetOrchestrationMessage()
	if r.GetToAgentId() != worker.AgentId || r.GetDispatchId() != d.GetId() || r.GetSubject() != "Re: Keep API?" {
		t.Fatalf("reply = %v", r)
	}
	got := f.mustCmd(t, worker, check()).GetOrchestrationMessageList().GetMessages()
	if len(got) != 1 || got[0].GetBody() != "Keep it." {
		t.Fatalf("worker check = %v", got)
	}
	// Coordinator → worker by dispatch id.
	m := f.mustCmd(t, coord, sendMsg(&avenv1.SendOrchestrationMessage{To: d.GetId(), Body: "Update docs too."})).GetOrchestrationMessage()
	if m.GetToAgentId() != worker.AgentId {
		t.Fatalf("to = %v", m)
	}
	// A coordinator with no coordinator of its own must name --to.
	if _, err := f.cmd(t, coord, sendMsg(&avenv1.SendOrchestrationMessage{Body: "x"})); err == nil {
		t.Fatal("message with no recipient accepted")
	}
}

func TestShellCoordinatorIsNotTypedInto(t *testing.T) {
	f := newFixture(t, Options{})
	shell := &avenv1.AgentCaller{SessionId: "ses_shell"}
	d, worker := f.startWorker(t, shell, "Task")
	if d.GetCoordinatorAgentId() != "" || d.GetCoordinatorSessionId() != "ses_shell" {
		t.Fatalf("dispatch = %v", d)
	}
	f.mustCmd(t, worker, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE, Body: "ok"}))
	time.Sleep(30 * time.Millisecond)
	// Maybe `claude` run by hand: nothing goes into that terminal, its
	// output included. The Inbox and check --wait carry the message.
	if w := f.terms.written("ses_shell"); len(w) != 0 {
		t.Fatalf("typed into a shell: %q", w)
	}
	if got := f.mustCmd(t, shell, check()).GetOrchestrationMessageList().GetMessages(); len(got) != 1 {
		t.Fatalf("check = %v", got)
	}
}

func TestWorkerExitWithoutReportFails(t *testing.T) {
	f := newFixture(t, Options{})
	d, worker := f.startWorker(t, coord, "Task B")
	f.ag.set(worker.AgentId, avenv1.AgentStatus_AGENT_STATUS_ERROR, "exited with code 1")
	eventually(t, "dispatch failed", func() bool {
		x, _ := f.s.dispatch(context.Background(), d.GetId())
		return x.GetStatus() == avenv1.DispatchStatus_DISPATCH_STATUS_FAILED
	})
	got := f.mustCmd(t, coord, check()).GetOrchestrationMessageList().GetMessages()
	if len(got) != 1 || got[0].GetType() != avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_SYSTEM ||
		got[0].GetSubject() != "Failed: Task B" || !strings.Contains(got[0].GetBody(), "exited with code 1") {
		t.Fatalf("check = %v", got)
	}

	// Stopped from the UI (stop_agent): STOPPED, not failed.
	d2, worker2 := f.startWorker(t, coord, "Task C")
	f.ag.set(worker2.AgentId, avenv1.AgentStatus_AGENT_STATUS_DONE, "stopped")
	eventually(t, "dispatch stopped", func() bool {
		x, _ := f.s.dispatch(context.Background(), d2.GetId())
		return x.GetStatus() == avenv1.DispatchStatus_DISPATCH_STATUS_STOPPED
	})
	// stop_dispatch from the coordinator.
	d3, worker3 := f.startWorker(t, coord, "Task D")
	got3 := f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StopDispatch{StopDispatch: &avenv1.StopDispatchRequest{DispatchId: d3.GetId()}}}).GetDispatch()
	if got3.GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_STOPPED || f.ag.stopped[len(f.ag.stopped)-1] != worker3.AgentId {
		t.Fatalf("stop = %v, stopped %v", got3, f.ag.stopped)
	}
}

func TestLimits(t *testing.T) {
	f := newFixture(t, Options{})
	ctx := context.Background()

	// Free memory below the threshold.
	f.free = 1 << 30
	_, err := f.cmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s"}))
	if err == nil || !strings.Contains(err.Error(), "1.0 GB free, below the 2.0 GB threshold") {
		t.Fatalf("err = %v", err)
	}
	if _, err := f.s.SetSettings(ctx, &avenv1.SetOrchestrationSettingsRequest{MinFreeMemoryBytes: proto.Uint64(512 << 20)}); err != nil {
		t.Fatal(err)
	}
	_, w1 := f.startWorker(t, coord, "t1")

	// Optional hard cap: unset by default, then 2.
	f.startWorker(t, coord, "t2")
	if _, err := f.s.SetSettings(ctx, &avenv1.SetOrchestrationSettingsRequest{MaxWorkers: proto.Uint32(2)}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.cmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t3", Spec: "s"})); err == nil || !strings.Contains(err.Error(), "2 of at most 2") {
		t.Fatalf("err = %v", err)
	}
	if _, err := f.s.SetSettings(ctx, &avenv1.SetOrchestrationSettingsRequest{MaxWorkers: proto.Uint32(0)}); err != nil {
		t.Fatal(err)
	}

	// Depth: a worker's worker is depth 2; its worker would be 3.
	_, w2 := f.startWorker(t, w1, "nested")
	if _, err := f.cmd(t, w2, workerStart(&avenv1.WorkerStart{TaskTitle: "deeper", Spec: "s"})); err == nil || !strings.Contains(err.Error(), "2 deep") {
		t.Fatalf("err = %v", err)
	}
	if p := f.ag.started[len(f.ag.started)-1].GetPrompt(); !strings.Contains(p, "may not start workers") {
		t.Fatalf("depth-2 preamble = %q", p)
	}

	// The switch: changes refused, messages still work.
	if _, err := f.s.SetSettings(ctx, &avenv1.SetOrchestrationSettingsRequest{AllowAgentActions: proto.Bool(false)}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.cmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_CreateWorktree{CreateWorktree: &avenv1.CreateWorktreeRequest{Name: "x"}}}); err == nil ||
		!strings.Contains(err.Error(), "Let agents start worktrees and agents") {
		t.Fatalf("err = %v", err)
	}
	f.mustCmd(t, w1, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE, Body: "done"}))
}

func TestRemoteDefaultsOff(t *testing.T) {
	f := newFixture(t, Options{Remote: true})
	st, _ := f.s.Settings(context.Background())
	if st.GetAllowAgentActions() || !st.GetRemote() || st.GetMinFreeMemoryBytes() != DefaultMinFreeMemory || st.GetMaxWorkers() != 0 || st.GetMaxDepth() != 2 {
		t.Fatalf("settings = %v", st)
	}
	if _, err := f.cmd(t, coord, workerStart(&avenv1.WorkerStart{TaskTitle: "t", Spec: "s"})); err == nil || !strings.Contains(err.Error(), "remote machine") {
		t.Fatalf("err = %v", err)
	}
	if _, err := f.s.SetSettings(context.Background(), &avenv1.SetOrchestrationSettingsRequest{AllowAgentActions: proto.Bool(true)}); err != nil {
		t.Fatal(err)
	}
	f.startWorker(t, coord, "t")
}

func TestRemoveWorktreeGuards(t *testing.T) {
	f := newFixture(t, Options{})
	f.proj.wts = append(f.proj.wts,
		&avenv1.Worktree{Id: "wt_dirty", ProjectId: "prj_1", Path: "/w/dirty", Branch: "dirty", Dirty: true},
		&avenv1.Worktree{Id: "wt_ahead", ProjectId: "prj_1", Path: "/w/ahead", Branch: "ahead"},
		&avenv1.Worktree{Id: "wt_done", ProjectId: "prj_1", Path: "/w/done", Branch: "done"},
	)
	f.proj.unmerged["wt_ahead"] = true
	rm := func(sel string, force bool) error {
		_, err := f.cmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_RemoveWorktree{RemoveWorktree: &avenv1.AgentRemoveWorktree{WorktreeId: sel, Force: force, DeleteBranch: true}}})
		return err
	}
	for _, c := range []struct {
		sel   string
		force bool
		want  string
	}{
		{"coord", true, "own worktree"},
		{"current", true, "own"},
		{"wt_main", true, "main checkout"},
		{"dirty", false, "uncommitted"},
		{"ahead", false, "commits not in master"},
		{"missing", false, "no worktree"},
	} {
		if err := rm(c.sel, c.force); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("remove %s force=%v: err = %v, want %q", c.sel, c.force, err, c.want)
		}
	}
	if err := rm("done", false); err != nil {
		t.Fatal(err)
	}
	if err := rm("ahead", true); err != nil {
		t.Fatal(err)
	}
	if len(f.proj.removed) != 2 || f.proj.removed[0].GetWorktreeId() != "wt_done" || !f.proj.removed[1].GetForce() {
		t.Fatalf("removed = %v", f.proj.removed)
	}
}

func TestTerminalAndAgentCommands(t *testing.T) {
	f := newFixture(t, Options{})
	a := f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StartAgent{StartAgent: &avenv1.StartAgentRequest{Kind: "codex", Prompt: "hi"}}}).GetAgent()
	if a.GetWorktreeId() != "wt_coord" || a.GetParentAgentId() != "agt_coord" {
		t.Fatalf("agent = %v", a)
	}
	f.terms.sessions[a.GetSessionId()] = &avenv1.Session{Id: a.GetSessionId(), AgentId: a.GetId()}
	f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_TerminalSend{TerminalSend: &avenv1.TerminalSend{SessionId: a.GetId(), Text: "go", Enter: true}}})
	if w := f.terms.written(a.GetSessionId()); len(w) != 2 || w[0] != "go" || w[1] != "\r" {
		t.Fatalf("typed %q", w)
	}
	if _, err := f.cmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: "ses_shell"}}}); err == nil {
		t.Fatal("closed the user's terminal")
	}
	if _, err := f.cmd(t, &avenv1.AgentCaller{SessionId: "ses_shell"}, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: "agt_coord"}}}); err == nil {
		t.Fatal("a shell stopped another terminal's agent")
	}
	f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: a.GetId()}}})
	if _, err := f.cmd(t, &avenv1.AgentCaller{}, check()); err == nil {
		t.Fatal("command without a caller accepted")
	}

	// Every command is in the action log.
	var n int
	var errs int
	f.s.db.QueryRow(`SELECT COUNT(*), SUM(error != '') FROM agent_actions WHERE caller_agent_id = 'agt_coord'`).Scan(&n, &errs)
	if n != 4 || errs != 1 {
		t.Fatalf("actions = %d (%d failed)", n, errs)
	}
}

func TestMatchWorktree(t *testing.T) {
	list := []*avenv1.Worktree{
		{Id: "wt_1", Path: "/r/aven", Branch: "master"},
		{Id: "wt_2", Path: "/w/aven/fix", Branch: "fix-login"},
		{Id: "wt_3", Path: "/w/other/fix", Branch: "fix-other"},
	}
	for sel, want := range map[string]string{"wt_2": "wt_2", "fix-login": "wt_2", "/w/aven/fix/a/b": "wt_2", "/r/aven": "wt_1", "master": "wt_1"} {
		got, err := MatchWorktree(list, sel)
		if err != nil || got.GetId() != want {
			t.Errorf("%s: %v %v", sel, got, err)
		}
	}
	if _, err := MatchWorktree(list, "fix"); err == nil || !strings.Contains(err.Error(), "2 worktrees") {
		t.Errorf("ambiguous: %v", err)
	}
}

func TestSlug(t *testing.T) {
	for in, want := range map[string]string{"Fix the login page!": "fix-the-login-page", "  ": "worker", "Ünïcode   ok": "n-code-ok"} {
		if got := ids.Slug(in, "worker"); got != want {
			t.Errorf("slug(%q) = %q, want %q", in, got, want)
		}
	}
}

// Handler test: the calls through the RPC server.
func TestHandlers(t *testing.T) {
	f := newFixture(t, Options{})
	srv := rpc.NewTestServer(t)
	f.s.Register(srv)
	c := rpc.StartTest(t, srv)

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AgentCommand{AgentCommand: &avenv1.AgentCommandRequest{
		Caller:  coordFromTerminal,
		Command: &avenv1.AgentCommandRequest_WorkerStart{WorkerStart: &avenv1.WorkerStart{TaskTitle: "Over RPC", Spec: "s"}},
	}}})
	d := r.GetDispatch()
	if d == nil {
		t.Fatalf("worker_start = %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListDispatches{ListDispatches: &avenv1.ListDispatchesRequest{}}})
	if l := r.GetDispatchList().GetDispatches(); len(l) != 1 || l[0].GetId() != d.GetId() {
		t.Fatalf("list_dispatches = %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetOrchestrationSettings{SetOrchestrationSettings: &avenv1.SetOrchestrationSettingsRequest{MinFreeMemoryBytes: proto.Uint64(1 << 30)}}})
	if r.GetOrchestrationSettings().GetMinFreeMemoryBytes() != 1<<30 {
		t.Fatalf("set settings = %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetOrchestrationSettings{SetOrchestrationSettings: &avenv1.SetOrchestrationSettingsRequest{MaxWorkers: proto.Uint32(999)}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("bad max_workers = %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetOrchestrationSettings{GetOrchestrationSettings: &avenv1.GetOrchestrationSettingsRequest{}}})
	if !r.GetOrchestrationSettings().GetAllowAgentActions() {
		t.Fatalf("get settings = %v", r)
	}
	// The worker reports; the UI lists and marks it read.
	a, _ := f.ag.Get(context.Background(), d.GetWorkerAgentId())
	f.terms.sessions[a.GetSessionId()] = &avenv1.Session{Id: a.GetSessionId(), AgentId: a.GetId()}
	f.mustCmd(t, &avenv1.AgentCaller{SessionId: a.GetSessionId()}, sendMsg(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE, Body: "ok"}))
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListOrchestrationMessages{ListOrchestrationMessages: &avenv1.ListOrchestrationMessagesRequest{}}})
	msgs := r.GetOrchestrationMessageList().GetMessages()
	if len(msgs) != 1 || msgs[0].GetRead() {
		t.Fatalf("list messages = %v", r)
	}
	c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_MarkOrchestrationMessagesRead{MarkOrchestrationMessagesRead: &avenv1.MarkOrchestrationMessagesReadRequest{MessageIds: []string{msgs[0].GetId()}}}})
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListOrchestrationMessages{ListOrchestrationMessages: &avenv1.ListOrchestrationMessagesRequest{Party: "agt_coord"}}})
	if m := r.GetOrchestrationMessageList().GetMessages(); len(m) != 1 || !m[0].GetRead() {
		t.Fatalf("after mark read = %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopDispatch{StopDispatch: &avenv1.StopDispatchRequest{DispatchId: "dsp_missing"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("stop missing = %v", r)
	}
}

func TestSkillHandlers(t *testing.T) {
	dirs := skills.Dirs{Claude: t.TempDir(), Codex: t.TempDir()}
	f := newFixture(t, Options{SkillDirs: dirs})
	srv := rpc.NewTestServer(t)
	f.s.Register(srv)
	c := rpc.StartTest(t, srv)
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetAgentSkills{GetAgentSkills: &avenv1.GetAgentSkillsRequest{}}})
	if l := r.GetAgentSkills().GetTargets(); len(l) != 2 || l[0].GetInstalled() || l[1].GetInstalled() {
		t.Fatalf("get_agent_skills = %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_InstallAgentSkill{InstallAgentSkill: &avenv1.InstallAgentSkillRequest{Target: avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CODEX}}})
	if l := r.GetAgentSkills().GetTargets(); len(l) != 2 || !l[1].GetInstalled() || l[0].GetInstalled() {
		t.Fatalf("install codex = %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_InstallAgentSkill{InstallAgentSkill: &avenv1.InstallAgentSkillRequest{}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("no target = %v", r)
	}
}

func openTerm(r *avenv1.OpenTerminal) *avenv1.AgentCommandRequest {
	return &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_OpenTerminal{OpenTerminal: r}}
}

// terminal open: a shell in the caller's worktree with the caller's
// terminal as its parent; --cmd typed with Enter; --cwd inside the
// worktree only; the switch, free memory and the per-caller cap refuse.
func TestOpenTerminal(t *testing.T) {
	f := newFixture(t, Options{})
	ctx := context.Background()
	root := t.TempDir()
	if err := os.MkdirAll(filepath.Join(root, "web", "src"), 0o755); err != nil {
		t.Fatal(err)
	}
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(root, "out")); err != nil {
		t.Fatal(err)
	}
	f.proj.wts = append(f.proj.wts, &avenv1.Worktree{Id: "wt_real", ProjectId: "prj_1", Path: root, Branch: "real"})
	f.terms.sessions["ses_real"] = &avenv1.Session{Id: "ses_real", WorktreeId: "wt_real", AgentId: "agt_real"}
	f.ag.add(&avenv1.Agent{Id: "agt_real", Kind: "claude-code", WorktreeId: "wt_real", SessionId: "ses_real", Status: avenv1.AgentStatus_AGENT_STATUS_WORKING})
	real := &avenv1.AgentCaller{SessionId: "ses_real", AgentId: "agt_real"}

	s := f.mustCmd(t, coord, openTerm(&avenv1.OpenTerminal{Command: "pnpm dev", Title: "dev server"})).GetSession()
	if s.GetWorktreeId() != "wt_coord" || s.GetParentSessionId() != "ses_coord" || s.GetTitle() != "dev server" {
		t.Fatalf("session = %v", s)
	}
	if w := f.terms.written(s.GetId()); len(w) != 2 || w[0] != "pnpm dev" || w[1] != "\r" {
		t.Fatalf("typed %q", w)
	}
	// An opened terminal keeps a log (aven terminal log).
	f.terms.mu.Lock()
	logged := slices.Contains(f.terms.logged, s.GetId())
	f.terms.mu.Unlock()
	if !logged {
		t.Fatalf("terminal open did not ask for a log: %v", f.terms.logged)
	}
	// Another worktree: it opens there, but the caller is not its parent.
	other := f.mustCmd(t, coord, openTerm(&avenv1.OpenTerminal{WorktreeId: "wt_real"})).GetSession()
	if other.GetWorktreeId() != "wt_real" || other.GetParentSessionId() != "" {
		t.Fatalf("other worktree: %v", other)
	}

	sub := f.mustCmd(t, real, openTerm(&avenv1.OpenTerminal{Cwd: "web/src"})).GetSession()
	if sub.GetCwd() != filepath.Join(root, "web", "src") || sub.GetParentSessionId() != "ses_real" {
		t.Fatalf("cwd session = %v", sub)
	}
	for _, c := range []struct{ cwd, want string }{
		{"..", "outside the worktree"},
		{outside, "outside the worktree"},
		{"out", "outside the worktree"},
		{"nope", "does not exist"},
	} {
		if _, err := f.cmd(t, real, openTerm(&avenv1.OpenTerminal{Cwd: c.cwd})); err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("cwd %q: err = %v, want %q", c.cwd, err, c.want)
		}
	}
	if _, err := f.cmd(t, coord, openTerm(&avenv1.OpenTerminal{Command: "a\nb"})); err == nil {
		t.Error("a two-line --cmd was accepted")
	}

	// At most MaxOpenTerminals live children per caller; an exited one
	// frees its place.
	for i := 1; i < MaxOpenTerminals; i++ {
		f.mustCmd(t, coord, openTerm(&avenv1.OpenTerminal{}))
	}
	if _, err := f.cmd(t, coord, openTerm(&avenv1.OpenTerminal{})); err == nil || !strings.Contains(err.Error(), "at most 8") {
		t.Fatalf("cap: err = %v", err)
	}
	f.terms.mu.Lock()
	f.terms.sessions[s.GetId()].State = avenv1.SessionState_SESSION_STATE_EXITED
	f.terms.mu.Unlock()
	f.mustCmd(t, coord, openTerm(&avenv1.OpenTerminal{}))

	// Free memory and the switch refuse like agent start.
	f.free = 1 << 30
	if _, err := f.cmd(t, real, openTerm(&avenv1.OpenTerminal{})); err == nil || !strings.Contains(err.Error(), "not starting a terminal: 1.0 GB free") {
		t.Fatalf("memory: err = %v", err)
	}
	f.free = 8 << 30
	if _, err := f.s.SetSettings(ctx, &avenv1.SetOrchestrationSettingsRequest{AllowAgentActions: proto.Bool(false)}); err != nil {
		t.Fatal(err)
	}
	if _, err := f.cmd(t, real, openTerm(&avenv1.OpenTerminal{})); err == nil || !strings.Contains(err.Error(), "Settings › Agents") {
		t.Fatalf("switch off: err = %v", err)
	}
}

// agent start records the caller's terminal as the new session's parent.
func TestAgentStartParentSession(t *testing.T) {
	f := newFixture(t, Options{})
	f.mustCmd(t, coord, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StartAgent{StartAgent: &avenv1.StartAgentRequest{Kind: "codex"}}})
	if got := f.ag.started[0].GetParentSessionId(); got != "ses_coord" {
		t.Fatalf("parent_session_id = %q", got)
	}
}

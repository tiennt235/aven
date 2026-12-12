package telegram

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
	"github.com/tiennt235/aven/daemon/internal/vtscreen"
)

// Fake bot tokens are split so secret scanners do not report test data.
const testToken = "123456789:" + "AAHtestTOKENtestTOKENtestTOKEN12345"

// call is one request the fake Bot API got.
type call struct {
	method string
	p      map[string]any
}

func (c call) str(k string) string {
	switch v := c.p[k].(type) {
	case string:
		return v
	case float64:
		return fmt.Sprint(int64(v))
	}
	return ""
}

func (c call) num(k string) int64 {
	v, _ := c.p[k].(float64)
	return int64(v)
}

// buttons returns the inline keyboard's buttons, row by row.
func (c call) buttons() [][]map[string]any {
	rm, _ := c.p["reply_markup"].(map[string]any)
	rows, _ := rm["inline_keyboard"].([]any)
	var out [][]map[string]any
	for _, r := range rows {
		var row []map[string]any
		for _, b := range r.([]any) {
			row = append(row, b.(map[string]any))
		}
		out = append(out, row)
	}
	return out
}

func (c call) button(text string) string {
	for _, row := range c.buttons() {
		for _, b := range row {
			if b["text"] == text {
				d, _ := b["callback_data"].(string)
				return d
			}
		}
	}
	return ""
}

// fakeTG is a Bot API server for one token.
type fakeTG struct {
	t   *testing.T
	srv *httptest.Server

	mu        sync.Mutex
	token     string
	me        User
	queue     []Update
	nextUpd   int64
	nextMsg   int64
	nextTopic int64
	calls     []call
	gone      map[int64]bool // deleted topics
	conflict  bool
	polls     int
	// retryOnce answers the next call of this method with 429.
	retryOnce string
}

func newFakeTG(t *testing.T) *fakeTG {
	f := &fakeTG{t: t, token: testToken, me: User{ID: 123456789, IsBot: true, FirstName: "Dev box", Username: "devbox_bot"},
		nextUpd: 1, nextMsg: 100, nextTopic: 10, gone: map[int64]bool{}}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeTG) reply(w http.ResponseWriter, result any) {
	_ = json.NewEncoder(w).Encode(map[string]any{"ok": true, "result": result})
}

func (f *fakeTG) fail(w http.ResponseWriter, code int, desc string, retry int) {
	w.WriteHeader(code)
	body := map[string]any{"ok": false, "error_code": code, "description": desc}
	if retry > 0 {
		body["parameters"] = map[string]any{"retry_after": retry}
	}
	_ = json.NewEncoder(w).Encode(body)
}

func (f *fakeTG) serve(w http.ResponseWriter, r *http.Request) {
	rest, ok := strings.CutPrefix(r.URL.Path, "/bot")
	tok, method, _ := strings.Cut(rest, "/")
	if !ok || tok != f.token {
		f.fail(w, 401, "Unauthorized", 0)
		return
	}
	var p map[string]any
	_ = json.NewDecoder(r.Body).Decode(&p)
	if method == "getUpdates" {
		f.getUpdates(w, r, p)
		return
	}
	f.mu.Lock()
	f.calls = append(f.calls, call{method, p})
	if f.retryOnce == method {
		f.retryOnce = ""
		f.mu.Unlock()
		f.fail(w, 429, "Too Many Requests: retry after 1", 1)
		return
	}
	defer f.mu.Unlock()
	switch method {
	case "getMe":
		f.reply(w, f.me)
	case "sendMessage":
		th := int64(0)
		if v, ok := p["message_thread_id"].(float64); ok {
			th = int64(v)
		}
		if f.gone[th] {
			f.fail(w, 400, "Bad Request: message thread not found", 0)
			return
		}
		if rm, _ := p["reply_markup"].(map[string]any); rm != nil {
			if strings.Contains(fmt.Sprint(rm), "http://100.") {
				f.fail(w, 400, "Bad Request: BUTTON_URL_INVALID", 0)
				return
			}
		}
		f.nextMsg++
		chat := int64(p["chat_id"].(float64))
		f.reply(w, Message{MessageID: f.nextMsg, MessageThreadID: th, IsTopicMessage: th != 0, Chat: Chat{ID: chat}, Text: plainHTML(p["text"].(string))})
	case "editMessageText", "answerCallbackQuery":
		f.reply(w, true)
	case "createForumTopic":
		f.nextTopic++
		f.reply(w, ForumTopic{MessageThreadID: f.nextTopic, Name: p["name"].(string)})
	default:
		f.fail(w, 404, "Not Found: method not found", 0)
	}
}

func (f *fakeTG) getUpdates(w http.ResponseWriter, r *http.Request, p map[string]any) {
	offset := int64(p["offset"].(float64))
	deadline := time.Now().Add(100 * time.Millisecond)
	for {
		f.mu.Lock()
		f.polls++
		if f.conflict {
			f.mu.Unlock()
			f.fail(w, 409, "Conflict: terminated by other getUpdates request; make sure that only one bot instance is running", 0)
			return
		}
		var out []Update
		for _, u := range f.queue {
			if u.UpdateID >= offset {
				out = append(out, u)
			}
		}
		f.mu.Unlock()
		if len(out) > 0 || time.Now().After(deadline) || r.Context().Err() != nil {
			if out == nil {
				out = []Update{}
			}
			f.reply(w, out)
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
}

// push queues an update for getUpdates.
func (f *fakeTG) push(u Update) {
	f.mu.Lock()
	defer f.mu.Unlock()
	u.UpdateID = f.nextUpd
	f.nextUpd++
	f.queue = append(f.queue, u)
}

func (f *fakeTG) callsOf(method string) []call {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []call
	for _, c := range f.calls {
		if c.method == method {
			out = append(out, c)
		}
	}
	return out
}

// wait returns the first call of method after the first skip ones that
// matches ok, waiting up to 3 s.
func (f *fakeTG) wait(method string, ok func(call) bool) call {
	f.t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		for _, c := range f.callsOf(method) {
			if ok == nil || ok(c) {
				return c
			}
		}
		time.Sleep(5 * time.Millisecond)
	}
	f.t.Fatalf("no %s call matched; calls: %v", method, f.callsOf(method))
	return call{}
}

func textHas(sub string) func(call) bool {
	return func(c call) bool { return strings.Contains(c.str("text"), sub) }
}

// none waits a moment and fails if a call of method matches ok.
func (f *fakeTG) none(method string, ok func(call) bool, why string) {
	f.t.Helper()
	time.Sleep(250 * time.Millisecond)
	for _, c := range f.callsOf(method) {
		if ok == nil || ok(c) {
			f.t.Fatalf("%s: unexpected %s %v", why, method, c.p)
		}
	}
}

// ---- users and messages

var (
	owner    = User{ID: 42, FirstName: "Tien", Username: "tien"}
	stranger = User{ID: 666, FirstName: "Mallory", Username: "mallory"}
)

const groupID = -100777

func privateMsg(u User, text string) *Message {
	return &Message{MessageID: time.Now().UnixNano() % 1e6, From: &u, Chat: Chat{ID: u.ID, Type: "private"}, Text: text}
}

func groupMsg(u User, thread int64, text string) *Message {
	return &Message{MessageID: time.Now().UnixNano() % 1e6, From: &u, Chat: Chat{ID: groupID, Type: "supergroup", Title: "Aven", IsForum: true},
		Text: text, MessageThreadID: thread, IsTopicMessage: thread != 0}
}

// ---- tokens

type memTokens struct {
	mu  sync.Mutex
	tok string
}

func (m *memTokens) Load() (string, error) { m.mu.Lock(); defer m.mu.Unlock(); return m.tok, nil }
func (m *memTokens) Save(t string) error   { m.mu.Lock(); defer m.mu.Unlock(); m.tok = t; return nil }
func (m *memTokens) Delete() error         { m.mu.Lock(); defer m.mu.Unlock(); m.tok = ""; return nil }
func (m *memTokens) Kind() string          { return "file" }

// ---- Aven side

type write struct {
	session string
	data    string
	at      time.Time
	remote  bool
	submit  bool
}

// aven stands in for the daemon's handlers the bridge calls.
type aven struct {
	mu        sync.Mutex
	projects  []*avenv1.Project
	worktrees []*avenv1.Worktree
	agents    []*avenv1.Agent
	tails     map[string]string
	// render: read_session_tail with screen renders the tail (80x24) like
	// a current daemon; unset, it sends the raw tail like an older one.
	render   bool
	writes   []write
	stopped  []string
	resolved []*avenv1.ResolveAssistantActionRequest
	// actions: the tool and params resolve_assistant_action returns for
	// an action id (as the assistant's stored action has them).
	actions map[string]*avenv1.AssistantAction
	created []*avenv1.CreateWorktreeRequest
	started []*avenv1.StartAgentRequest
	origins []rpc.Origin
}

func (a *aven) register(srv *rpc.Server) {
	note := func(ctx context.Context) {
		a.origins = append(a.origins, rpc.OriginOf(ctx))
	}
	srv.Unary("list_agents", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		note(ctx)
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentList{AgentList: &avenv1.AgentList{Agents: a.agents}}}, nil
	})
	srv.Unary("list_projects", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ProjectList{ProjectList: &avenv1.ProjectList{Projects: a.projects}}}, nil
	})
	srv.Unary("list_worktrees", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_WorktreeList{WorktreeList: &avenv1.WorktreeList{Worktrees: a.worktrees}}}, nil
	})
	srv.Unary("read_session_tail", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		req := f.GetReadSessionTail()
		tail := a.tails[req.GetSessionId()]
		if a.render && req.GetScreen() {
			sc := vtscreen.Render([]byte(tail), 80, 24, int(req.GetScrollbackLines()), true)
			return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionOutput{SessionOutput: &avenv1.SessionOutput{Rendered: true, Text: sc.Text, AltScreen: sc.AltScreen}}}, nil
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionOutput{SessionOutput: &avenv1.SessionOutput{Data: []byte(tail)}}}, nil
	})
	srv.Unary("write_session", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		req := f.GetWriteSession()
		a.writes = append(a.writes, write{req.GetSessionId(), string(req.GetData()), time.Now(), !rpc.IsLocal(ctx), req.GetSubmit()})
		return nil, nil
	})
	srv.Unary("stop_agent", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		a.stopped = append(a.stopped, f.GetStopAgent().GetAgentId())
		return nil, nil
	})
	srv.Unary("create_worktree", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		req := f.GetCreateWorktree()
		a.created = append(a.created, req)
		wt := &avenv1.Worktree{Id: "wt_new", ProjectId: req.GetProjectId(), Branch: req.GetBranch(), Path: "/w/" + req.GetName()}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Worktree{Worktree: wt}}, nil
	})
	srv.Unary("start_agent", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		a.started = append(a.started, f.GetStartAgent())
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Agent{Agent: &avenv1.Agent{Id: "agt_newagent01"}}}, nil
	})
	srv.Unary("resolve_assistant_action", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a.mu.Lock()
		defer a.mu.Unlock()
		note(ctx)
		req := f.GetResolveAssistantAction()
		a.resolved = append(a.resolved, req)
		st := avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DISMISSED
		if req.GetRun() {
			st = avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE
		}
		act := &avenv1.AssistantAction{Id: req.GetActionId(), Status: st}
		if x := a.actions[req.GetActionId()]; x != nil {
			act.Tool, act.ParamsJson, act.ResultJson, act.MachineId = x.GetTool(), x.GetParamsJson(), x.GetResultJson(), x.GetMachineId()
		}
		if strings.HasPrefix(req.GetActionId(), "act_fetch") {
			act.Tool = "web_fetch"
			if req.GetAlwaysAllow() {
				act.ResultJson = `{"summary":"Allowed. docs.example.com opens without asking from now on"}`
			}
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AssistantAction{AssistantAction: act}}, nil
	})
}

func (a *aven) setAgent(ag *avenv1.Agent) {
	a.mu.Lock()
	defer a.mu.Unlock()
	for i, x := range a.agents {
		if x.GetId() == ag.GetId() {
			a.agents[i] = ag
			return
		}
	}
	a.agents = append(a.agents, ag)
}

func (a *aven) writesSnapshot() []write {
	a.mu.Lock()
	defer a.mu.Unlock()
	return append([]write(nil), a.writes...)
}

// fakeAssistant answers Send with a script.
type fakeAssistant struct {
	mu    sync.Mutex
	reqs  []*avenv1.AssistantSendRequest
	reply func(req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error
}

func (f *fakeAssistant) Send(ctx context.Context, req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
	f.mu.Lock()
	f.reqs = append(f.reqs, req)
	r := f.reply
	f.mu.Unlock()
	return r(req, emit)
}

// ---- harness

type harness struct {
	t    *testing.T
	tg   *fakeTG
	s    *Service
	srv  *rpc.Server
	bus  *events.Bus
	aven *aven
	asst *fakeAssistant
	toks *memTokens
	logs *syncBuffer
	db   *store.DB
	ctx  context.Context
	stop context.CancelFunc
	opts Options
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}
func (s *syncBuffer) String() string { s.mu.Lock(); defer s.mu.Unlock(); return s.b.String() }

func newHarness(t *testing.T, edit ...func(*Options)) *harness {
	t.Helper()
	h := &harness{t: t, tg: newFakeTG(t), bus: events.New(), aven: &aven{tails: map[string]string{}}, toks: &memTokens{}, logs: &syncBuffer{}}
	h.asst = &fakeAssistant{reply: func(*avenv1.AssistantSendRequest, func(*avenv1.AssistantEvent) error) error { return nil }}
	h.db = store.OpenTest(t)
	h.aven.projects = []*avenv1.Project{{Id: "prj_web", Name: "web"}, {Id: "prj_api", Name: "api"}}
	h.aven.worktrees = []*avenv1.Worktree{
		{Id: "wt_auth", ProjectId: "prj_web", Branch: "auth-fix", Path: "/w/auth-fix"},
		{Id: "wt_main", ProjectId: "prj_api", Branch: "main", Path: "/w/api", IsMain: true},
	}
	h.opts = Options{
		APIBase: h.tg.srv.URL, Tokens: h.toks, Events: h.bus, Assistant: h.asst, Hostname: "devbox",
		Log:    slog.New(slog.NewTextHandler(h.logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
		Settle: 40 * time.Millisecond, EditEvery: 100 * time.Millisecond,
		PollTimeout: time.Second, BackoffMax: 200 * time.Millisecond,
	}
	for _, e := range edit {
		e(&h.opts)
	}
	h.start()
	return h
}

func (h *harness) start() {
	h.t.Helper()
	s, err := New(context.Background(), h.db, h.opts)
	if err != nil {
		h.t.Fatal(err)
	}
	h.s = s
	h.srv = rpc.NewTestServer(h.t)
	h.aven.register(h.srv)
	s.Register(h.srv)
	h.ctx, h.stop = context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { s.Run(h.ctx); close(done) }()
	h.t.Cleanup(func() { h.stop(); <-done })
	// The notifier takes the agents' states as they are when it starts; a change made before that is its
	// starting point, not news. Wait for it, as a loaded CI runner can start it late.
	select {
	case <-s.notes.seeded:
	case <-time.After(5 * time.Second):
		h.t.Fatal("the notifier did not start")
	}
}

// setup stores the token (the bridge starts polling).
func (h *harness) setup() {
	h.t.Helper()
	if _, err := h.s.SetToken(context.Background(), testToken); err != nil {
		h.t.Fatal(err)
	}
	h.waitState(avenv1.TelegramState_TELEGRAM_STATE_RUNNING)
}

func (h *harness) waitState(st avenv1.TelegramState) {
	h.t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if h.s.Status(context.Background()).GetState() == st {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	h.t.Fatalf("state %v, want %v", h.s.Status(context.Background()).GetState(), st)
}

// pair runs the pairing flow for owner.
func (h *harness) pair() {
	h.t.Helper()
	h.setup()
	p, err := h.s.CreatePairing()
	if err != nil {
		h.t.Fatal(err)
	}
	h.tg.push(Update{Message: privateMsg(owner, "/start "+p.GetCode())})
	h.tg.wait("sendMessage", textHas("Paired with Aven"))
}

// bind binds the forum group.
func (h *harness) bind() {
	h.t.Helper()
	h.tg.push(Update{Message: groupMsg(owner, 0, "/bind@devbox_bot")})
	h.tg.wait("sendMessage", textHas("Bound."))
}

// agentState publishes an agent's new state as the agents service would.
func (h *harness) agentState(a *avenv1.Agent, st avenv1.AgentStatus, detail string) {
	b := &avenv1.Agent{Id: a.Id, Kind: a.Kind, Profile: a.Profile, WorktreeId: a.WorktreeId, SessionId: a.SessionId, Status: st, StatusDetail: detail, UpdatedAtUnixMs: time.Now().UnixMilli()}
	h.aven.setAgent(b)
	h.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentUpserted{AgentUpserted: b}})
}

func newAgent(id, wt, sess string) *avenv1.Agent {
	return &avenv1.Agent{Id: id, Kind: "claude-code", WorktreeId: wt, SessionId: sess, Status: avenv1.AgentStatus_AGENT_STATUS_WORKING}
}

func (f *fakeAssistant) requests() []*avenv1.AssistantSendRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]*avenv1.AssistantSendRequest(nil), f.reqs...)
}

func (f *fakeAssistant) setReply(r func(req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reply = r
}

// snap returns a copy of what the Aven side recorded.
func (a *aven) snap() aven {
	a.mu.Lock()
	defer a.mu.Unlock()
	return aven{stopped: append([]string(nil), a.stopped...), resolved: append(a.resolved[:0:0], a.resolved...),
		created: append(a.created[:0:0], a.created...), started: append(a.started[:0:0], a.started...), origins: append(a.origins[:0:0], a.origins...)}
}

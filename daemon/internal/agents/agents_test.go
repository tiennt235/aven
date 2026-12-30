package agents

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// fakeTerms stands in for sessions.Manager: tests push output and exits
// through the channel Watch returned.
type fakeTerms struct {
	mu      sync.Mutex
	created []sessions.CreateOptions
	outs    map[string]chan sessions.Output
	killed  []string
	forgot  []string
	closing []string
	kept    []string
	failErr error
	ids     map[string]bool // every session created
}

// Get says how a session ended, as sessions.Manager does: a forgotten one
// is not found; one CloseWhenExited marked ends CLOSED.
func (f *fakeTerms) Get(id string) (*avenv1.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.ids[id] || slices.Contains(f.forgot, id) {
		return nil, sessions.ErrNotFound
	}
	ses := &avenv1.Session{Id: id}
	if slices.Contains(f.closing, id) || slices.Contains(f.kept, id) {
		ses.EndedBy = avenv1.SessionEndReason_SESSION_END_REASON_CLOSED
	}
	return ses, nil
}

func (f *fakeTerms) CloseWhenExited(id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.closing = append(f.closing, id)
	return nil
}

func (f *fakeTerms) KeepWhenExited(id string) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.kept = append(f.kept, id)
	return nil
}

func newFakeTerms() *fakeTerms {
	return &fakeTerms{outs: map[string]chan sessions.Output{}, ids: map[string]bool{}}
}

func (f *fakeTerms) Create(_ context.Context, o sessions.CreateOptions) (*avenv1.Session, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.failErr != nil {
		return nil, f.failErr
	}
	f.created = append(f.created, o)
	id := ids.New("ses")
	f.ids[id] = true
	f.outs[id] = make(chan sessions.Output, 16)
	return &avenv1.Session{Id: id, WorktreeId: o.WorktreeID, Cwd: o.Cwd, Argv: o.Argv, AgentId: o.AgentID, Instant: o.Instant}, nil
}

func (f *fakeTerms) Write(string, []byte) error { return nil }

func (f *fakeTerms) Kill(id string) error {
	f.mu.Lock()
	f.killed = append(f.killed, id)
	f.mu.Unlock()
	f.exit(id, 129) // SIGHUP
	return nil
}

func (f *fakeTerms) Forget(id string) error {
	f.mu.Lock()
	f.forgot = append(f.forgot, id)
	f.mu.Unlock()
	return nil
}

func (f *fakeTerms) Watch(_ context.Context, id string, _ uint64) (<-chan sessions.Output, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	ch, ok := f.outs[id]
	if !ok {
		return nil, sessions.ErrNotFound
	}
	return ch, nil
}

func (f *fakeTerms) output(id, data string) {
	f.mu.Lock()
	ch := f.outs[id]
	f.mu.Unlock()
	ch <- sessions.Output{Data: []byte(data)}
}

func (f *fakeTerms) exit(id string, code int) {
	f.mu.Lock()
	ch, ok := f.outs[id]
	delete(f.outs, id)
	f.mu.Unlock()
	if ok {
		ch <- sessions.Output{Exited: true, ExitCode: code}
		close(ch)
	}
}

func (f *fakeTerms) last() sessions.CreateOptions {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.created[len(f.created)-1]
}

// fakeCLIs puts claude, codex and gemini scripts that print a version on
// PATH (and nothing else, so other CLIs count as missing).
func fakeCLIs(t *testing.T, names ...string) {
	t.Helper()
	dir := t.TempDir()
	for _, n := range names {
		file, script := n, "#!/bin/sh\necho '"+n+" 1.2.3'\necho second line\n"
		if runtime.GOOS == "windows" {
			// Found through PATHEXT, like npm's claude.cmd.
			file, script = n+".cmd", "@echo off\r\necho "+n+" 1.2.3\r\necho second line\r\n"
		}
		if err := os.WriteFile(filepath.Join(dir, file), []byte(script), 0o755); err != nil {
			t.Fatal(err)
		}
	}
	t.Setenv("PATH", dir)
}

type fixture struct {
	svc   *Service
	terms *fakeTerms
	db    *store.DB
	bus   *events.Bus
	data  string
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	f := &fixture{terms: newFakeTerms(), db: store.OpenTest(t), bus: events.New(), data: t.TempDir()}
	svc, err := New(context.Background(), f.db, f.bus, f.terms, Options{AvendPath: "/opt/my aven/avend", SocketPath: "/run/a.sock", DataDir: f.data})
	if err != nil {
		t.Fatal(err)
	}
	svc.idleAfter = 50 * time.Millisecond
	svc.startWait = time.Hour // tests of the startup wait shorten it
	f.svc = svc
	return f
}

func (f *fixture) start(t *testing.T, req *avenv1.StartAgentRequest) *avenv1.Agent {
	t.Helper()
	a, err := f.svc.Start(context.Background(), req)
	if err != nil {
		t.Fatal(err)
	}
	return a
}

// waitStatus polls until the agent has status st.
func (f *fixture) waitStatus(t *testing.T, id string, st avenv1.AgentStatus) *avenv1.Agent {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		a, err := f.svc.Get(context.Background(), id)
		if err != nil {
			t.Fatal(err)
		}
		if a.Status == st {
			return a
		}
		if time.Now().After(deadline) {
			t.Fatalf("agent %s: status %v, want %v", id, a.Status, st)
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func TestStartArgvAndEnvPerKind(t *testing.T) {
	fakeCLIs(t, "claude", "codex", "gemini")
	f := newFixture(t)

	cases := []struct {
		kind   string
		argv   []string
		prompt string
		check  func(t *testing.T, a *avenv1.Agent, argv []string)
	}{
		{kind: KindClaudeCode, argv: []string{"--model", "opus"}, prompt: "fix the bug", check: func(t *testing.T, a *avenv1.Agent, argv []string) {
			settings := filepath.Join(f.data, "agents", a.Id, "claude-settings.json")
			want := []string{"claude", "--model", "opus", ClaudeSkipPermissionsFlag, "--settings", settings, "fix the bug"}
			if !slices.Equal(argv, want) {
				t.Fatalf("argv = %q, want %q", argv, want)
			}
			b, err := os.ReadFile(settings)
			if err != nil {
				t.Fatal(err)
			}
			var cfg struct {
				Hooks map[string][]struct {
					Matcher string
					Hooks   []struct{ Type, Command string }
				}
				StatusLine struct{ Type, Command string }
			}
			if err := json.Unmarshal(b, &cfg); err != nil {
				t.Fatal(err)
			}
			if sl := cfg.StatusLine; sl.Type != "command" || !strings.HasPrefix(sl.Command, "'/opt/my aven/avend' statusline --socket ") {
				t.Fatalf("statusLine = %+v", sl)
			}
			for _, ev := range claudeHookEvents {
				h := cfg.Hooks[ev]
				if len(h) != 1 || len(h[0].Hooks) != 1 || h[0].Hooks[0].Type != "command" ||
					h[0].Hooks[0].Command != "'/opt/my aven/avend' hook "+ev {
					t.Fatalf("hook %s = %+v", ev, h)
				}
			}
			if cfg.Hooks["PreToolUse"][0].Matcher != "*" {
				t.Fatalf("PreToolUse matcher = %q", cfg.Hooks["PreToolUse"][0].Matcher)
			}
		}},
		{kind: KindCodex, prompt: "hello", check: func(t *testing.T, _ *avenv1.Agent, argv []string) {
			want := []string{"codex", "-c", `notify=["/opt/my aven/avend","hook","codex-notify"]`, CodexSkipPermissionsFlag, "hello"}
			if !slices.Equal(argv, want) {
				t.Fatalf("argv = %q, want %q", argv, want)
			}
		}},
		{kind: KindGemini, prompt: "hi", check: func(t *testing.T, _ *avenv1.Agent, argv []string) {
			if want := []string{"gemini", "-i", "hi"}; !slices.Equal(argv, want) {
				t.Fatalf("argv = %q, want %q", argv, want)
			}
		}},
		{kind: KindGemini, check: func(t *testing.T, _ *avenv1.Agent, argv []string) {
			if want := []string{"gemini"}; !slices.Equal(argv, want) {
				t.Fatalf("argv = %q, want %q", argv, want)
			}
		}},
		{kind: KindShell, argv: []string{"npm", "test"}, check: func(t *testing.T, _ *avenv1.Agent, argv []string) {
			if want := []string{"npm", "test"}; !slices.Equal(argv, want) {
				t.Fatalf("argv = %q, want %q", argv, want)
			}
		}},
	}
	for _, c := range cases {
		t.Run(c.kind, func(t *testing.T) {
			a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_1", Kind: c.kind, Argv: c.argv, Prompt: c.prompt, Cols: 120, Rows: 40})
			o := f.terms.last()
			if a.Status != avenv1.AgentStatus_AGENT_STATUS_STARTING || a.SessionId == "" || a.Kind != c.kind || a.Prompt != c.prompt {
				t.Fatalf("agent = %v", a)
			}
			if o.AgentID != a.Id || o.WorktreeID != "wt_1" || o.Cols != 120 || o.Rows != 40 {
				t.Fatalf("create options = %+v", o)
			}
			wantEnv := []string{"AVEN_AGENT_ID=" + a.Id, "AVEN_SOCKET=/run/a.sock", "AVEN_HOOK_SPOOL=" + filepath.Join(f.data, "hook-spool.jsonl")}
			if !slices.Equal(o.Env, wantEnv) {
				t.Fatalf("env = %q, want %q", o.Env, wantEnv)
			}
			c.check(t, a, o.Argv)
		})
	}
}

func TestStartValidation(t *testing.T) {
	fakeCLIs(t, "claude") // codex missing
	f := newFixture(t)
	ctx := context.Background()
	for _, req := range []*avenv1.StartAgentRequest{
		{WorktreeId: "wt", Kind: "nope"},
		{WorktreeId: "wt", Kind: KindCodex},
		{WorktreeId: "wt", Kind: KindShell},
		{Kind: KindClaudeCode},
	} {
		if _, err := f.svc.Start(ctx, req); err == nil {
			t.Errorf("start %v: want error", req)
		}
	}
	if list, _ := f.svc.List(ctx, "", false); len(list) != 0 {
		t.Fatalf("rejected starts left agents: %v", list)
	}

	// A session that fails to start leaves an ERROR agent behind.
	f.terms.failErr = sessions.ErrNotFound
	if _, err := f.svc.Start(ctx, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode}); err == nil {
		t.Fatal("want error")
	}
	list, _ := f.svc.List(ctx, "", false)
	if len(list) != 1 || list[0].Status != avenv1.AgentStatus_AGENT_STATUS_ERROR || !strings.HasPrefix(list[0].StatusDetail, "failed to start") {
		t.Fatalf("agents = %v", list)
	}
	if _, err := os.Stat(filepath.Join(f.data, "agents", list[0].Id)); !os.IsNotExist(err) {
		t.Fatalf("settings dir not cleaned up: %v", err)
	}
}

func TestListAgentKinds(t *testing.T) {
	fakeCLIs(t, "claude", "gemini")
	f := newFixture(t)
	got := map[string]*avenv1.AgentKind{}
	for _, k := range f.svc.kinds.list(context.Background()) {
		got[k.Id] = k
	}
	if k := got[KindClaudeCode]; !k.Installed || k.Version != "claude 1.2.3" || k.Command != "claude" || k.DisplayName == "" {
		t.Errorf("claude = %v", k)
	}
	if k := got[KindGemini]; !k.Installed || k.Version != "gemini 1.2.3" {
		t.Errorf("gemini = %v", k)
	}
	if k := got[KindCodex]; k.Installed || k.Version != "" {
		t.Errorf("codex = %v", k)
	}
	if k := got[KindShell]; !k.Installed {
		t.Errorf("shell = %v", k)
	}
	// Cached: a CLI installed now shows up only after the TTL.
	fakeCLIs(t, "claude", "gemini", "codex")
	for _, k := range f.svc.kinds.list(context.Background()) {
		if k.Id == KindCodex && k.Installed {
			t.Error("kinds were not cached")
		}
	}
}

func TestHookStatusTransitions(t *testing.T) {
	fakeCLIs(t, "claude", "codex")
	f := newFixture(t)
	ctx := context.Background()
	evs := f.bus.Subscribe(t.Context())
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})

	steps := []struct {
		event, payload string
		status         avenv1.AgentStatus
		detail         string
	}{
		{"SessionStart", `{"session_id":"s1","transcript_path":"/home/u/.claude/projects/x/s1.jsonl","hook_event_name":"SessionStart"}`, avenv1.AgentStatus_AGENT_STATUS_IDLE, ""},
		{"UserPromptSubmit", `{"prompt":"go"}`, avenv1.AgentStatus_AGENT_STATUS_WORKING, ""},
		{"PreToolUse", `{"tool_name":"Bash"}`, avenv1.AgentStatus_AGENT_STATUS_WORKING, ""},
		{"Notification", `{"message":"Claude needs your permission to use Bash"}`, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, "Claude needs your permission to use Bash"},
		{"PreToolUse", `not json`, avenv1.AgentStatus_AGENT_STATUS_WORKING, ""},
		{"Stop", ``, avenv1.AgentStatus_AGENT_STATUS_IDLE, ""},
		{"SomethingNew", `{}`, avenv1.AgentStatus_AGENT_STATUS_IDLE, ""},
	}
	for _, st := range steps {
		if err := f.svc.ReportHook(ctx, a.Id, st.event, []byte(st.payload)); err != nil {
			t.Fatal(err)
		}
		got, _ := f.svc.Get(ctx, a.Id)
		if got.Status != st.status || got.StatusDetail != st.detail {
			t.Fatalf("after %s: %v %q, want %v %q", st.event, got.Status, got.StatusDetail, st.status, st.detail)
		}
		if got.TranscriptPath != "/home/u/.claude/projects/x/s1.jsonl" {
			t.Fatalf("transcript path = %q", got.TranscriptPath)
		}
	}

	// Events: insert, session id, then one per distinct change; the second
	// PreToolUse and the unknown event change nothing and publish nothing.
	var statuses []avenv1.AgentStatus
	for len(evs) > 0 {
		statuses = append(statuses, (<-evs).GetAgentUpserted().GetStatus())
	}
	S, W, I, N := avenv1.AgentStatus_AGENT_STATUS_STARTING, avenv1.AgentStatus_AGENT_STATUS_WORKING, avenv1.AgentStatus_AGENT_STATUS_IDLE, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
	if want := []avenv1.AgentStatus{S, S, I, W, N, W, I}; !slices.Equal(statuses, want) {
		t.Fatalf("published %v, want %v", statuses, want)
	}

	// Codex: turn complete → IDLE.
	c := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindCodex})
	if err := f.svc.ReportHook(ctx, c.Id, "codex-notify", []byte(`{"type":"agent-turn-complete","turn-id":"1"}`)); err != nil {
		t.Fatal(err)
	}
	f.waitStatus(t, c.Id, I)

	if err := f.svc.ReportHook(ctx, "agt_missing", "Stop", nil); err == nil {
		t.Fatal("unknown agent: want error")
	}
}

func TestExitAndStop(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()

	ok := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	f.terms.exit(ok.SessionId, 0)
	f.waitStatus(t, ok.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	if _, err := os.Stat(filepath.Join(f.data, "agents", ok.Id)); !os.IsNotExist(err) {
		t.Fatalf("settings dir not removed after exit: %v", err)
	}
	// Hooks after exit don't revive it.
	_ = f.svc.ReportHook(ctx, ok.Id, "UserPromptSubmit", nil)
	f.waitStatus(t, ok.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)

	bad := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindShell, Argv: []string{"false"}})
	f.terms.exit(bad.SessionId, 3)
	if a := f.waitStatus(t, bad.Id, avenv1.AgentStatus_AGENT_STATUS_ERROR); a.StatusDetail != "exited with code 3" {
		t.Fatalf("detail = %q", a.StatusDetail)
	}

	stopped := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindShell, Argv: []string{"sleep", "100"}})
	if err := f.svc.Stop(ctx, stopped.Id); err != nil {
		t.Fatal(err)
	}
	// The kill exits 129, but a requested stop is not an error.
	if a := f.waitStatus(t, stopped.Id, avenv1.AgentStatus_AGENT_STATUS_DONE); a.StatusDetail != "stopped" {
		t.Fatalf("stopped detail = %q", a.StatusDetail)
	}
	// Stopping a finished agent is a no-op and keeps its status.
	if err := f.svc.Stop(ctx, bad.Id); err != nil {
		t.Fatal(err)
	}
	if a, _ := f.svc.Get(ctx, bad.Id); a.Status != avenv1.AgentStatus_AGENT_STATUS_ERROR {
		t.Fatalf("stop after exit changed status: %v", a)
	}
	if !slices.Contains(f.terms.killed, stopped.SessionId) {
		t.Fatalf("killed %v", f.terms.killed)
	}
	if err := f.svc.Stop(ctx, "agt_missing"); err == nil {
		t.Fatal("stop unknown agent: want error")
	}
}

// StopBy records which agent stopped it and keeps its session; a restart
// clears that, and the user's Stop never sets it.
func TestStopBy(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	sleep := &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindShell, Argv: []string{"sleep", "100"}}
	a := f.start(t, sleep)
	if err := f.svc.StopBy(ctx, a.Id, "agt_coord"); err != nil {
		t.Fatal(err)
	}
	got := f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	if got.StoppedByAgentId != "agt_coord" || got.StoppedAtUnixMs == 0 || !got.EndedOnPurpose || got.StatusDetail != "stopped" {
		t.Fatalf("stopped by an agent: %v", got)
	}
	if !slices.Contains(f.terms.kept, a.SessionId) || slices.Contains(f.terms.closing, a.SessionId) {
		t.Fatalf("kept %v closing %v", f.terms.kept, f.terms.closing)
	}
	again, err := f.svc.Restart(ctx, &avenv1.RestartAgentRequest{AgentId: a.Id})
	if err != nil {
		t.Fatal(err)
	}
	if again.StoppedByAgentId != "" || again.StoppedAtUnixMs != 0 {
		t.Fatalf("after restart: %v", again)
	}

	b := f.start(t, sleep)
	if err := f.svc.Stop(ctx, b.Id); err != nil {
		t.Fatal(err)
	}
	if got := f.waitStatus(t, b.Id, avenv1.AgentStatus_AGENT_STATUS_DONE); got.StoppedByAgentId != "" || !slices.Contains(f.terms.closing, b.SessionId) {
		t.Fatalf("stopped by the user: %v closing %v", got, f.terms.closing)
	}
}

func TestOutputActivity(t *testing.T) {
	f := newFixture(t)
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindShell, Argv: []string{"make"}})
	f.terms.output(a.SessionId, "compiling\n")
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_WORKING)
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_IDLE)
	f.terms.output(a.SessionId, "more\n")
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_WORKING)
	f.terms.exit(a.SessionId, 0)
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
}

// A daemon that stops cleanly (SIGTERM: an update, pkill avend) closes its
// sessions, which SIGHUPs the agents. Those exits are the shutdown's, so the
// next daemon finds the agents live and offers to resume them.
func TestShutdownLeavesAgentsResumable(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_a", Kind: KindClaudeCode})
	f.svc.Shutdown()
	f.terms.exit(a.SessionId, 129)
	// track returns without writing; give it the time a write would take.
	time.Sleep(50 * time.Millisecond)
	if got, _ := f.svc.Get(ctx, a.Id); got.Status == avenv1.AgentStatus_AGENT_STATUS_ERROR || got.Status == avenv1.AgentStatus_AGENT_STATUS_DONE {
		t.Fatalf("agent after shutdown = %v, want it still live", got)
	}

	svc, err := New(ctx, f.db, f.bus, newFakeTerms(), Options{DataDir: f.data})
	if err != nil {
		t.Fatal(err)
	}
	got, _ := svc.Get(ctx, a.Id)
	if got.Status != avenv1.AgentStatus_AGENT_STATUS_ERROR || got.StatusDetail != endedByRestartDetail || !got.EndedByRestart {
		t.Fatalf("agent after restart = %v, want ended by restart", got)
	}

	// Without a shutdown, the same exit is the agent's own.
	f2 := newFixture(t)
	b := f2.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_a", Kind: KindClaudeCode})
	f2.terms.exit(b.SessionId, 129)
	f2.waitStatus(t, b.Id, avenv1.AgentStatus_AGENT_STATUS_ERROR)
}

func TestRestartRecoveryAndListFilter(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	live := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_a", Kind: KindClaudeCode})
	_ = f.svc.ReportHook(ctx, live.Id, "Notification", []byte(`{"message":"?"}`))
	done := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt_b", Kind: KindShell, Argv: []string{"true"}})
	f.terms.exit(done.SessionId, 0)
	f.waitStatus(t, done.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)

	// A new daemon on the same database.
	svc, err := New(ctx, f.db, f.bus, newFakeTerms(), Options{DataDir: f.data})
	if err != nil {
		t.Fatal(err)
	}
	a, _ := svc.Get(ctx, live.Id)
	if a.Status != avenv1.AgentStatus_AGENT_STATUS_ERROR || a.StatusDetail != "ended by restart" || !a.EndedByRestart {
		t.Fatalf("live agent after restart = %v", a)
	}
	if d, _ := svc.Get(ctx, done.Id); d.Status != avenv1.AgentStatus_AGENT_STATUS_DONE {
		t.Fatalf("done agent after restart = %v", d)
	}

	for wt, want := range map[string][]string{"": {done.Id, live.Id}, "wt_a": {live.Id}, "wt_b": {done.Id}, "wt_c": {}} {
		list, err := svc.List(ctx, wt, false)
		if err != nil {
			t.Fatal(err)
		}
		var got []string
		for _, a := range list {
			got = append(got, a.Id)
		}
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal(got, want) {
			t.Errorf("list %q = %v, want %v", wt, got, want)
		}
	}
}

func TestHandlers(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgentKinds{ListAgentKinds: &avenv1.ListAgentKindsRequest{}}})
	if n := len(r.GetAgentKindList().GetKinds()); n != len(kindDefs) {
		t.Fatalf("kinds: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode, Prompt: "hi"}}})
	a := r.GetAgent()
	if a.GetId() == "" || a.GetStatus() != avenv1.AgentStatus_AGENT_STATUS_STARTING {
		t.Fatalf("start: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindCodex}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("start missing codex: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReportAgentHook{ReportAgentHook: &avenv1.ReportAgentHookRequest{AgentId: a.Id, Event: "UserPromptSubmit"}}})
	if r.GetOk() == nil {
		t.Fatalf("report: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReportAgentHook{ReportAgentHook: &avenv1.ReportAgentHookRequest{AgentId: "agt_nope", Event: "Stop"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("report unknown: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgents{ListAgents: &avenv1.ListAgentsRequest{WorktreeId: "wt"}}})
	if l := r.GetAgentList().GetAgents(); len(l) != 1 || l[0].Status != avenv1.AgentStatus_AGENT_STATUS_WORKING {
		t.Fatalf("list: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgents{ListAgents: &avenv1.ListAgentsRequest{WorktreeId: "other"}}})
	if l := r.GetAgentList().GetAgents(); len(l) != 0 {
		t.Fatalf("list other: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: a.Id}}})
	if r.GetOk() == nil {
		t.Fatalf("stop: %v", r)
	}
	if got := f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE); got.StatusDetail != "stopped" {
		t.Fatalf("stopped detail = %q", got.StatusDetail)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: "agt_nope"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("stop unknown: %v", r)
	}
}

func TestStopIsDoneWhateverExitCode(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	stopped := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindShell, Argv: []string{"sleep", "100"}})
	crashed := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindShell, Argv: []string{"sleep", "100"}})
	if err := f.svc.Stop(ctx, stopped.Id); err != nil { // fake kill exits 129
		t.Fatal(err)
	}
	if a := f.waitStatus(t, stopped.Id, avenv1.AgentStatus_AGENT_STATUS_DONE); a.StatusDetail != "stopped" {
		t.Fatalf("stopped: %v", a)
	}
	// An exit nobody asked for is still an error.
	f.terms.exit(crashed.SessionId, 137)
	if a := f.waitStatus(t, crashed.Id, avenv1.AgentStatus_AGENT_STATUS_ERROR); a.StatusDetail != "exited with code 137" {
		t.Fatalf("crashed: %v", a)
	}
	if len(f.svc.stopping) != 0 {
		t.Fatalf("stop marks left behind: %v", f.svc.stopping)
	}
	// Stopped on purpose: its session closes (ended_by CLOSED); the crash's does not.
	f.terms.mu.Lock()
	closing := slices.Clone(f.terms.closing)
	f.terms.mu.Unlock()
	if !slices.Equal(closing, []string{stopped.SessionId}) {
		t.Fatalf("closing = %v, want only %s", closing, stopped.SessionId)
	}
}

func TestStartupWaitNeedsInput(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	f.svc.startWait = 100 * time.Millisecond
	ctx := context.Background()
	N := avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT

	t.Run("hooks take over", func(t *testing.T) {
		a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
		// Output keeps coming (the CLI drawing its trust prompt): not yet.
		for range 5 {
			f.terms.output(a.SessionId, "Do you trust the files in this folder?\n")
			time.Sleep(40 * time.Millisecond)
		}
		if got, _ := f.svc.Get(ctx, a.Id); got.Status != avenv1.AgentStatus_AGENT_STATUS_STARTING {
			t.Fatalf("while output flows: %v", got.Status)
		}
		// Quiet: waiting on the user.
		if got := f.waitStatus(t, a.Id, N); got.StatusDetail != "Waiting for input in the terminal" {
			t.Fatalf("detail = %q", got.StatusDetail)
		}
		// The user answers; Claude starts and its hooks drive status again.
		if err := f.svc.ReportHook(ctx, a.Id, "SessionStart", []byte(`{"transcript_path":"/t.jsonl"}`)); err != nil {
			t.Fatal(err)
		}
		f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_IDLE)
		f.terms.output(a.SessionId, "redraw")
		time.Sleep(250 * time.Millisecond)
		if got, _ := f.svc.Get(ctx, a.Id); got.Status != avenv1.AgentStatus_AGENT_STATUS_IDLE {
			t.Fatalf("after hook, quiet output changed status to %v", got.Status)
		}
	})

	t.Run("no wait after a hook", func(t *testing.T) {
		a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
		// A hook Aven doesn't map leaves it STARTING, but hooks are live.
		if err := f.svc.ReportHook(ctx, a.Id, "SomethingNew", nil); err != nil {
			t.Fatal(err)
		}
		time.Sleep(250 * time.Millisecond)
		if got, _ := f.svc.Get(ctx, a.Id); got.Status != avenv1.AgentStatus_AGENT_STATUS_STARTING {
			t.Fatalf("status = %v, want STARTING", got.Status)
		}
	})

	t.Run("hookless kind", func(t *testing.T) {
		a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindShell, Argv: []string{"read"}})
		f.waitStatus(t, a.Id, N)
		// New output: the activity rules take over.
		f.terms.output(a.SessionId, "ok\n")
		if got := f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_WORKING); got.StatusDetail != "" {
			t.Fatalf("detail = %q", got.StatusDetail)
		}
		f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_IDLE)
		time.Sleep(250 * time.Millisecond)
		if got, _ := f.svc.Get(ctx, a.Id); got.Status != avenv1.AgentStatus_AGENT_STATUS_IDLE {
			t.Fatalf("startup wait fired again: %v", got.Status)
		}
		f.terms.exit(a.SessionId, 0)
		f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	})
}

// Instant agents run with no worktree, in the requested cwd, are listed by
// the instant filter, and hooks drive their status like any other agent.
func TestHandlersInstantAgent(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	start := func(req *avenv1.StartAgentRequest) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: req}})
	}

	dir := t.TempDir()
	a := start(&avenv1.StartAgentRequest{Kind: KindClaudeCode, Instant: true, Cwd: dir}).GetAgent()
	if a == nil || !a.Instant || a.WorktreeId != "" || a.Cwd != dir || a.SessionId == "" {
		t.Fatalf("instant start: %v", a)
	}
	if o := f.terms.last(); !o.Instant || o.Cwd != dir || o.WorktreeID != "" {
		t.Fatalf("session options %+v", o)
	}
	// No cwd: the session picks the home directory (sessions.Manager does).
	sh := start(&avenv1.StartAgentRequest{Kind: KindShell, Argv: []string{"sh"}, Instant: true}).GetAgent()
	if sh == nil || !sh.Instant || f.terms.last().Cwd != "" {
		t.Fatalf("instant shell: %v %+v", sh, f.terms.last())
	}
	start(&avenv1.StartAgentRequest{Kind: KindShell, Argv: []string{"sh"}, WorktreeId: "wt"})

	// Hooks work without a worktree.
	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReportAgentHook{ReportAgentHook: &avenv1.ReportAgentHookRequest{
		AgentId: a.Id, Event: "Notification", PayloadJson: []byte(`{"message":"Claude needs your permission"}`),
	}}}); r.GetOk() == nil {
		t.Fatalf("hook: %v", r)
	}
	if got := f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT); got.StatusDetail != "Claude needs your permission" || got.Cwd != dir {
		t.Fatalf("after hook: %v", got)
	}

	list := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgents{ListAgents: &avenv1.ListAgentsRequest{Instant: true}}}).GetAgentList().GetAgents()
	if len(list) != 2 {
		t.Fatalf("instant list: %v", list)
	}
	for _, x := range list {
		if !x.Instant {
			t.Fatalf("non-instant agent in instant list: %v", x)
		}
	}
	if n := len(c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgents{ListAgents: &avenv1.ListAgentsRequest{}}}).GetAgentList().GetAgents()); n != 3 {
		t.Fatalf("unfiltered list has %d agents, want 3", n)
	}

	for name, req := range map[string]*avenv1.StartAgentRequest{
		"no worktree, not instant": {Kind: KindClaudeCode},
		"instant with worktree":    {Kind: KindClaudeCode, Instant: true, WorktreeId: "wt"},
	} {
		if r := start(req); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("%s: %v", name, r)
		}
	}
}

// An agent started through the `aven` CLI with a parent terminal closes by
// itself unless --keep (StartAgentRequest.keep); one without a parent, or
// the user's, never does.
func TestStartAutoClose(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	for _, c := range []struct {
		parent string
		keep   bool
		want   bool
	}{
		{"ses_p", false, true},
		{"ses_p", true, false},
		{"", false, false},
	} {
		f.start(t, &avenv1.StartAgentRequest{Instant: true, Kind: KindClaudeCode, ParentSessionId: c.parent, Keep: c.keep})
		if got := f.terms.last(); got.AutoClose != c.want || got.ParentSessionID != c.parent {
			t.Errorf("parent %q keep %v: AutoClose %v, want %v", c.parent, c.keep, got.AutoClose, c.want)
		}
	}
}

// A profile started machine-wide is a bot: a second start of the same
// profile on the machine, or a restart of an ended one, is refused with
// ALREADY_EXISTS naming the running one, while it runs. Worktree starts of
// the profile and other profiles are not limited; once the bot ends, the
// profile starts again.
func TestHandlersOneBotPerProfile(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	for _, name := range []string{"helper", "other"} {
		if _, err := f.svc.SaveProfile(&avenv1.AgentProfile{Name: name, Kind: KindClaudeCode}, true); err != nil {
			t.Fatal(err)
		}
	}
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	start := func(req *avenv1.StartAgentRequest) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: req}})
	}

	first := start(&avenv1.StartAgentRequest{Profile: "helper", Instant: true}).GetAgent()
	if first == nil || first.SessionId == "" {
		t.Fatal("first bot did not start")
	}
	r := start(&avenv1.StartAgentRequest{Profile: "helper", Instant: true})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS || !strings.Contains(r.GetError().GetMessage(), first.Id) {
		t.Fatalf("second bot: %v", r)
	}
	if a := start(&avenv1.StartAgentRequest{Profile: "other", Instant: true}).GetAgent(); a == nil {
		t.Fatal("another profile's bot was refused")
	}
	if a := start(&avenv1.StartAgentRequest{Profile: "helper", WorktreeId: "wt"}).GetAgent(); a == nil {
		t.Fatal("the profile in a worktree was refused")
	}

	// Ended: the profile starts again; the old bot cannot come back beside the new one.
	f.terms.exit(first.SessionId, 0)
	f.waitStatus(t, first.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	second := start(&avenv1.StartAgentRequest{Profile: "helper", Instant: true}).GetAgent()
	if second == nil {
		t.Fatal("bot did not start after the first ended")
	}
	if r := restartCall(c, first.Id, false); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS {
		t.Fatalf("restart beside a running bot: %v", r)
	}
	f.terms.exit(second.SessionId, 0)
	f.waitStatus(t, second.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	if r := restartCall(c, first.Id, false); r.GetAgent() == nil {
		t.Fatalf("restart with no bot running: %v", r)
	}
}

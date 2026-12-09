package agents

import (
	"context"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

func count(argv []string, flag string) int {
	n := 0
	for _, a := range argv {
		if a == flag {
			n++
		}
	}
	return n
}

func setSkip(t *testing.T, c *rpc.TestClient, on bool) *avenv1.AgentSettings {
	t.Helper()
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentSettings{SetAgentSettings: &avenv1.SetAgentSettingsRequest{SkipPermissions: proto.Bool(on)}}})
	if r.GetAgentSettings() == nil {
		t.Fatalf("set_agent_settings: %v", r)
	}
	return r.GetAgentSettings()
}

func TestSkipPermissionsHandlers(t *testing.T) {
	fakeCLIs(t, "claude", "codex", "gemini")
	f := newFixture(t)
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)

	start := func(req *avenv1.StartAgentRequest) (*avenv1.Agent, []string) {
		t.Helper()
		if req.WorktreeId == "" {
			req.WorktreeId = "wt"
		}
		r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: req}})
		if r.GetAgent() == nil {
			t.Fatalf("start %v: %v", req, r)
		}
		return r.GetAgent(), f.terms.last().Argv
	}

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetAgentSettings{GetAgentSettings: &avenv1.GetAgentSettingsRequest{}}})
	if !r.GetAgentSettings().GetSkipPermissions() {
		t.Fatalf("default settings: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgentKinds{ListAgentKinds: &avenv1.ListAgentKindsRequest{}}})
	flags := map[string]string{}
	for _, k := range r.GetAgentKindList().GetKinds() {
		flags[k.Id] = k.SkipPermissionsFlag
	}
	if flags[KindClaudeCode] != ClaudeSkipPermissionsFlag || flags[KindCodex] != CodexSkipPermissionsFlag || flags[KindGemini] != "" || flags[KindShell] != "" {
		t.Fatalf("kind flags: %v", flags)
	}

	// Default: claude-code gets the flag, before --settings and the prompt.
	a, argv := start(&avenv1.StartAgentRequest{Kind: KindClaudeCode, Prompt: "hi"})
	if !a.SkipPermissions || count(argv, ClaudeSkipPermissionsFlag) != 1 || argv[len(argv)-1] != "hi" ||
		slices.Index(argv, ClaudeSkipPermissionsFlag) > slices.Index(argv, "--settings") {
		t.Fatalf("default claude: skip=%v argv=%q", a.SkipPermissions, argv)
	}
	// Codex maps to its own flag.
	a, argv = start(&avenv1.StartAgentRequest{Kind: KindCodex})
	if !a.SkipPermissions || count(argv, CodexSkipPermissionsFlag) != 1 {
		t.Fatalf("codex: skip=%v argv=%q", a.SkipPermissions, argv)
	}
	// Kinds without a flag and shell commands are untouched.
	a, argv = start(&avenv1.StartAgentRequest{Kind: KindGemini})
	if a.SkipPermissions || !slices.Equal(argv, []string{"gemini"}) {
		t.Fatalf("gemini: skip=%v argv=%q", a.SkipPermissions, argv)
	}
	a, argv = start(&avenv1.StartAgentRequest{Kind: KindShell, Argv: []string{"bash", "-l"}, SkipPermissions: proto.Bool(true)})
	if a.SkipPermissions || !slices.Equal(argv, []string{"bash", "-l"}) {
		t.Fatalf("shell: skip=%v argv=%q", a.SkipPermissions, argv)
	}
	// The flag already in argv is not added twice.
	a, argv = start(&avenv1.StartAgentRequest{Kind: KindClaudeCode, Argv: []string{ClaudeSkipPermissionsFlag}})
	if !a.SkipPermissions || count(argv, ClaudeSkipPermissionsFlag) != 1 {
		t.Fatalf("duplicate: argv=%q", argv)
	}
	// The request override wins over the setting, both ways.
	a, argv = start(&avenv1.StartAgentRequest{Kind: KindClaudeCode, SkipPermissions: proto.Bool(false)})
	if a.SkipPermissions || count(argv, ClaudeSkipPermissionsFlag) != 0 {
		t.Fatalf("override off: argv=%q", argv)
	}

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := f.bus.Subscribe(ctx)
	if st := setSkip(t, c, false); st.SkipPermissions {
		t.Fatalf("set off: %v", st)
	}
	// Every client hears of the change.
	select {
	case e := <-evs:
		if st := e.GetAgentSettingsChanged(); st == nil || st.SkipPermissions {
			t.Fatalf("event %v", e)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("no agent_settings_changed event")
	}
	a, argv = start(&avenv1.StartAgentRequest{Kind: KindClaudeCode})
	if a.SkipPermissions || count(argv, ClaudeSkipPermissionsFlag) != 0 {
		t.Fatalf("setting off: argv=%q", argv)
	}
	a, argv = start(&avenv1.StartAgentRequest{Kind: KindCodex})
	if a.SkipPermissions || count(argv, CodexSkipPermissionsFlag) != 0 {
		t.Fatalf("setting off codex: argv=%q", argv)
	}
	a, argv = start(&avenv1.StartAgentRequest{Kind: KindClaudeCode, SkipPermissions: proto.Bool(true)})
	if !a.SkipPermissions || count(argv, ClaudeSkipPermissionsFlag) != 1 {
		t.Fatalf("override on: argv=%q", argv)
	}
	// A flag the user typed still shows on the agent.
	a, _ = start(&avenv1.StartAgentRequest{Kind: KindClaudeCode, Argv: []string{ClaudeSkipPermissionsFlag}})
	if !a.SkipPermissions {
		t.Fatalf("typed flag with setting off: %v", a)
	}
	// An empty set changes nothing.
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentSettings{SetAgentSettings: &avenv1.SetAgentSettingsRequest{}}})
	if r.GetAgentSettings() == nil || r.GetAgentSettings().GetSkipPermissions() {
		t.Fatalf("empty set: %v", r)
	}

	// The marker is stored with the agent.
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgents{ListAgents: &avenv1.ListAgentsRequest{}}})
	n := 0
	for _, a := range r.GetAgentList().GetAgents() {
		if a.SkipPermissions {
			n++
		}
	}
	if n != 5 {
		t.Fatalf("agents with skip_permissions = %d, want 5: %v", n, r)
	}
}

func TestSkipPermissionsProfiles(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	save := func(p *avenv1.AgentProfile) {
		t.Helper()
		if _, err := f.svc.SaveProfile(p, false); err != nil {
			t.Fatal(err)
		}
	}
	save(&avenv1.AgentProfile{Name: "plain", Kind: KindClaudeCode})
	save(&avenv1.AgentProfile{Name: "asks", Kind: KindClaudeCode, SkipPermissions: proto.Bool(false)})
	save(&avenv1.AgentProfile{Name: "planner", Kind: KindClaudeCode, PermissionMode: "plan"})
	save(&avenv1.AgentProfile{Name: "flagged", Kind: KindClaudeCode, ExtraArgs: []string{ClaudeSkipPermissionsFlag}})

	// skip_permissions: false survives the YAML round trip.
	if p, err := f.svc.Profile("asks"); err != nil || p.SkipPermissions == nil || p.GetSkipPermissions() {
		t.Fatalf("asks profile: %v %v", p, err)
	}
	for name, want := range map[string]bool{"plain": true, "asks": false, "planner": false, "flagged": true} {
		a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Profile: name})
		argv := f.terms.last().Argv
		if a.SkipPermissions != want || count(argv, ClaudeSkipPermissionsFlag) != map[bool]int{true: 1}[want] {
			t.Errorf("profile %s: skip=%v argv=%q, want %v", name, a.SkipPermissions, argv, want)
		}
		pv, err := f.svc.PreviewProfile(ctx, name, "")
		if err != nil || count(pv.Argv, ClaudeSkipPermissionsFlag) != map[bool]int{true: 1}[want] {
			t.Errorf("preview %s: %q %v", name, pv.GetArgv(), err)
		}
	}
	// The request overrides the profile.
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Profile: "asks", SkipPermissions: proto.Bool(true)})
	if !a.SkipPermissions {
		t.Fatalf("override profile: %v", a)
	}
}

func TestSkipPermissionsSettingSurvivesRestart(t *testing.T) {
	path := filepath.Join(t.TempDir(), "aven.db")
	ctx := context.Background()
	open := func() (*Service, *store.DB) {
		t.Helper()
		db, err := store.Open(path)
		if err != nil {
			t.Fatal(err)
		}
		svc, err := New(ctx, db, events.New(), newFakeTerms(), Options{DataDir: t.TempDir()})
		if err != nil {
			t.Fatal(err)
		}
		return svc, db
	}
	svc, db := open()
	if _, err := svc.SetSettings(ctx, &avenv1.SetAgentSettingsRequest{SkipPermissions: proto.Bool(false)}); err != nil {
		t.Fatal(err)
	}
	db.Close()

	svc, db = open()
	defer db.Close()
	if st, err := svc.Settings(ctx); err != nil || st.SkipPermissions {
		t.Fatalf("after restart: %v %v", st, err)
	}
}

func TestSkipsPermissionsSpellings(t *testing.T) {
	for _, c := range []struct {
		flag string
		argv []string
		want bool
	}{
		{ClaudeSkipPermissionsFlag, []string{"claude", "--dangerously-skip-permissions"}, true},
		{ClaudeSkipPermissionsFlag, []string{"claude", "--permission-mode", "bypassPermissions"}, true},
		{ClaudeSkipPermissionsFlag, []string{"claude", "--permission-mode=bypassPermissions"}, true},
		{ClaudeSkipPermissionsFlag, []string{"claude", "--permission-mode", "plan"}, false},
		{ClaudeSkipPermissionsFlag, []string{"claude", "--permission-mode"}, false},
		{ClaudeSkipPermissionsFlag, []string{"claude", "--allow-dangerously-skip-permissions"}, false},
		{ClaudeSkipPermissionsFlag, []string{"claude", "--yolo"}, false},
		{CodexSkipPermissionsFlag, []string{"codex", "--dangerously-bypass-approvals-and-sandbox"}, true},
		{CodexSkipPermissionsFlag, []string{"codex", "--yolo"}, true},
		{CodexSkipPermissionsFlag, []string{"codex", "--permission-mode", "bypassPermissions"}, false},
		{"", []string{"--dangerously-skip-permissions"}, false},
	} {
		if got := SkipsPermissions(c.flag, c.argv); got != c.want {
			t.Errorf("SkipsPermissions(%s, %q) = %v", c.flag, c.argv, got)
		}
	}
}

// A start whose argv or profile skips prompts under another spelling is
// recorded as skipping, and gets no second skip flag.
func TestSkipPermissionsOtherSpellings(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	if _, err := f.svc.SaveProfile(&avenv1.AgentProfile{Name: "bypass", Kind: KindClaudeCode, PermissionMode: ClaudeBypassPermissionMode}, false); err != nil {
		t.Fatal(err)
	}
	for name, req := range map[string]*avenv1.StartAgentRequest{
		"argv":         {WorktreeId: "wt", Kind: KindClaudeCode, Argv: []string{"--permission-mode", "bypassPermissions"}, SkipPermissions: proto.Bool(false)},
		"argv joined":  {WorktreeId: "wt", Kind: KindClaudeCode, Argv: []string{"--permission-mode=bypassPermissions"}, SkipPermissions: proto.Bool(false)},
		"profile mode": {WorktreeId: "wt", Profile: "bypass"},
	} {
		a := f.start(t, req)
		argv := f.terms.last().Argv
		if !a.SkipPermissions || count(argv, ClaudeSkipPermissionsFlag) != 0 {
			t.Errorf("%s: skip=%v argv=%q", name, a.SkipPermissions, argv)
		}
	}
}

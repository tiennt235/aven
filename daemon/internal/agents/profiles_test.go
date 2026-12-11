package agents

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// fullProfile sets every field.
func fullProfile(kind string) *avenv1.AgentProfile {
	return &avenv1.AgentProfile{
		Name:          "pr-bot",
		Description:   "test bot",
		Kind:          kind,
		Model:         "opus",
		SystemPrompt:  "Be terse.",
		InitialPrompt: "Look at the PR.",
		McpServers: map[string]*avenv1.McpServer{
			"github": {Command: "gh-mcp", Args: []string{"--stdio"}, Env: map[string]string{"GH_HOST": "github.com"}},
			"docs":   {Url: "https://mcp.example.com/mcp", Headers: map[string]string{"X-Team": "aven"}},
		},
		AllowedTools:    []string{"Read", "Bash(git *)"},
		DisallowedTools: []string{"WebFetch"},
		PermissionMode:  "plan",
		ExtraArgs:       []string{"--verbose"},
		Env:             map[string]string{"FOO": "bar", "AVEN_AGENT_ID": "spoofed"},
		NewWorktree:     false,
	}
}

func TestProfileYAMLRoundTrip(t *testing.T) {
	f := newFixture(t)
	p := fullProfile(KindClaudeCode)
	p.NewWorktree = true
	saved, err := f.svc.SaveProfile(p, false)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(f.data, "profiles", "pr-bot.yaml")
	if saved.Path != path {
		t.Fatalf("path = %q", saved.Path)
	}
	want := proto.Clone(p).(*avenv1.AgentProfile)
	want.Path = path
	want.MemoryPath = filepath.Join(f.data, "profiles", "memory", "pr-bot", "MEMORY.md")
	if !proto.Equal(saved, want) {
		t.Fatalf("saved = %v\nwant  %v", saved, want)
	}
	data, _ := os.ReadFile(path)
	text := string(data)
	if !strings.HasPrefix(text, "# Aven agent profile") || strings.Contains(text, "path:") ||
		!strings.Contains(text, "system_prompt: Be terse.") || !strings.Contains(text, "new_worktree: true") {
		t.Fatalf("file:\n%s", text)
	}
	got, err := f.svc.Profile("pr-bot")
	if err != nil || !proto.Equal(got, want) {
		t.Fatalf("reload = %v, %v", got, err)
	}

	// A hand-written file in snake_case; the file name wins over name:.
	hand := "name: other\nkind: codex\nallowed_tools: [Read]\nmcp_servers:\n  fs:\n    command: mcp-fs\n    args: [/tmp]\nunknown_key: ignored\n"
	if err := os.WriteFile(filepath.Join(f.data, "profiles", "hand.yaml"), []byte(hand), 0o600); err != nil {
		t.Fatal(err)
	}
	h, err := f.svc.Profile("hand")
	if err != nil {
		t.Fatal(err)
	}
	if h.Name != "hand" || h.Kind != KindCodex || !slices.Equal(h.AllowedTools, []string{"Read"}) ||
		h.McpServers["fs"].GetCommand() != "mcp-fs" || !slices.Equal(h.McpServers["fs"].GetArgs(), []string{"/tmp"}) {
		t.Fatalf("hand = %v", h)
	}

	if err := f.svc.DeleteProfile("pr-bot"); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.Profile("pr-bot"); err == nil {
		t.Fatal("deleted profile still loads")
	}
	if err := f.svc.DeleteProfile("pr-bot"); err == nil {
		t.Fatal("delete missing: want error")
	}
}

func TestProfileErrorsAndValidation(t *testing.T) {
	f := newFixture(t)
	dir := filepath.Join(f.data, "profiles")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	for name, body := range map[string]string{
		"broken.yaml": "kind: [unclosed\n",
		"nokind.yaml": "kind: emacs\n",
		"Upper.yaml":  "kind: shell\n",
		"badmcp.yaml": "kind: claude-code\nmcp_servers:\n  x:\n    command: a\n    url: http://b\n",
		"fine.yaml":   "kind: shell\nextra_args: [make]\n",
		"notes.txt":   "not a profile",
	} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	list, err := f.svc.ListProfiles()
	if err != nil {
		t.Fatal(err)
	}
	var names []string
	for _, p := range list.Profiles {
		names = append(names, p.Name)
	}
	if want := []string{"fine"}; !slices.Equal(names, want) {
		t.Fatalf("profiles = %v, want %v", names, want)
	}
	if len(list.Errors) != 4 {
		t.Fatalf("errors = %q", list.Errors)
	}
	for i, prefix := range []string{"Upper.yaml: ", "badmcp.yaml: ", "broken.yaml: ", "nokind.yaml: "} {
		if !strings.HasPrefix(list.Errors[i], prefix) {
			t.Errorf("error %d = %q, want prefix %q", i, list.Errors[i], prefix)
		}
	}

	for _, p := range []*avenv1.AgentProfile{
		{Name: "Bad", Kind: KindShell},
		{Name: "-x", Kind: KindShell},
		{Name: "../x", Kind: KindShell},
		{Name: "ok", Kind: "nope"},
		{Name: "ok", Kind: KindCodex, McpServers: map[string]*avenv1.McpServer{"a.b": {Command: "x"}}},
		{Name: "ok", Kind: KindCodex, McpServers: map[string]*avenv1.McpServer{"a": {}}},
		{Name: "ok", Kind: KindCodex, McpServers: map[string]*avenv1.McpServer{"a": {Command: "x", Env: map[string]string{"A=B": "c"}}}},
	} {
		if _, err := f.svc.SaveProfile(p, false); err == nil {
			t.Errorf("save %v: want error", p)
		}
	}
}

func TestStartupWritesNoProfiles(t *testing.T) {
	f := newFixture(t)
	dir := filepath.Join(f.data, "profiles")
	if _, err := os.Stat(dir); !os.IsNotExist(err) {
		t.Fatalf("profiles dir created on startup: %v", err)
	}
	list, err := f.svc.ListProfiles()
	if err != nil || len(list.Profiles) != 0 || len(list.Errors) != 0 {
		t.Fatalf("list = %v, %v", list, err)
	}
	// Files from an earlier version stay as they are.
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	old := "kind: claude-code\ndescription: mine\n"
	if err := os.WriteFile(filepath.Join(dir, "reviewer.yaml"), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := New(context.Background(), f.db, f.bus, f.terms, Options{DataDir: f.data}); err != nil {
		t.Fatal(err)
	}
	entries, _ := os.ReadDir(dir)
	data, _ := os.ReadFile(filepath.Join(dir, "reviewer.yaml"))
	if len(entries) != 1 || string(data) != old {
		t.Fatalf("profiles dir changed: %v %q", entries, data)
	}
}

func TestProfileTemplates(t *testing.T) {
	list := ProfileTemplates()
	var names []string
	for _, p := range list.Profiles {
		names = append(names, p.Name)
		if err := validateProfile(p); err != nil || p.Description == "" || p.Path != "" {
			t.Errorf("template %s: %v, %v", p.Name, p, err)
		}
	}
	if want := []string{"reviewer", "ci-fixer"}; !slices.Equal(names, want) {
		t.Fatalf("templates = %v, want %v", names, want)
	}
	// Callers get copies.
	list.Profiles[0].Name = "changed"
	if ProfileTemplates().Profiles[0].Name != "reviewer" {
		t.Fatal("template mutated through a returned copy")
	}
}

func TestCompilePerKind(t *testing.T) {
	f := newFixture(t)
	f.svc.opts.AvendPath = "/bin/avend"
	dir := filepath.Join(f.data, "agents", "agt_1")
	req := &avenv1.StartAgentRequest{Prompt: "Fix #12.", Argv: []string{"--req"}}
	cases := map[string]struct {
		argv     []string
		warnings int
	}{
		KindClaudeCode: {argv: []string{"claude", "--model", "opus", "--append-system-prompt", "Be terse.",
			"--mcp-config", filepath.Join(dir, "mcp.json"),
			"--allowedTools", "Read", "Bash(git *)", "--disallowedTools", "WebFetch",
			"--permission-mode", "plan", "--verbose", "--req",
			"--settings", filepath.Join(dir, "claude-settings.json"),
			"Look at the PR.\n\nFix #12."}},
		KindCodex: {argv: []string{"codex", "-c", `notify=["/bin/avend","hook","codex-notify"]`, "--model", "opus",
			"-c", `mcp_servers.docs.url="https://mcp.example.com/mcp"`,
			"-c", `mcp_servers.docs.http_headers.X-Team="aven"`,
			"-c", `mcp_servers.github.command="gh-mcp"`,
			"-c", `mcp_servers.github.args=["--stdio"]`,
			"-c", `mcp_servers.github.env.GH_HOST="github.com"`,
			"--verbose", "--req",
			"Be terse.\n\nLook at the PR.\n\nFix #12."}, warnings: 3},
		KindGemini: {argv: []string{"gemini", "--model", "opus", "--verbose", "--req",
			"-i", "Be terse.\n\nLook at the PR.\n\nFix #12."}, warnings: 4},
		KindShell: {argv: []string{"--verbose", "--req", "Look at the PR.\n\nFix #12."}, warnings: 6},
	}
	for kind, want := range cases {
		t.Run(kind, func(t *testing.T) {
			k, _ := findKind(kind)
			l, err := f.svc.compile(k, fullProfile(kind), "agt_1", req, false)
			if err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(l.argv, want.argv) {
				t.Fatalf("argv:\n got %q\nwant %q", l.argv, want.argv)
			}
			// Profile env first and sorted; Aven's own last, so it wins.
			wantEnv := []string{"AVEN_AGENT_ID=spoofed", "FOO=bar", "AVEN_AGENT_ID=agt_1", "AVEN_SOCKET=/run/a.sock", "AVEN_HOOK_SPOOL=" + f.svc.spoolPath()}
			if !slices.Equal(l.env, wantEnv) {
				t.Fatalf("env = %q", l.env)
			}
			if len(l.warnings) != want.warnings {
				t.Fatalf("warnings = %q", l.warnings)
			}
		})
	}
}

func TestClaudeMCPConfigFile(t *testing.T) {
	f := newFixture(t)
	k, _ := findKind(KindClaudeCode)
	l, err := f.svc.compile(k, fullProfile(KindClaudeCode), "agt_1", &avenv1.StartAgentRequest{}, false)
	if err != nil {
		t.Fatal(err)
	}
	var cfg map[string]map[string]map[string]any
	if err := json.Unmarshal([]byte(l.files[filepath.Join(f.data, "agents", "agt_1", "mcp.json")]), &cfg); err != nil {
		t.Fatal(err)
	}
	want := map[string]map[string]map[string]any{"mcpServers": {
		"github": {"command": "gh-mcp", "args": []any{"--stdio"}, "env": map[string]any{"GH_HOST": "github.com"}},
		"docs":   {"type": "http", "url": "https://mcp.example.com/mcp", "headers": map[string]any{"X-Team": "aven"}},
	}}
	gotJSON, _ := json.Marshal(cfg)
	wantJSON, _ := json.Marshal(want)
	if string(gotJSON) != string(wantJSON) {
		t.Fatalf("mcp.json = %s\nwant %s", gotJSON, wantJSON)
	}
	// No servers, no --mcp-config.
	l, _ = f.svc.compile(k, &avenv1.AgentProfile{Kind: KindClaudeCode}, "agt_1", &avenv1.StartAgentRequest{}, false)
	if slices.Contains(l.argv, "--mcp-config") || len(l.files) != 1 {
		t.Fatalf("argv = %q, files = %v", l.argv, l.files)
	}
}

// fakeWorktrees records CreateWorktree calls.
type fakeWorktrees struct {
	list    []*avenv1.Worktree
	created []*avenv1.CreateWorktreeRequest
}

func (w *fakeWorktrees) ListWorktrees(context.Context, *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error) {
	return w.list, nil
}

func (w *fakeWorktrees) CreateWorktree(_ context.Context, r *avenv1.CreateWorktreeRequest) (*avenv1.Worktree, error) {
	w.created = append(w.created, r)
	return &avenv1.Worktree{Id: "wt_new", ProjectId: r.ProjectId, Branch: r.Name}, nil
}

func TestStartWithProfile(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	if _, err := f.svc.SaveProfile(fullProfile(KindClaudeCode), false); err != nil {
		t.Fatal(err)
	}
	// The profile's kind wins over the request's.
	a, err := f.svc.Start(ctx, &avenv1.StartAgentRequest{WorktreeId: "wt_1", Kind: KindShell, Profile: "pr-bot", Prompt: "Go."})
	if err != nil {
		t.Fatal(err)
	}
	if a.Kind != KindClaudeCode || a.Profile != "pr-bot" || a.WorktreeId != "wt_1" {
		t.Fatalf("agent = %v", a)
	}
	o := f.terms.last()
	dir := filepath.Join(f.data, "agents", a.Id)
	if o.Argv[0] != "claude" || o.Argv[len(o.Argv)-1] != "Look at the PR.\n\nGo." ||
		!slices.Contains(o.Argv, filepath.Join(dir, "mcp.json")) {
		t.Fatalf("argv = %q", o.Argv)
	}
	if !slices.Contains(o.Env, "FOO=bar") || o.Env[len(o.Env)-3] != "AVEN_AGENT_ID="+a.Id {
		t.Fatalf("env = %q", o.Env)
	}
	for _, name := range []string{"mcp.json", "claude-settings.json"} {
		if _, err := os.Stat(filepath.Join(dir, name)); err != nil {
			t.Fatalf("%s not written: %v", name, err)
		}
	}
	if got, _ := f.svc.Get(ctx, a.Id); got.Profile != "pr-bot" {
		t.Fatalf("stored profile = %q", got.Profile)
	}

	if _, err := f.svc.Start(ctx, &avenv1.StartAgentRequest{WorktreeId: "wt_1", Profile: "missing"}); err == nil {
		t.Fatal("missing profile: want error")
	}
}

func TestStartProfileNewWorktree(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	p := &avenv1.AgentProfile{Name: "fixer", Kind: KindClaudeCode, NewWorktree: true}
	if _, err := f.svc.SaveProfile(p, false); err != nil {
		t.Fatal(err)
	}
	req := &avenv1.StartAgentRequest{WorktreeId: "wt_1", Profile: "fixer"}

	// No worktree support wired: a clear error, nothing started.
	if _, err := f.svc.Start(ctx, req); err == nil || !strings.Contains(err.Error(), "new worktree") {
		t.Fatalf("err = %v", err)
	}

	wts := &fakeWorktrees{list: []*avenv1.Worktree{
		{Id: "wt_0", ProjectId: "prj_a", Branch: "main"},
		{Id: "wt_1", ProjectId: "prj_b", Branch: "feature/login"},
	}}
	f.svc.opts.Worktrees = wts
	a, err := f.svc.Start(ctx, req)
	if err != nil {
		t.Fatal(err)
	}
	if len(wts.created) != 1 {
		t.Fatalf("created %v", wts.created)
	}
	c := wts.created[0]
	if c.ProjectId != "prj_b" || c.BaseRef != "feature/login" || !c.RunSetup ||
		!strings.HasPrefix(c.Name, "fixer-") || len(c.Name) != len("fixer-")+4 {
		t.Fatalf("create request = %v", c)
	}
	if a.WorktreeId != "wt_new" || f.terms.last().WorktreeID != "wt_new" {
		t.Fatalf("agent worktree = %q, session worktree = %q", a.WorktreeId, f.terms.last().WorktreeID)
	}

	req.WorktreeId = "wt_gone"
	if _, err := f.svc.Start(ctx, req); err == nil {
		t.Fatal("unknown worktree: want error")
	}
}

func TestPreviewProfile(t *testing.T) {
	f := newFixture(t)
	if _, err := f.svc.SaveProfile(fullProfile(KindGemini), false); err != nil {
		t.Fatal(err)
	}
	pv, err := f.svc.PreviewProfile(t.Context(), "pr-bot", "Hi.")
	if err != nil {
		t.Fatal(err)
	}
	if want := []string{"gemini", "--model", "opus", "--verbose", "-i", "Be terse.\n\nLook at the PR.\n\nHi."}; !slices.Equal(pv.Argv, want) {
		t.Fatalf("argv = %q", pv.Argv)
	}
	if len(pv.Warnings) != 4 || !slices.ContainsFunc(pv.Warnings, func(w string) bool { return strings.Contains(w, "mcp_servers are ignored") }) {
		t.Fatalf("warnings = %q", pv.Warnings)
	}
	if len(pv.Files) != 0 {
		t.Fatalf("files = %v", pv.Files)
	}

	if _, err := f.svc.SaveProfile(fullProfile(KindClaudeCode), false); err != nil {
		t.Fatal(err)
	}
	pv, err = f.svc.PreviewProfile(t.Context(), "pr-bot", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(pv.Files) != 2 || len(pv.Warnings) != 0 || !strings.Contains(pv.Files[filepath.Join(f.data, "agents", "agt_preview", "mcp.json")], "gh-mcp") {
		t.Fatalf("files = %v", pv.Files)
	}
	// Nothing written, nothing started.
	if _, err := os.Stat(filepath.Join(f.data, "agents")); !os.IsNotExist(err) {
		t.Fatalf("preview wrote files: %v", err)
	}
	if len(f.terms.created) != 0 {
		t.Fatal("preview started a session")
	}
}

func TestProfileHandlers(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SaveAgentProfile{SaveAgentProfile: &avenv1.SaveAgentProfileRequest{
		Profile: &avenv1.AgentProfile{Name: "bot", Kind: KindClaudeCode, Model: "sonnet"}}}})
	if r.GetAgentProfile().GetPath() == "" {
		t.Fatalf("save: %v", r)
	}
	// create refuses an existing name and leaves its file as it was.
	path := r.GetAgentProfile().GetPath()
	before, _ := os.ReadFile(path)
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SaveAgentProfile{SaveAgentProfile: &avenv1.SaveAgentProfileRequest{
		Profile: &avenv1.AgentProfile{Name: "bot", Kind: KindCodex}, Create: true}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS || r.GetError().GetMessage() != "a profile named bot already exists" {
		t.Fatalf("create existing: %v", r)
	}
	if after, _ := os.ReadFile(path); string(after) != string(before) {
		t.Fatalf("create existing rewrote the file:\n%s", after)
	}
	if left, _ := filepath.Glob(filepath.Join(filepath.Dir(path), ".*")); len(left) != 0 {
		t.Fatalf("temp files left: %v", left)
	}
	// create with a free name writes it; without create, save replaces.
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SaveAgentProfile{SaveAgentProfile: &avenv1.SaveAgentProfileRequest{
		Profile: &avenv1.AgentProfile{Name: "bot2", Kind: KindShell}, Create: true}}})
	if r.GetAgentProfile().GetName() != "bot2" {
		t.Fatalf("create new: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SaveAgentProfile{SaveAgentProfile: &avenv1.SaveAgentProfileRequest{
		Profile: &avenv1.AgentProfile{Name: "bot2", Kind: KindCodex}}}})
	if r.GetAgentProfile().GetKind() != KindCodex {
		t.Fatalf("replace: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_DeleteAgentProfile{DeleteAgentProfile: &avenv1.DeleteAgentProfileRequest{Name: "bot2"}}})
	if r.GetOk() == nil {
		t.Fatalf("delete bot2: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SaveAgentProfile{SaveAgentProfile: &avenv1.SaveAgentProfileRequest{
		Profile: &avenv1.AgentProfile{Name: "Bad", Kind: KindClaudeCode}}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("save invalid: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgentProfiles{ListAgentProfiles: &avenv1.ListAgentProfilesRequest{}}})
	if n := len(r.GetAgentProfileList().GetProfiles()); n != 1 {
		t.Fatalf("list: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProfileTemplates{ListProfileTemplates: &avenv1.ListProfileTemplatesRequest{}}})
	tl := r.GetAgentProfileList()
	if len(tl.GetProfiles()) != 2 || tl.GetProfiles()[0].GetName() != "reviewer" || tl.GetProfiles()[1].GetName() != "ci-fixer" ||
		tl.GetProfiles()[0].GetSystemPrompt() == "" || len(tl.GetErrors()) != 0 {
		t.Fatalf("templates: %v", r)
	}
	// Listing templates writes nothing.
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgentProfiles{ListAgentProfiles: &avenv1.ListAgentProfilesRequest{}}})
	if n := len(r.GetAgentProfileList().GetProfiles()); n != 1 {
		t.Fatalf("list after templates: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_PreviewAgentProfile{PreviewAgentProfile: &avenv1.PreviewAgentProfileRequest{Name: "bot", Prompt: "hi"}}})
	if argv := r.GetAgentProfilePreview().GetArgv(); len(argv) < 3 || argv[1] != "--model" || argv[len(argv)-1] != "hi" {
		t.Fatalf("preview: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{WorktreeId: "wt", Profile: "bot"}}})
	if r.GetAgent().GetProfile() != "bot" {
		t.Fatalf("start: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{WorktreeId: "wt", Profile: "nope"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("start missing profile: %v", r)
	}

	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_DeleteAgentProfile{DeleteAgentProfile: &avenv1.DeleteAgentProfileRequest{Name: "bot"}}})
	if r.GetOk() == nil {
		t.Fatalf("delete: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_DeleteAgentProfile{DeleteAgentProfile: &avenv1.DeleteAgentProfileRequest{Name: "bot"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("delete again: %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_PreviewAgentProfile{PreviewAgentProfile: &avenv1.PreviewAgentProfileRequest{Name: "bot"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("preview deleted: %v", r)
	}
}

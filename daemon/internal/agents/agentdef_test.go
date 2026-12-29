package agents

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// The Agents page's fields: soul, permission, skills, memory and
// disabled MCP servers.

func TestAgentFieldsRoundTrip(t *testing.T) {
	f := newFixture(t)
	p := &avenv1.AgentProfile{
		Name: "scout", Kind: KindClaudeCode, Soul: "You are calm.\n\nYou value small diffs.",
		Permission: avenv1.AgentPermission_AGENT_PERMISSION_ACCEPT_EDITS,
		Skills:     []string{"aven", "pdf-tools"}, Memory: true,
		McpServers: map[string]*avenv1.McpServer{"docs": {Url: "https://x/mcp", Disabled: true}},
	}
	saved, err := f.svc.SaveProfile(p, true)
	if err != nil {
		t.Fatal(err)
	}
	want := proto.Clone(p).(*avenv1.AgentProfile)
	want.Path = filepath.Join(f.data, "profiles", "scout.yaml")
	want.MemoryPath = filepath.Join(f.data, "profiles", "memory", "scout", "MEMORY.md")
	if !proto.Equal(saved, want) {
		t.Fatalf("saved = %v\nwant  %v", saved, want)
	}
	text, _ := os.ReadFile(want.Path)
	for _, line := range []string{"permission: accept-edits", "memory: true", "- pdf-tools", "disabled: true", "soul: |-"} {
		if !strings.Contains(string(text), line) {
			t.Fatalf("file lacks %q:\n%s", line, text)
		}
	}

	// A file written before these fields loads unchanged, permission unset.
	old := "name: legacy\nkind: claude-code\npermission_mode: plan\n"
	if err := os.WriteFile(filepath.Join(f.data, "profiles", "legacy.yaml"), []byte(old), 0o600); err != nil {
		t.Fatal(err)
	}
	got, err := f.svc.Profile("legacy")
	if err != nil || got.Permission != avenv1.AgentPermission_AGENT_PERMISSION_UNSPECIFIED || got.PermissionMode != "plan" || got.Memory || len(got.Skills) != 0 {
		t.Fatalf("legacy = %v, %v", got, err)
	}

	// Bad values are refused when saved and reported when listed.
	if _, err := f.svc.SaveProfile(&avenv1.AgentProfile{Name: "x", Kind: KindClaudeCode, Skills: []string{"../etc"}}, false); err == nil {
		t.Fatal("skill with a separator: want error")
	}
	if err := os.WriteFile(filepath.Join(f.data, "profiles", "bad.yaml"), []byte("name: bad\nkind: codex\npermission: sometimes\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	list, _ := f.svc.ListProfiles()
	if len(list.Errors) != 1 || !strings.Contains(list.Errors[0], `permission "sometimes"`) {
		t.Fatalf("errors = %q", list.Errors)
	}
}

func TestCompilePermissions(t *testing.T) {
	f := newFixture(t)
	P := func(v avenv1.AgentPermission) *avenv1.AgentProfile {
		// permission_mode is ignored once permission is set.
		return &avenv1.AgentProfile{Name: "p", Permission: v, PermissionMode: "plan"}
	}
	type want struct {
		has  []string
		not  []string
		skip bool
	}
	cases := []struct {
		kind string
		perm avenv1.AgentPermission
		want want
	}{
		{KindClaudeCode, avenv1.AgentPermission_AGENT_PERMISSION_ASK, want{not: []string{"--permission-mode", ClaudeSkipPermissionsFlag}}},
		{KindClaudeCode, avenv1.AgentPermission_AGENT_PERMISSION_ACCEPT_EDITS, want{has: []string{"--permission-mode", "acceptEdits"}, not: []string{ClaudeSkipPermissionsFlag, "plan"}}},
		{KindClaudeCode, avenv1.AgentPermission_AGENT_PERMISSION_AUTO, want{has: []string{"--permission-mode", "auto"}, not: []string{"plan"}}},
		{KindClaudeCode, avenv1.AgentPermission_AGENT_PERMISSION_FULL, want{has: []string{ClaudeSkipPermissionsFlag}, not: []string{"--permission-mode"}, skip: true}},
		{KindCodex, avenv1.AgentPermission_AGENT_PERMISSION_ACCEPT_EDITS, want{has: []string{codexFullAutoFlag}, not: []string{CodexSkipPermissionsFlag}}},
		{KindCodex, avenv1.AgentPermission_AGENT_PERMISSION_FULL, want{has: []string{CodexSkipPermissionsFlag}, not: []string{codexFullAutoFlag}, skip: true}},
		{KindGemini, avenv1.AgentPermission_AGENT_PERMISSION_ACCEPT_EDITS, want{has: []string{"--approval-mode", "auto_edit"}}},
		{KindGemini, avenv1.AgentPermission_AGENT_PERMISSION_FULL, want{has: []string{"--approval-mode", "yolo"}, skip: true}},
	}
	for _, c := range cases {
		t.Run(c.kind+"/"+c.perm.String(), func(t *testing.T) {
			k, _ := findKind(c.kind)
			p := P(c.perm)
			skip, _ := DecideSkip(k.skipFlag, p, nil, func() (bool, error) { return true, nil })
			l, err := f.svc.compile(k, p, "agt_1", &avenv1.StartAgentRequest{}, skip)
			if err != nil {
				t.Fatal(err)
			}
			for _, a := range c.want.has {
				if !slices.Contains(l.argv, a) {
					t.Fatalf("argv lacks %q: %q", a, l.argv)
				}
			}
			for _, a := range c.want.not {
				if slices.Contains(l.argv, a) {
					t.Fatalf("argv has %q: %q", a, l.argv)
				}
			}
			if l.skip != c.want.skip {
				t.Fatalf("skip = %v", l.skip)
			}
		})
	}
	// Unset keeps the machine setting; ask turns it off; full turns it on.
	if skip, _ := DecideSkip(ClaudeSkipPermissionsFlag, &avenv1.AgentProfile{}, nil, func() (bool, error) { return true, nil }); !skip {
		t.Fatal("unset should follow the machine")
	}
	if skip, _ := DecideSkip(ClaudeSkipPermissionsFlag, P(avenv1.AgentPermission_AGENT_PERMISSION_ASK), nil, func() (bool, error) { return true, nil }); skip {
		t.Fatal("ask should not skip")
	}
	if skip, _ := DecideSkip(ClaudeSkipPermissionsFlag, P(avenv1.AgentPermission_AGENT_PERMISSION_FULL), nil, func() (bool, error) { return false, nil }); !skip {
		t.Fatal("full should skip")
	}
	// Codex has no auto: a warning, and it asks.
	k, _ := findKind(KindCodex)
	l, _ := f.svc.compile(k, &avenv1.AgentProfile{Permission: avenv1.AgentPermission_AGENT_PERMISSION_AUTO}, "agt_1", &avenv1.StartAgentRequest{}, false)
	if !slices.ContainsFunc(l.warnings, func(w string) bool { return strings.Contains(w, "auto is not supported") }) {
		t.Fatalf("warnings = %q", l.warnings)
	}
}

func TestKindPermissionsAndAutoDetection(t *testing.T) {
	help := "  --permission-mode <mode>   Permission mode\n" +
		"                             (choices: \"acceptEdits\", \"auto\",\n" +
		"                             \"bypassPermissions\", \"manual\")\n" +
		"  --plugin-dir <path>        auto loads\n"
	if !helpHasAuto(help) {
		t.Fatal("auto not found")
	}
	if helpHasAuto(strings.Replace(help, `"auto",`, "", 1)) {
		t.Fatal("auto found in another flag's text")
	}
	if got := kindPermissions(KindClaudeCode, true); len(got) != 4 || got[2] != avenv1.AgentPermission_AGENT_PERMISSION_AUTO {
		t.Fatalf("claude = %v", got)
	}
	if got := kindPermissions(KindCodex, false); slices.Contains(got, avenv1.AgentPermission_AGENT_PERMISSION_AUTO) || len(got) != 3 {
		t.Fatalf("codex = %v", got)
	}
	if got := kindPermissions(KindShell, false); got != nil {
		t.Fatalf("shell = %v", got)
	}
}

func TestCompileSoulMemoryAndMCP(t *testing.T) {
	f := newFixture(t)
	if _, err := f.svc.SetMemory("scout", "- The user prefers pnpm."); err != nil {
		t.Fatal(err)
	}
	p := &avenv1.AgentProfile{
		Name: "scout", Soul: "You are calm.", SystemPrompt: "Review PRs.", Memory: true,
		McpServers: map[string]*avenv1.McpServer{"on": {Command: "a"}, "off": {Command: "b", Disabled: true}},
	}
	k, _ := findKind(KindClaudeCode)
	l, err := f.svc.compile(k, p, "agt_1", &avenv1.StartAgentRequest{}, false)
	if err != nil {
		t.Fatal(err)
	}
	i := slices.Index(l.argv, "--append-system-prompt")
	sp := l.argv[i+1]
	memPath := f.svc.memoryPath("scout")
	if !strings.HasPrefix(sp, "You are calm.\n\nReview PRs.\n\n# Memory") || !strings.Contains(sp, memPath) || !strings.Contains(sp, "- The user prefers pnpm.") {
		t.Fatalf("system prompt = %q", sp)
	}
	// The memory folder is added (before --settings) and created at start.
	j := slices.Index(l.argv, "--add-dir")
	if j < 0 || l.argv[j+1] != filepath.Dir(memPath) || l.argv[j+2] != "--settings" || !slices.Contains(l.dirs, filepath.Dir(memPath)) {
		t.Fatalf("argv = %q dirs = %q", l.argv, l.dirs)
	}
	mcp := l.files[filepath.Join(f.data, "agents", "agt_1", "mcp.json")]
	if !strings.Contains(mcp, `"on"`) || strings.Contains(mcp, `"off"`) {
		t.Fatalf("mcp.json = %s", mcp)
	}
	// Every server disabled: no --mcp-config at all.
	p.McpServers["on"].Disabled = true
	if l, _ := f.svc.compile(k, p, "agt_1", &avenv1.StartAgentRequest{}, false); slices.Contains(l.argv, "--mcp-config") {
		t.Fatalf("argv = %q", l.argv)
	}

	// Codex gets the same text at the start of its prompt.
	kc, _ := findKind(KindCodex)
	lc, _ := f.svc.compile(kc, p, "agt_1", &avenv1.StartAgentRequest{Prompt: "Go."}, false)
	if last := lc.argv[len(lc.argv)-1]; !strings.HasPrefix(last, "You are calm.") || !strings.HasSuffix(last, "Go.") {
		t.Fatalf("codex prompt = %q", last)
	}

	// Over the limit (written by hand): cut, with a warning.
	if err := os.WriteFile(memPath, []byte(strings.Repeat("é", MemoryLimit)), 0o600); err != nil {
		t.Fatal(err)
	}
	l, _ = f.svc.compile(k, p, "agt_1", &avenv1.StartAgentRequest{}, false)
	if len(l.warnings) != 1 || !strings.Contains(l.warnings[0], "only the first 16 KB") {
		t.Fatalf("warnings = %q", l.warnings)
	}
	if got := cutUTF8(strings.Repeat("é", 3), 5); got != "éé" {
		t.Fatalf("cutUTF8 = %q", got)
	}
}

func TestSkillsPlugin(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	lib := filepath.Join(f.data, "skills", "pdf-tools")
	if err := os.MkdirAll(lib, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(lib, "SKILL.md"), []byte("---\nname: pdf-tools\ndescription: Reads PDFs.\n---\nUse pdftotext.\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	p := &avenv1.AgentProfile{Name: "scout", Kind: KindClaudeCode, Skills: []string{"aven-cli", "orchestration", "pdf-tools", "missing"}}
	if _, err := f.svc.SaveProfile(p, true); err != nil {
		t.Fatal(err)
	}
	// The two skills "aven" replaced read as "aven".
	if got, err := f.svc.Profile("scout"); err != nil || !slices.Equal(got.Skills, []string{"aven", "pdf-tools", "missing"}) {
		t.Fatalf("skills = %v, %v", got, err)
	}
	a, err := f.svc.Start(context.Background(), &avenv1.StartAgentRequest{WorktreeId: "wt_1", Profile: "scout"})
	if err != nil {
		t.Fatal(err)
	}
	root := filepath.Join(f.data, "agents", a.Id, "skills-plugin")
	o := f.terms.last()
	if i := slices.Index(o.Argv, "--plugin-dir"); i < 0 || o.Argv[i+1] != root {
		t.Fatalf("argv = %q", o.Argv)
	}
	stub, err := os.ReadFile(filepath.Join(root, "skills", "aven", "SKILL.md"))
	if err != nil || !strings.Contains(string(stub), "aven skills get aven") {
		t.Fatalf("stub = %s, %v", stub, err)
	}
	if b, err := os.ReadFile(filepath.Join(root, "skills", "pdf-tools", "SKILL.md")); err != nil || !strings.Contains(string(b), "pdftotext") {
		t.Fatalf("library skill = %s, %v", b, err)
	}
	if b, err := os.ReadFile(filepath.Join(root, ".claude-plugin", "plugin.json")); err != nil || !strings.Contains(string(b), `"aven-agent"`) {
		t.Fatalf("manifest = %s, %v", b, err)
	}
	pv, err := f.svc.PreviewProfile(context.Background(), "scout", "")
	if err != nil {
		t.Fatal(err)
	}
	if len(pv.Warnings) != 1 || !strings.Contains(pv.Warnings[0], "skill missing") || !strings.HasPrefix(pv.Files[filepath.Join(f.data, "agents", "agt_preview", "skills-plugin", "skills", "pdf-tools")], "(link to ") {
		t.Fatalf("preview = %v", pv)
	}
	// Codex: skills are named as not supported.
	k, _ := findKind(KindCodex)
	l, _ := f.svc.compile(k, p, "agt_2", &avenv1.StartAgentRequest{}, false)
	if slices.Contains(l.argv, "--plugin-dir") || !slices.ContainsFunc(l.warnings, func(w string) bool { return strings.Contains(w, "skills are not supported") }) {
		t.Fatalf("codex: %q %q", l.argv, l.warnings)
	}
}

func TestSkillAndMemoryHandlers(t *testing.T) {
	f := newFixture(t)
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("USERPROFILE", home)
	t.Setenv("CLAUDE_CONFIG_DIR", "")
	for dir, name := range map[string]string{
		filepath.Join(f.data, "skills"):                  "pdf-tools",
		filepath.Join(home, ".claude", "skills"):         "user-skill",
		filepath.Join(home, "proj", ".claude", "skills"): "proj-skill",
	} {
		if err := os.MkdirAll(filepath.Join(dir, name), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(dir, name, "SKILL.md"), []byte("---\ndescription: "+name+" does it.\n---\n"), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSkillChoices{ListSkillChoices: &avenv1.ListSkillChoicesRequest{ProjectPaths: []string{filepath.Join(home, "proj"), "relative"}}}})
	list := r.GetSkillChoiceList()
	var got []string
	for _, s := range list.GetSkills() {
		got = append(got, s.GetSource().String()+":"+s.GetName())
	}
	want := []string{"SKILL_SOURCE_AVEN:aven", "SKILL_SOURCE_LIBRARY:pdf-tools", "SKILL_SOURCE_CLAUDE_USER:user-skill", "SKILL_SOURCE_PROJECT:proj-skill"}
	if !slices.Equal(got, want) || list.GetLibraryDir() != filepath.Join(f.data, "skills") || list.GetSkills()[1].GetDescription() != "pdf-tools does it." ||
		list.GetSkills()[3].GetProjectPath() != filepath.Join(home, "proj") {
		t.Fatalf("choices = %q\n%v", got, list)
	}

	mem := func(call *avenv1.ClientFrame) *avenv1.ServerFrame { return c.Call(call) }
	r = mem(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetAgentMemory{GetAgentMemory: &avenv1.GetAgentMemoryRequest{Name: "scout"}}})
	if m := r.GetAgentMemory(); m.GetContent() != "" || m.GetLimitBytes() != MemoryLimit || m.GetPath() != f.svc.memoryPath("scout") {
		t.Fatalf("empty memory: %v", r)
	}
	r = mem(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentMemory{SetAgentMemory: &avenv1.SetAgentMemoryRequest{Name: "scout", Content: "- fact"}}})
	if r.GetAgentMemory().GetContent() != "- fact" {
		t.Fatalf("set: %v", r)
	}
	r = mem(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentMemory{SetAgentMemory: &avenv1.SetAgentMemoryRequest{Name: "scout", Content: strings.Repeat("x", MemoryLimit+1)}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("over limit: %v", r)
	}
	r = mem(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetAgentMemory{GetAgentMemory: &avenv1.GetAgentMemoryRequest{Name: "../x"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("bad name: %v", r)
	}
	// Clear: empty content removes the file.
	r = mem(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentMemory{SetAgentMemory: &avenv1.SetAgentMemoryRequest{Name: "scout"}}})
	if _, err := os.Stat(f.svc.memoryPath("scout")); r.GetAgentMemory() == nil || !os.IsNotExist(err) {
		t.Fatalf("clear: %v, %v", r, err)
	}

	// Deleting the agent deletes its memory.
	if _, err := f.svc.SaveProfile(&avenv1.AgentProfile{Name: "scout", Kind: KindClaudeCode, Memory: true}, true); err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.SetMemory("scout", "keep?"); err != nil {
		t.Fatal(err)
	}
	if err := f.svc.DeleteProfile("scout"); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Dir(f.svc.memoryPath("scout"))); !os.IsNotExist(err) {
		t.Fatalf("memory dir left: %v", err)
	}
}

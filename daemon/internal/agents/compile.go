package agents

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"path/filepath"
	"slices"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// launch is what starting an agent runs: computed without side effects so
// preview_agent_profile can show it, then written and run by Start.
type launch struct {
	argv []string
	// env entries (KEY=VALUE) added to the session environment.
	env []string
	// files to write before starting, by absolute path.
	files map[string]string
	// warnings name profile settings this kind cannot apply.
	warnings []string
	// skip: argv holds the kind's skip-permissions flag.
	skip bool
	// parentSession: the session that asked for this start
	// (StartAgentRequest.parent_session_id); sessions keeps it only when
	// it is live in the same worktree.
	parentSession string
	// autoClose: the session closes by itself after a clean exit
	// (Session.auto_close); first start only, like parentSession.
	autoClose bool
}

// compile turns a kind, an optional profile and the request into a launch.
// With skip, the kind's skip-permissions flag is added unless argv has it.
//
// Argv order: command, profile flags, profile extra_args, request argv,
// skip-permissions flag, hook flags, prompt. Claude's list flags (--allowedTools, --mcp-config)
// take every following argument up to the next flag, so its single-valued
// --settings goes last: the prompt after it stays positional.
func (s *Service) compile(k kindDef, p *avenv1.AgentProfile, agentID string, req *avenv1.StartAgentRequest, skip bool) (*launch, error) {
	if p == nil {
		p = &avenv1.AgentProfile{}
	}
	l := &launch{files: map[string]string{}}
	warn := func(format string, args ...any) { l.warnings = append(l.warnings, fmt.Sprintf(format, args...)) }
	addSkip := func() {
		if skip && !SkipsPermissions(k.skipFlag, l.argv) {
			l.argv = append(l.argv, k.skipFlag)
		}
		l.skip = SkipsPermissions(k.skipFlag, l.argv)
	}
	dir := s.agentDir(agentID)
	// Prompt parts; kinds without a system prompt flag put it first.
	var promptParts []string
	userParts := []string{p.GetInitialPrompt(), req.GetPrompt()}

	switch k.id {
	case KindShell:
		l.argv = append(append([]string(nil), p.GetExtraArgs()...), req.GetArgv()...)
		if len(l.argv) == 0 {
			return nil, fmt.Errorf("kind shell needs argv (or profile extra_args)")
		}
		for name, set := range map[string]bool{
			"model": p.GetModel() != "", "system_prompt": p.GetSystemPrompt() != "",
			"mcp_servers": len(p.GetMcpServers()) > 0, "allowed_tools": len(p.GetAllowedTools()) > 0,
			"disallowed_tools": len(p.GetDisallowedTools()) > 0, "permission_mode": p.GetPermissionMode() != "",
		} {
			if set {
				warn("shell: %s is ignored", name)
			}
		}
		slices.Sort(l.warnings)

	case KindClaudeCode:
		l.argv = []string{k.command}
		if m := p.GetModel(); m != "" {
			l.argv = append(l.argv, "--model", m)
		}
		if sp := p.GetSystemPrompt(); sp != "" {
			l.argv = append(l.argv, "--append-system-prompt", sp)
		}
		if len(p.GetMcpServers()) > 0 {
			// Added to the user's own MCP servers, which stay enabled.
			file := filepath.Join(dir, "mcp.json")
			l.files[file] = claudeMCPConfig(p.GetMcpServers())
			l.argv = append(l.argv, "--mcp-config", file)
		}
		if t := p.GetAllowedTools(); len(t) > 0 {
			l.argv = append(append(l.argv, "--allowedTools"), t...)
		}
		if t := p.GetDisallowedTools(); len(t) > 0 {
			l.argv = append(append(l.argv, "--disallowedTools"), t...)
		}
		if pm := p.GetPermissionMode(); pm != "" {
			l.argv = append(l.argv, "--permission-mode", pm)
		}
		l.argv = append(append(l.argv, p.GetExtraArgs()...), req.GetArgv()...)
		addSkip()
		settings := filepath.Join(dir, "claude-settings.json")
		l.files[settings] = s.claudeSettings(req.GetCwd())
		l.argv = append(l.argv, "--settings", settings)

	case KindCodex:
		l.argv = []string{k.command}
		// Codex runs `notify` with the event JSON as its last argument.
		l.argv = append(l.argv, "-c", "notify="+tomlValue([]string{s.opts.AvendPath, "hook", "codex-notify"}))
		if m := p.GetModel(); m != "" {
			l.argv = append(l.argv, "--model", m)
		}
		for _, name := range slices.Sorted(maps.Keys(p.GetMcpServers())) {
			l.argv = append(l.argv, codexMCPArgs(name, p.GetMcpServers()[name])...)
		}
		if sp := p.GetSystemPrompt(); sp != "" {
			// Codex's instructions config keys differ between versions; the
			// prompt works with all of them.
			promptParts = append(promptParts, sp)
			warn("codex: system_prompt is sent at the start of the prompt")
		}
		if len(p.GetAllowedTools()) > 0 || len(p.GetDisallowedTools()) > 0 {
			warn("codex: allowed_tools and disallowed_tools are ignored")
		}
		if p.GetPermissionMode() != "" {
			warn("codex: permission_mode is ignored; use extra_args (e.g. --sandbox, --ask-for-approval)")
		}
		l.argv = append(append(l.argv, p.GetExtraArgs()...), req.GetArgv()...)
		addSkip()

	case KindGemini:
		l.argv = []string{k.command}
		if m := p.GetModel(); m != "" {
			l.argv = append(l.argv, "--model", m)
		}
		if sp := p.GetSystemPrompt(); sp != "" {
			promptParts = append(promptParts, sp)
			warn("gemini: system_prompt is sent at the start of the prompt")
		}
		if len(p.GetMcpServers()) > 0 {
			// Gemini reads MCP servers only from its settings.json files.
			warn("gemini: mcp_servers are ignored; add them to Gemini's settings.json")
		}
		if len(p.GetAllowedTools()) > 0 || len(p.GetDisallowedTools()) > 0 {
			warn("gemini: allowed_tools and disallowed_tools are ignored")
		}
		if p.GetPermissionMode() != "" {
			warn("gemini: permission_mode is ignored; use extra_args (e.g. --approval-mode)")
		}
		l.argv = append(append(l.argv, p.GetExtraArgs()...), req.GetArgv()...)
	}

	if prompt := joinPrompt(append(promptParts, userParts...)...); prompt != "" {
		if k.id == KindGemini {
			// Gemini's positional prompt runs one-shot and exits;
			// -i runs it and stays interactive like the others.
			l.argv = append(l.argv, "-i")
		}
		l.argv = append(l.argv, prompt)
	}

	// Profile env first, then Aven's own, which must not be overridden.
	for _, key := range slices.Sorted(maps.Keys(p.GetEnv())) {
		l.env = append(l.env, key+"="+p.GetEnv()[key])
	}
	l.env = append(l.env, "AVEN_AGENT_ID="+agentID, "AVEN_SOCKET="+s.opts.SocketPath, spoolEnv+"="+s.spoolPath())
	return l, nil
}

// joinPrompt joins the non-empty parts with a blank line.
func joinPrompt(parts ...string) string {
	var out []string
	for _, p := range parts {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return strings.Join(out, "\n\n")
}

// claudeMCPConfig renders servers in Claude Code's --mcp-config format.
func claudeMCPConfig(servers map[string]*avenv1.McpServer) string {
	type server struct {
		Type    string            `json:"type,omitempty"`
		Command string            `json:"command,omitempty"`
		Args    []string          `json:"args,omitempty"`
		Env     map[string]string `json:"env,omitempty"`
		URL     string            `json:"url,omitempty"`
		Headers map[string]string `json:"headers,omitempty"`
	}
	out := map[string]server{}
	for name, m := range servers {
		if m.GetUrl() != "" {
			out[name] = server{Type: "http", URL: m.GetUrl(), Headers: m.GetHeaders()}
		} else {
			out[name] = server{Command: m.GetCommand(), Args: m.GetArgs(), Env: m.GetEnv()}
		}
	}
	b, _ := json.MarshalIndent(map[string]any{"mcpServers": out}, "", "  ")
	return string(b) + "\n"
}

// codexMCPArgs renders one server as Codex `-c mcp_servers.<name>.*`
// overrides. Names and env keys are validated as TOML bare keys.
func codexMCPArgs(name string, m *avenv1.McpServer) []string {
	key := "mcp_servers." + name
	var args []string
	set := func(k string, v any) { args = append(args, "-c", key+"."+k+"="+tomlValue(v)) }
	if m.GetUrl() != "" {
		set("url", m.GetUrl())
		for _, h := range slices.Sorted(maps.Keys(m.GetHeaders())) {
			set("http_headers."+h, m.GetHeaders()[h])
		}
		return args
	}
	set("command", m.GetCommand())
	if len(m.GetArgs()) > 0 {
		set("args", m.GetArgs())
	}
	for _, e := range slices.Sorted(maps.Keys(m.GetEnv())) {
		set("env."+e, m.GetEnv()[e])
	}
	return args
}

// tomlValue renders a string or string list for a Codex -c override. JSON
// strings and string arrays are valid TOML.
func tomlValue(v any) string {
	var b bytes.Buffer
	enc := json.NewEncoder(&b)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(v)
	return strings.TrimSuffix(b.String(), "\n")
}

package agents

import (
	"context"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/usage"
)

// Kind ids.
const (
	KindClaudeCode = "claude-code"
	KindCodex      = "codex"
	KindGemini     = "gemini"
	KindShell      = "shell"
)

// Flags that skip a CLI's permission prompts.
const (
	ClaudeSkipPermissionsFlag = "--dangerously-skip-permissions"
	// UNVERIFIED: taken from Codex's documentation, not checked against an
	// installed codex binary.
	CodexSkipPermissionsFlag = "--dangerously-bypass-approvals-and-sandbox"
	// UNVERIFIED, as above: Codex's short alias for the same flag.
	codexYoloFlag = "--yolo"
	// UNVERIFIED, as above: sandboxed edits in the workspace without
	// asking (AGENT_PERMISSION_ACCEPT_EDITS).
	codexFullAutoFlag = "--full-auto"
	// The Claude Code --permission-mode that skips every prompt (checked
	// against `claude --help`).
	ClaudeBypassPermissionMode = "bypassPermissions"
)

// kindDef describes how to run one agent CLI.
type kindDef struct {
	id, name, command string
	// hooks: status comes from CLI hooks instead of output activity.
	hooks bool
	// skipFlag skips the CLI's permission prompts; empty: the kind has none.
	skipFlag string
}

var kindDefs = []kindDef{
	{id: KindClaudeCode, name: "Claude Code", command: "claude", hooks: true, skipFlag: ClaudeSkipPermissionsFlag},
	{id: KindCodex, name: "Codex", command: "codex", skipFlag: CodexSkipPermissionsFlag},
	{id: KindGemini, name: "Gemini CLI", command: "gemini"},
	{id: KindShell, name: "Shell command"},
}

func findKind(id string) (kindDef, bool) {
	for _, k := range kindDefs {
		if k.id == id {
			return k, true
		}
	}
	return kindDef{}, false
}

const (
	kindsCacheTTL  = 60 * time.Second
	versionTimeout = 3 * time.Second
)

// kindCache detects installed CLIs, at most once per kindsCacheTTL.
type kindCache struct {
	mu    sync.Mutex
	at    time.Time
	kinds []*avenv1.AgentKind
}

func (c *kindCache) list(ctx context.Context) []*avenv1.AgentKind {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.kinds != nil && time.Since(c.at) < kindsCacheTTL {
		return c.kinds
	}
	kinds := make([]*avenv1.AgentKind, len(kindDefs))
	var wg sync.WaitGroup
	for i, k := range kindDefs {
		kinds[i] = &avenv1.AgentKind{Id: k.id, DisplayName: k.name, Command: k.command, SkipPermissionsFlag: k.skipFlag}
		if k.command == "" {
			kinds[i].Installed = true // shell runs whatever argv says
			continue
		}
		wg.Add(1)
		go func(ak *avenv1.AgentKind) {
			defer wg.Done()
			ak.Installed, ak.Version = detect(ctx, ak.Command)
			auto := ak.Id == KindClaudeCode && ak.Installed && claudeHasAuto(ctx, ak.Command)
			ak.Permissions = kindPermissions(ak.Id, auto)
		}(kinds[i])
	}
	wg.Wait()
	c.kinds, c.at = kinds, time.Now()
	return kinds
}

// KindInstalled reports whether kind id's CLI is installed on this
// machine (the Agent CLIs check, cached for a minute).
func (s *Service) KindInstalled(ctx context.Context, id string) bool {
	return s.kinds.installed(ctx, id)
}

func (c *kindCache) installed(ctx context.Context, id string) bool {
	for _, k := range c.list(ctx) {
		if k.Id == id {
			return k.Installed
		}
	}
	return false
}

// kindPermissions lists the AgentProfile.permission values kind id can
// apply (compile.go), in picker order; auto only where the CLI has it.
func kindPermissions(id string, auto bool) []avenv1.AgentPermission {
	switch id {
	case KindClaudeCode, KindCodex, KindGemini:
		out := []avenv1.AgentPermission{avenv1.AgentPermission_AGENT_PERMISSION_ASK, avenv1.AgentPermission_AGENT_PERMISSION_ACCEPT_EDITS}
		if auto {
			out = append(out, avenv1.AgentPermission_AGENT_PERMISSION_AUTO)
		}
		return append(out, avenv1.AgentPermission_AGENT_PERMISSION_FULL)
	}
	return nil
}

// claudeHasAuto reports whether `claude --help` lists "auto" among its
// --permission-mode choices (Claude Code 2.1.345 does; older ones do not).
func claudeHasAuto(ctx context.Context, command string) bool {
	path, err := exec.LookPath(command)
	if err != nil {
		return false
	}
	ctx, cancel := context.WithTimeout(ctx, versionTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, path, "--help").Output()
	if err != nil {
		return false
	}
	return helpHasAuto(string(out))
}

// helpHasAuto finds "auto" in the --permission-mode entry of Claude
// Code's help: from the flag to the next option line.
func helpHasAuto(help string) bool {
	_, rest, ok := strings.Cut(help, "--permission-mode")
	if !ok {
		return false
	}
	if i := strings.Index(rest, "\n  -"); i >= 0 {
		rest = rest[:i]
	}
	return strings.Contains(rest, `"auto"`)
}

// detect looks command up on PATH and asks it for its version.
func detect(ctx context.Context, command string) (installed bool, version string) {
	path, err := exec.LookPath(command)
	if err != nil {
		return false, ""
	}
	ctx, cancel := context.WithTimeout(ctx, versionTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, path, "--version").Output()
	if err != nil {
		return true, ""
	}
	line, _, _ := strings.Cut(strings.TrimSpace(string(out)), "\n")
	return true, strings.TrimSpace(line)
}

// claudeHookEvents are the Claude Code hooks Aven installs per agent;
// ReportHook says what each one does. Names checked against Claude Code
// 2.1.335. `avend hook` exits 0 and prints only for UserPromptSubmit
// (boardhooks.go), so no other changes what the CLI does
// (no decision for PermissionRequest or Elicitation).
var claudeHookEvents = []string{
	"SessionStart", "SessionEnd", "UserPromptSubmit",
	"PreToolUse", "PostToolUseFailure", "PermissionRequest",
	"Notification", "Elicitation", "ElicitationResult",
	"SubagentStart", "SubagentStop", "Stop", "StopFailure",
}

// claudeToolEvents match on the tool name; Aven's hooks match every tool.
var claudeToolEvents = map[string]bool{"PreToolUse": true, "PostToolUseFailure": true, "PermissionRequest": true}

// claudeSettings is the per-agent settings file passed with --settings. It
// adds hooks and a statusLine (`avend statusline`, which reports the
// session's rate limits and then runs the user's own statusLine command);
// the user's own settings still apply and are never edited.
func (s *Service) claudeSettings(cwd string) string {
	type hookCmd struct {
		Type    string `json:"type"`
		Command string `json:"command"`
		Timeout int    `json:"timeout"`
	}
	type matcher struct {
		Matcher string    `json:"matcher,omitempty"`
		Hooks   []hookCmd `json:"hooks"`
	}
	hooks := map[string][]matcher{}
	for _, ev := range claudeHookEvents {
		m := matcher{Hooks: []hookCmd{{Type: "command", Command: shellQuote(hookExe(s.opts.AvendPath)) + " hook " + ev, Timeout: 5}}}
		if claudeToolEvents[ev] {
			m.Matcher = "*"
		}
		hooks[ev] = []matcher{m}
	}
	statusLine := usage.StatusLine{Type: "command", Command: shellQuote(hookExe(s.opts.AvendPath)) + " statusline"}
	if s.opts.SocketPath != "" {
		statusLine.Command += " --socket " + shellQuote(hookExe(s.opts.SocketPath))
	}
	// --settings outranks the user's statusLine, so keep its padding.
	if own := usage.UserStatusLine(cwd); own != nil {
		statusLine.Padding = own.Padding
	}
	b, _ := json.MarshalIndent(map[string]any{"hooks": hooks, "statusLine": statusLine}, "", "  ")
	return string(b) + "\n"
}

func (s *Service) agentDir(agentID string) string {
	return filepath.Join(s.opts.DataDir, "agents", agentID)
}

// hookExe is the avend path as hook commands spell it. Claude Code runs
// hooks through a POSIX shell (Git Bash on Windows), where forward slashes
// work for C:\... paths and need no escaping.
func hookExe(p string) string {
	if runtime.GOOS == "windows" {
		return filepath.ToSlash(p)
	}
	return p
}

// shellQuote quotes s for a POSIX shell (Claude Code runs hook commands
// through one).
func shellQuote(s string) string {
	if s != "" && strings.IndexFunc(s, func(r rune) bool {
		return !(r == '/' || r == '.' || r == '-' || r == '_' || r >= '0' && r <= '9' || r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z')
	}) < 0 {
		return s
	}
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// IsKind reports whether id is an agent kind id (claude-code, codex, ...).
func IsKind(id string) bool {
	_, ok := findKind(id)
	return ok
}

package agents

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Kind ids.
const (
	KindClaudeCode = "claude-code"
	KindCodex      = "codex"
	KindGemini     = "gemini"
	KindShell      = "shell"
)

// kindDef describes how to run one agent CLI.
type kindDef struct {
	id, name, command string
	// hooks: status comes from CLI hooks instead of output activity.
	hooks bool
}

var kindDefs = []kindDef{
	{id: KindClaudeCode, name: "Claude Code", command: "claude", hooks: true},
	{id: KindCodex, name: "Codex", command: "codex"},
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
		kinds[i] = &avenv1.AgentKind{Id: k.id, DisplayName: k.name, Command: k.command}
		if k.command == "" {
			kinds[i].Installed = true // shell runs whatever argv says
			continue
		}
		wg.Add(1)
		go func(ak *avenv1.AgentKind) {
			defer wg.Done()
			ak.Installed, ak.Version = detect(ctx, ak.Command)
		}(kinds[i])
	}
	wg.Wait()
	c.kinds, c.at = kinds, time.Now()
	return kinds
}

func (c *kindCache) installed(ctx context.Context, id string) bool {
	for _, k := range c.list(ctx) {
		if k.Id == id {
			return k.Installed
		}
	}
	return false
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

// claudeHookEvents are the Claude Code hooks Aven installs per agent.
var claudeHookEvents = []string{"SessionStart", "UserPromptSubmit", "PreToolUse", "Notification", "Stop"}

// buildArgv returns the command line for an agent: command, hook flags,
// the request's extra argv, then the initial prompt.
func (s *Service) buildArgv(k kindDef, agentID string, req *avenv1.StartAgentRequest) ([]string, error) {
	if k.id == KindShell {
		if len(req.GetArgv()) == 0 {
			return nil, fmt.Errorf("kind shell needs argv")
		}
		argv := append([]string(nil), req.GetArgv()...)
		if req.GetPrompt() != "" {
			argv = append(argv, req.GetPrompt())
		}
		return argv, nil
	}
	argv := []string{k.command}
	switch k.id {
	case KindClaudeCode:
		file, err := s.writeClaudeSettings(agentID)
		if err != nil {
			return nil, err
		}
		argv = append(argv, "--settings", file)
	case KindCodex:
		// Codex runs `notify` with the event JSON as its last argument.
		// The -c value is parsed as TOML; a JSON string array is valid TOML.
		notify, _ := json.Marshal([]string{s.opts.AvendPath, "hook", "codex-notify"})
		argv = append(argv, "-c", "notify="+string(notify))
	}
	argv = append(argv, req.GetArgv()...)
	if p := req.GetPrompt(); p != "" {
		if k.id == KindGemini {
			// Gemini's positional prompt runs one-shot and exits;
			// -i runs it and stays interactive like the others.
			argv = append(argv, "-i")
		}
		argv = append(argv, p)
	}
	return argv, nil
}

// writeClaudeSettings writes the per-agent settings file passed with
// --settings. It only adds hooks; the user's own settings still apply.
func (s *Service) writeClaudeSettings(agentID string) (string, error) {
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
		if ev == "PreToolUse" {
			m.Matcher = "*"
		}
		hooks[ev] = []matcher{m}
	}
	b, err := json.MarshalIndent(map[string]any{"hooks": hooks}, "", "  ")
	if err != nil {
		return "", err
	}
	dir := s.agentDir(agentID)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	file := filepath.Join(dir, "claude-settings.json")
	return file, os.WriteFile(file, b, 0o600)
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

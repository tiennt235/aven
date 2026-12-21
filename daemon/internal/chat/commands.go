package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"

	"gopkg.in/yaml.v3"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// builtin is one command of a CLI's own list.
type builtin struct {
	name, desc string
	kind       avenv1.ChatCommandKind
	args       string
}

const (
	kPrompt  = avenv1.ChatCommandKind_CHAT_COMMAND_KIND_PROMPT
	kOutput  = avenv1.ChatCommandKind_CHAT_COMMAND_KIND_OUTPUT
	kPanel   = avenv1.ChatCommandKind_CHAT_COMMAND_KIND_PANEL
	kSession = avenv1.ChatCommandKind_CHAT_COMMAND_KIND_SESSION
)

// claudeBuiltins is Claude Code's own "/" list, names and descriptions as
// Claude Code 2.1.353 shows them (captured from its menu). kind is how the
// command behaved when run there: a panel waits for keys on the screen and
// records nothing; an output command records a local_command result.
// Commands this table misses can still be typed.
var claudeBuiltins = []builtin{
	{"access", "View the verification programs your account is in", kPanel, ""},
	{"add-dir", "Add a working directory", kOutput, "<path>"},
	{"advisor", "Let Claude consult a stronger model at key moments", kPanel, ""},
	{"artifacts", "Browse your published and shared artifacts", kPanel, ""},
	{"auto-mode-setup", "Teach auto mode about your environment", kPrompt, ""},
	{"autocompact", "Set how full the context gets before auto-summarizing", kPanel, "[window]"},
	{"autofix-pr", "Monitor and autofix any issues with the current PR", kPrompt, ""},
	{"background", "Send this session to the background and free the terminal", kSession, ""},
	{"batch", "Plan a large change; background agents each open a PR", kPrompt, "<change>"},
	{"branch", "Create a branch of the current conversation at this point", kSession, ""},
	{"btw", "Ask a side question without interrupting Claude", kPanel, "<question>"},
	{"bug", "Report a bug or share your session", kPanel, ""},
	{"cd", "Move this session to a new working directory", kOutput, "<path>"},
	{"changelog", "View release notes", kPanel, ""},
	{"chrome", "Open Claude in Chrome settings", kPanel, ""},
	{"clear", "Start a new session with empty context; loops carry over, and the old one stays in /resume", kSession, ""},
	{"code-review", "Review the current diff or a PR for bugs", kPrompt, "[target]"},
	{"color", "Set the prompt bar color for this session", kOutput, "[color]"},
	{"compact", "Free up context by summarizing the conversation so far", kSession, "[instructions]"},
	{"config", "Open settings", kPanel, ""},
	{"context", "Show what fills the context", kOutput, "[all]"},
	// Not in the menu, but run: /usage's tab with the session's cost first.
	{"cost", "Show the session's cost and plan usage", kPanel, ""},
	{"copy", "Copy the last response to clipboard (/copy 2 for the one before)", kOutput, "[n]"},
	{"debug", "Turn on debug logging and investigate problems", kPrompt, ""},
	{"diff", "Toggle the diff panel showing uncommitted changes", kOutput, ""},
	{"doctor", "Health-check your setup and fix issues: installation, unused extensions, duplicated or bloated memory files, slow hooks, updates, permissions", kPrompt, ""},
	{"effort", "Set the model's effort level", kPanel, "[level]"},
	{"exit", "Exit the CLI", kSession, ""},
	{"export", "Export this session to a file or clipboard", kPanel, "[file]"},
	{"fast", "Toggle fast mode", kPanel, ""},
	{"feedback", "Send feedback to Anthropic or report a bug", kPanel, ""},
	{"fewer-permission-prompts", "Pre-approve safe read-only commands based on your usage", kPrompt, ""},
	{"focus", "Toggle focus view: just your prompt, summary, and response", kOutput, ""},
	{"fork", "Copy this conversation into a new background session and keep working here", kSession, ""},
	{"goal", "Set a goal Claude checks before stopping", kPrompt, "<goal>"},
	{"help", "Show help and available commands", kPanel, ""},
	{"hooks", "View hook configurations for tool events", kPanel, ""},
	{"ide", "Manage IDE integrations and show status", kPanel, ""},
	{"import", "Import config from another AI coding agent", kPanel, ""},
	{"init", "Initialize a new CLAUDE.md file with codebase documentation", kPrompt, ""},
	{"insights", "Generate a report analyzing your Claude Code sessions", kPrompt, ""},
	{"install-github-app", "Set up Claude GitHub Actions for a repository", kPanel, ""},
	{"install-slack-app", "Install the Claude Slack app", kPanel, ""},
	{"keybindings", "Open your keyboard shortcuts file", kPanel, ""},
	{"list-agents", "List subagents, teammates, and other Claude sessions you can message", kPanel, ""},
	{"login", "Sign in with your Anthropic account", kPanel, ""},
	{"logout", "Sign out from your Anthropic account", kPanel, ""},
	{"loop", "Repeat a prompt or command on an interval (e.g. /loop 5m /foo)", kPrompt, "[interval] <prompt>"},
	{"mcp", "Manage MCP servers", kPanel, ""},
	{"memory", "Edit CLAUDE.md files and memory settings", kPanel, ""},
	{"mobile", "Show QR code to download the Claude mobile app", kPanel, ""},
	{"model", "Switch model", kPanel, "[model]"},
	{"notifications", "Show this session's notifications", kPanel, ""},
	{"output-style", "List output styles or switch to one", kPanel, "[style]"},
	{"permissions", "Manage allow and deny tool permission rules", kPanel, ""},
	{"plan", "Write a new plan, or open the last one", kPrompt, "[description]"},
	{"plugin", "Manage Claude Code plugins", kPanel, ""},
	{"powerup", "Learn Claude Code features in short lessons", kPanel, ""},
	{"radio", "Listen to Claude FM lo-fi radio", kPanel, ""},
	{"rate-limit-options", "Manage usage limits and upgrade options", kPanel, ""},
	{"recap", "Generate a one-line session recap now", kOutput, ""},
	{"reload-plugins", "Activate pending plugin changes in the current session", kOutput, ""},
	{"reload-skills", "Pick up skills added or changed on disk during this session", kOutput, ""},
	{"remote-control", "Control this session from your phone or claude.ai/code", kPanel, ""},
	{"remote-env", "Choose the default environment for cloud agents", kPanel, ""},
	{"rename", "Rename the current conversation", kOutput, "[name]"},
	{"resume", "Resume a previous session", kPanel, "[session]"}, // no argument: a session picker
	{"rewind", "Restore earlier code, conversation, or both", kPanel, ""},
	{"sandbox", "Configure the sandbox", kPanel, ""},
	{"schedule", "Create and manage scheduled tasks that run in the cloud", kPrompt, ""},
	{"scroll-speed", "Adjust mouse wheel scroll speed", kPanel, ""},
	{"security-review", "Complete a security review of the pending changes on the current branch", kPrompt, ""},
	{"simplify", "Clean up the changed code without changing behavior", kPrompt, ""},
	{"skill-doctor", "Show which loaded skills are unused and costing context", kPrompt, ""},
	{"skills", "List available skills", kPanel, ""},
	// Not in the menu, but run: the Stats tab of /usage's panel.
	{"stats", "Show your Claude Code activity stats", kPanel, ""},
	{"status", "Show version, account, model, MCP servers, and setup warnings", kPanel, ""},
	{"statusline", "Set up the status line", kPrompt, ""},
	{"stickers", "Check Claude Code sticker availability", kPanel, ""},
	{"subtask", "Send a subagent off with your full context; its result comes back here", kPrompt, "<task>"},
	{"tasks", "View and manage this session's background work", kPanel, ""},
	{"team-onboarding", "Help teammates ramp on Claude Code with a guide from your usage", kPrompt, ""},
	{"teleport", "Resume a cloud session here", kSession, ""},
	{"terminal-setup", "Set up Shift+Enter for newlines", kPanel, ""},
	{"theme", "Change the theme", kPanel, ""},
	{"tui", "Set the terminal UI renderer (classic | fullscreen)", kOutput, "[classic|fullscreen]"},
	{"ultrareview", "Start a cloud agent that finds and verifies bugs in your branch", kPrompt, ""},
	{"update-config", "Change settings: hooks, permissions, environment variables", kPrompt, ""},
	{"upgrade", "Upgrade your plan for higher rate limits and more Opus", kPanel, ""},
	{"usage", "Show session cost, plan usage, and activity stats", kPanel, ""},
	{"usage-credits", "Configure usage credits or request them from your admin when you hit a limit", kPanel, ""},
	{"verify", "Try your change and report if it works", kPrompt, ""},
	{"voice", "Toggle voice mode", kPanel, ""},
	{"workflows", "Browse running and completed workflows", kPanel, ""},
}

// codexBuiltins is Codex's own list (codex-rs tui slash_command.rs),
// the commands that apply in a terminal session.
var codexBuiltins = []builtin{
	{"model", "Choose what model and reasoning effort to use", kPanel, ""},
	{"permissions", "Choose what Codex is allowed to do", kPanel, ""},
	{"review", "Review my current changes and find issues", kPrompt, ""},
	{"new", "Start a new chat during a conversation", kSession, ""},
	{"resume", "Resume a saved chat", kPanel, ""},
	{"fork", "Fork the current chat", kSession, ""},
	{"init", "Create an AGENTS.md file with instructions for Codex", kPrompt, ""},
	{"compact", "Summarize conversation to prevent hitting the context limit", kSession, ""},
	{"plan", "Switch to Plan mode", kOutput, ""},
	{"goal", "Set or view the goal for a long-running task", kPrompt, "[goal]"},
	{"diff", "Show git diff (including untracked files)", kOutput, ""},
	{"mention", "Mention a file", kPanel, ""},
	{"status", "Show current session configuration and token usage", kOutput, ""},
	{"mcp", "List MCP tools", kOutput, "[verbose]"},
	{"skills", "Use skills to improve how Codex performs specific tasks", kPanel, ""},
	{"config", "Configure Codex preferences", kPanel, ""},
	{"rename", "Rename the current thread", kOutput, "<name>"},
	{"copy", "Copy the last response or part of it", kOutput, ""},
	{"export", "Export the conversation as markdown", kOutput, ""},
	{"usage", "View ChatGPT account analytics", kPanel, ""},
	{"ps", "List background terminals", kOutput, ""},
	{"stop", "Stop all background terminals", kOutput, ""},
	{"clear", "Clear the terminal and start a new chat", kSession, ""},
	{"logout", "Log out of Codex", kSession, ""},
	{"feedback", "Send logs to maintainers or save a ZIP", kPanel, ""},
	{"quit", "Exit Codex", kSession, ""},
}

// maxCommandFiles bounds the files one folder may add to the list.
const maxCommandFiles = 500

// ListCommands answers list_chat_commands: agentID's CLI's built-in
// commands, then custom commands and skills found on this machine, each
// name once (the first found wins: project before user).
func (s *Service) ListCommands(ctx context.Context, agentID string) (*avenv1.ChatCommands, error) {
	a, err := s.agent(ctx, agentID)
	if err != nil {
		return nil, err
	}
	home := s.opts.Home
	if home == "" {
		home, _ = os.UserHomeDir()
	}
	return &avenv1.ChatCommands{Commands: Commands(a.GetKind(), home, a.GetCwd())}, nil
}

// Commands lists kind's commands for a session in cwd, home being the
// user's home folder.
func Commands(kind, home, cwd string) []*avenv1.ChatCommandInfo {
	var out []*avenv1.ChatCommandInfo
	seen := map[string]bool{}
	add := func(c *avenv1.ChatCommandInfo) {
		if c.Name == "" || seen[c.Name] {
			return
		}
		seen[c.Name] = true
		out = append(out, c)
	}
	table := claudeBuiltins
	if kind == kindCodex {
		table = codexBuiltins
	}
	for _, b := range table {
		add(&avenv1.ChatCommandInfo{Name: b.name, Description: b.desc, Source: "built-in", Kind: b.kind, Args: b.args, Snapshot: kind != kindCodex && snapshotPanels[b.name]})
	}
	if kind == kindCodex {
		codexHome := os.Getenv("CODEX_HOME")
		if codexHome == "" && home != "" {
			codexHome = filepath.Join(home, ".codex")
		}
		if codexHome != "" {
			for _, c := range commandFiles(filepath.Join(codexHome, "prompts"), "prompt", "prompts:") {
				add(c)
			}
		}
		return out
	}
	var found []*avenv1.ChatCommandInfo
	if cwd != "" {
		found = append(found, commandFiles(filepath.Join(cwd, ".claude", "commands"), "project", "")...)
		found = append(found, skillDirs(filepath.Join(cwd, ".claude", "skills"), "project", "")...)
	}
	if home != "" {
		claude := filepath.Join(home, ".claude")
		found = append(found, commandFiles(filepath.Join(claude, "commands"), "user", "")...)
		found = append(found, skillDirs(filepath.Join(claude, "skills"), "skill", "")...)
		// Skills synced from claude.ai: skills/synced/<account>/<name>.
		if buckets, err := os.ReadDir(filepath.Join(claude, "skills", "synced")); err == nil {
			for _, b := range buckets {
				if b.IsDir() && !strings.HasPrefix(b.Name(), ".") {
					found = append(found, skillDirs(filepath.Join(claude, "skills", "synced", b.Name()), "claude.ai", "")...)
				}
			}
		}
		found = append(found, pluginCommands(filepath.Join(claude, "plugins", "installed_plugins.json"))...)
	}
	// Skills and custom commands after the built-ins, by name.
	slices.SortStableFunc(found, func(a, b *avenv1.ChatCommandInfo) int { return strings.Compare(a.Name, b.Name) })
	for _, c := range found {
		add(c)
	}
	return out
}

// commandFiles lists the .md files under dir as commands (a file in a
// subfolder is "<folder>:<name>"), described by their frontmatter.
func commandFiles(dir, source, prefix string) []*avenv1.ChatCommandInfo {
	var out []*avenv1.ChatCommandInfo
	_ = filepath.WalkDir(dir, func(p string, d os.DirEntry, err error) error {
		if err != nil || len(out) >= maxCommandFiles {
			return filepath.SkipDir
		}
		if d.IsDir() || !strings.HasSuffix(d.Name(), ".md") {
			return nil
		}
		rel, _ := filepath.Rel(dir, p)
		name := strings.ReplaceAll(strings.TrimSuffix(filepath.ToSlash(rel), ".md"), "/", ":")
		fm := frontmatter(p)
		out = append(out, &avenv1.ChatCommandInfo{Name: prefix + name, Description: fm.describe(), Source: source, Kind: kPrompt, Args: fm.ArgumentHint})
		return nil
	})
	return out
}

// skillDirs lists dir/<name>/SKILL.md as skills, named by their
// frontmatter (else their folder), prefix before it.
func skillDirs(dir, source, prefix string) []*avenv1.ChatCommandInfo {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []*avenv1.ChatCommandInfo
	for _, e := range ents {
		if len(out) >= maxCommandFiles {
			break
		}
		if !e.IsDir() && e.Type()&os.ModeSymlink == 0 || strings.HasPrefix(e.Name(), ".") {
			continue
		}
		p := filepath.Join(dir, e.Name(), "SKILL.md")
		if _, err := os.Stat(p); err != nil {
			continue
		}
		fm := frontmatter(p)
		name := fm.Name
		if name == "" {
			name = e.Name()
		}
		out = append(out, &avenv1.ChatCommandInfo{Name: prefix + name, Description: fm.describe(), Source: source, Kind: kPrompt, Args: fm.ArgumentHint})
	}
	return out
}

// pluginCommands lists the skills and commands of installed plugins
// (installed_plugins.json: name@marketplace → installPath), each as
// "<plugin>:<name>".
func pluginCommands(index string) []*avenv1.ChatCommandInfo {
	b, err := os.ReadFile(index)
	if err != nil {
		return nil
	}
	var idx struct {
		Plugins map[string][]struct {
			InstallPath string `json:"installPath"`
		} `json:"plugins"`
	}
	if json.Unmarshal(b, &idx) != nil {
		return nil
	}
	var out []*avenv1.ChatCommandInfo
	for id, installs := range idx.Plugins {
		if len(installs) == 0 || installs[0].InstallPath == "" {
			continue
		}
		plugin, _, _ := strings.Cut(id, "@")
		root := installs[0].InstallPath
		out = append(out, skillDirs(filepath.Join(root, "skills"), "plugin", plugin+":")...)
		out = append(out, commandFiles(filepath.Join(root, "commands"), "plugin", plugin+":")...)
	}
	return out
}

type frontMatter struct {
	Name         string `yaml:"name"`
	Description  string `yaml:"description"`
	ArgumentHint string `yaml:"argument-hint"`
	body         string
}

// describe is the description, else the body's first line.
func (f frontMatter) describe() string {
	if d := oneLineN(f.Description, 300); d != "" {
		return d
	}
	for _, l := range strings.Split(f.body, "\n") {
		if l = strings.TrimSpace(strings.TrimLeft(l, "# ")); l != "" {
			return oneLineN(l, 300)
		}
	}
	return ""
}

// frontmatter reads the YAML block a markdown file starts with (at most
// 16 KB of the file is read).
func frontmatter(path string) frontMatter {
	f, err := os.Open(path)
	if err != nil {
		return frontMatter{}
	}
	defer f.Close()
	buf := make([]byte, 16<<10)
	n, _ := f.Read(buf)
	b := bytes.ReplaceAll(buf[:n], []byte("\r\n"), []byte("\n"))
	var fm frontMatter
	if rest, ok := bytes.CutPrefix(b, []byte("---\n")); ok {
		if head, body, ok := bytes.Cut(rest, []byte("\n---")); ok {
			_ = yaml.Unmarshal(head, &fm)
			fm.body = string(body)
			return fm
		}
	}
	fm.body = string(b)
	return fm
}

// registerCommands serves list_chat_commands.
func (s *Service) registerCommands(srv *rpc.Server) {
	srv.Unary("list_chat_commands", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		c, err := s.ListCommands(ctx, f.GetListChatCommands().GetAgentId())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ChatCommands{ChatCommands: c}}, nil
	})
}

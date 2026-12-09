package sessions

import "strings"

// Parent-session markers. avend may be started from inside another agent's
// terminal (Claude Code, Codex, Orca, or an Aven session). Those tools mark
// their child processes with variables that say "you run inside session X":
// passed on, they make a CLI started by Aven think it is a sub-agent of that
// parent (Claude Code then skips saving transcripts) or report hooks to the
// wrong host. Sessions drop them; user configuration such as
// CLAUDE_CODE_USE_BEDROCK, CLAUDE_CONFIG_DIR, ANTHROPIC_* or AVEN_HOME is
// kept.
var (
	parentSessionVars = map[string]bool{
		// Claude Code: set in every process a Claude Code session starts.
		"CLAUDECODE":                   true,
		"CLAUDE_CODE_ENTRYPOINT":       true,
		"CLAUDE_CODE_CHILD_SESSION":    true,
		"CLAUDE_CODE_CHILD_NOTES_DIR":  true,
		"CLAUDE_CODE_SSE_PORT":         true,
		"CLAUDE_CODE_SESSION_ID":       true,
		"CLAUDE_CODE_SESSION_ATTENDED": true,
		"CLAUDE_CODE_MESSAGING_SOCKET": true,
		"CLAUDE_CODE_MESSAGING_TOKEN":  true,
		"CLAUDE_CODE_EXECPATH":         true,
		"CLAUDE_PID":                   true,
		// Codex: sandbox state of the parent's tool call.
		"CODEX_SANDBOX":                  true,
		"CODEX_SANDBOX_NETWORK_DISABLED": true,
		// The parent's terminal emulator; ours is xterm-256color (TERM).
		"TERM_PROGRAM":         true,
		"TERM_PROGRAM_VERSION": true,
		// An Aven session or agent the daemon was started from; sessions
		// and agents set their own.
		"AVEN_SESSION_ID": true,
		"AVEN_AGENT_ID":   true,
		"AVEN_SOCKET":     true,
		"AVEN_HOOK_SPOOL": true,
	}
	// Every variable with one of these prefixes is a parent marker.
	parentSessionPrefixes = []string{
		"ORCA_", // Orca panes, terminals and agent hooks
	}
)

func isParentSessionVar(key string) bool {
	if parentSessionVars[key] {
		return true
	}
	for _, p := range parentSessionPrefixes {
		if strings.HasPrefix(key, p) {
			return true
		}
	}
	return false
}

// sessionEnv builds a session's environment: base (the daemon's) without
// parent-session markers, then Aven's terminal variables, then extra
// (CreateOptions.Env), which wins over everything before it.
func sessionEnv(base []string, id string, extra []string) []string {
	env := make([]string, 0, len(base)+3+len(extra))
	for _, kv := range base {
		key, _, _ := strings.Cut(kv, "=")
		if !isParentSessionVar(key) {
			env = append(env, kv)
		}
	}
	env = append(env,
		"TERM=xterm-256color",
		"COLORTERM=truecolor",
		"AVEN_SESSION_ID="+id,
	)
	return append(env, extra...)
}

// CleanEnv returns base without the parent agent-session markers (see
// isParentSessionVar), for other packages that start agent CLIs outside a
// session, e.g. knowledge's headless distill.
func CleanEnv(base []string) []string {
	out := make([]string, 0, len(base))
	for _, kv := range base {
		key, _, _ := strings.Cut(kv, "=")
		if !isParentSessionVar(key) {
			out = append(out, kv)
		}
	}
	return out
}

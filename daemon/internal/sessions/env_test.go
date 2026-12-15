package sessions

import (
	"slices"
	"strings"
	"testing"
)

func TestSessionEnvDropsParentMarkers(t *testing.T) {
	base := []string{
		"PATH=/usr/bin",
		"HOME=/home/u",
		"CLAUDECODE=1",
		"CLAUDE_CODE_ENTRYPOINT=cli",
		"CLAUDE_CODE_CHILD_SESSION=1",
		"CLAUDE_CODE_SSE_PORT=1234",
		"CLAUDE_CODE_SESSION_ID=abc",
		"ORCA_TERMINAL_HANDLE=term_1",
		"ORCA_AGENT_HOOK_TOKEN=secret",
		"AVEN_AGENT_ID=agt_parent",
		"AVEN_SESSION_ID=ses_parent",
		"AVEN_SESSION_TOKEN=parent-token",
		"TERM=screen",
		"TERM_PROGRAM=Orca",
		// User configuration stays.
		"CLAUDE_CODE_USE_BEDROCK=1",
		"CLAUDE_CONFIG_DIR=/home/u/.claude-work",
		"ANTHROPIC_MODEL=x",
		"AVEN_HOME=/home/u/.aven",
		"ORCADIA=keep", // prefix match is ORCA_, not ORCA
	}
	env := sessionEnv(base, "ses_new", "new-token", []string{"AVEN_AGENT_ID=agt_mine", "FOO=bar", "AVEN_SESSION_TOKEN=from-extra"})

	got := map[string][]string{}
	for _, kv := range env {
		k, v, _ := strings.Cut(kv, "=")
		got[k] = append(got[k], v)
	}
	for _, k := range []string{"CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_AGENT_HOOK_TOKEN", "TERM_PROGRAM"} {
		if _, ok := got[k]; ok {
			t.Errorf("%s was passed on", k)
		}
	}
	want := map[string]string{
		"PATH":                    "/usr/bin",
		"CLAUDE_CODE_USE_BEDROCK": "1",
		"CLAUDE_CONFIG_DIR":       "/home/u/.claude-work",
		"ANTHROPIC_MODEL":         "x",
		"AVEN_HOME":               "/home/u/.aven",
		"ORCADIA":                 "keep",
		"AVEN_SESSION_ID":         "ses_new",
		"AVEN_SESSION_TOKEN":      "new-token",
		"AVEN_AGENT_ID":           "agt_mine",
		"FOO":                     "bar",
		"COLORTERM":               "truecolor",
	}
	for k, v := range want {
		if !slices.Equal(got[k], []string{v}) {
			t.Errorf("%s = %v, want [%s]", k, got[k], v)
		}
	}
	// TERM is inherited, then overridden by ours; exec keeps the last value.
	if vals := got["TERM"]; vals[len(vals)-1] != "xterm-256color" {
		t.Errorf("TERM = %v", vals)
	}
}

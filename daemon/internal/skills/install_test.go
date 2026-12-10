package skills

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

const claude = avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CLAUDE_CODE
const codex = avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CODEX

func TestClaudeInstallAndRemove(t *testing.T) {
	home := t.TempDir()
	d := Dirs{Claude: filepath.Join(home, ".claude"), Codex: filepath.Join(home, ".codex")}
	if st := State(d).Targets[0]; st.Installed || len(st.Paths) != 2 {
		t.Fatalf("state = %v", st)
	}
	if err := Install(d, claude, false); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(d.Claude, "skills", "aven-orchestration", "SKILL.md"))
	if err != nil || !strings.HasPrefix(string(b), "---\nname: aven-orchestration\n") || !strings.Contains(string(b), "aven skills get orchestration") {
		t.Fatalf("stub = %q %v", b, err)
	}
	if !State(d).Targets[0].Installed {
		t.Fatal("not installed")
	}
	if err := Install(d, claude, false); err != nil {
		t.Fatalf("reinstall: %v", err)
	}
	if err := Install(d, claude, true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(d.Claude, "skills", "aven-cli")); !os.IsNotExist(err) {
		t.Fatalf("skill dir left: %v", err)
	}

	// A SKILL.md Aven did not write is never replaced or removed.
	mine := filepath.Join(d.Claude, "skills", "aven-cli", "SKILL.md")
	os.MkdirAll(filepath.Dir(mine), 0o755)
	os.WriteFile(mine, []byte("my own"), 0o644)
	if err := Install(d, claude, false); err == nil {
		t.Fatal("overwrote a user's SKILL.md")
	}
	if err := Install(d, claude, true); err == nil {
		t.Fatal("removed a user's SKILL.md")
	}
	if st := State(d).Targets[0]; st.Conflict == "" {
		t.Fatalf("no conflict reported: %v", st)
	}
	if b, _ := os.ReadFile(mine); string(b) != "my own" {
		t.Fatalf("user file changed: %q", b)
	}
}

func TestCodexBlockKeepsTheRest(t *testing.T) {
	home := t.TempDir()
	d := Dirs{Codex: filepath.Join(home, ".codex"), Claude: filepath.Join(home, ".claude")}
	p := filepath.Join(d.Codex, "AGENTS.md")

	// No file: created, then removed again.
	if err := Install(d, codex, false); err != nil {
		t.Fatal(err)
	}
	if !State(d).Targets[1].Installed {
		t.Fatal("not installed")
	}
	if err := Install(d, codex, true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatalf("empty AGENTS.md left: %v", err)
	}

	// The user's file: kept byte for byte around the block.
	user := "# My rules\n\n- Be brief.\n"
	os.WriteFile(p, []byte(user), 0o600)
	if err := Install(d, codex, false); err != nil {
		t.Fatal(err)
	}
	if err := Install(d, codex, false); err != nil { // idempotent
		t.Fatal(err)
	}
	b, _ := os.ReadFile(p)
	if !strings.HasPrefix(string(b), user+"\n"+codexBegin) || strings.Count(string(b), codexBegin) != 1 {
		t.Fatalf("AGENTS.md = %q", b)
	}
	if fi, _ := os.Stat(p); fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode = %v", fi.Mode())
	}
	if err := Install(d, codex, true); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(p); string(b) != user {
		t.Fatalf("after remove = %q, want %q", b, user)
	}
}

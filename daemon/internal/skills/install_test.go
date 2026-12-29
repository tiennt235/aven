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

func TestCodexFollowsSymlinkAndKeepsUserFiles(t *testing.T) {
	home := t.TempDir()
	d := Dirs{Codex: filepath.Join(home, ".codex"), Claude: filepath.Join(home, ".claude")}
	p := filepath.Join(d.Codex, "AGENTS.md")
	os.MkdirAll(d.Codex, 0o755)

	// A symlinked AGENTS.md (dotfiles): the target is written, the link kept.
	target := filepath.Join(home, "dotfiles", "AGENTS.md")
	os.MkdirAll(filepath.Dir(target), 0o755)
	os.WriteFile(target, []byte("# Mine\n"), 0o644)
	if err := os.Symlink(target, p); err != nil {
		t.Fatal(err)
	}
	if err := Install(d, codex, false); err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Lstat(p); err != nil || fi.Mode()&os.ModeSymlink == 0 {
		t.Fatalf("link replaced: %v %v", fi, err)
	}
	if b, _ := os.ReadFile(target); !strings.HasPrefix(string(b), "# Mine\n\n"+codexBegin) {
		t.Fatalf("target = %q", b)
	}
	if err := Install(d, codex, true); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(target); string(b) != "# Mine\n" {
		t.Fatalf("target after remove = %q", b)
	}
	os.Remove(p)

	// A dangling link is refused, not replaced.
	os.Symlink(filepath.Join(home, "missing"), p)
	if err := Install(d, codex, false); err == nil {
		t.Fatal("wrote through a dangling link")
	}
	os.Remove(p)

	// The user's whitespace-only file survives remove: Aven did not create it.
	os.WriteFile(p, []byte("\n\n"), 0o644)
	if err := Install(d, codex, false); err != nil {
		t.Fatal(err)
	}
	if err := Install(d, codex, true); err != nil {
		t.Fatal(err)
	}
	if b, err := os.ReadFile(p); err != nil || strings.TrimSpace(string(b)) != "" {
		t.Fatalf("user's file = %q %v", b, err)
	}
	os.Remove(p)

	// Created by Aven, reinstalled, then removed: the file goes.
	Install(d, codex, false)
	Install(d, codex, false)
	if err := Install(d, codex, true); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(p); !os.IsNotExist(err) {
		t.Fatalf("Aven's file left: %v", err)
	}
}

func TestClaudeChecksBothSkillsBeforeWriting(t *testing.T) {
	home := t.TempDir()
	d := Dirs{Claude: filepath.Join(home, ".claude"), Codex: filepath.Join(home, ".codex")}
	paths := claudePaths(d)
	// The second SKILL.md is the user's: the first must not be written.
	os.MkdirAll(filepath.Dir(paths[1]), 0o755)
	os.WriteFile(paths[1], []byte("mine"), 0o644)
	if err := Install(d, claude, false); err == nil {
		t.Fatal("installed over a user's SKILL.md")
	}
	if _, err := os.Stat(paths[0]); !os.IsNotExist(err) {
		t.Fatalf("first SKILL.md written before the conflict: %v", err)
	}
}

// The descriptions decide whether an agent loads the guide: valid front
// matter, short, the same in both stubs, naming the situations.
func TestStubDescriptions(t *testing.T) {
	want := map[string][]string{
		"aven-cli":      {"AVEN_SESSION_ID", "worktrees", "board", "aven-orchestration (worker-start)"},
		"orchestration": {"AVEN_SESSION_ID", "another repo or worktree", "spawn a worktree", "parallelizing", "Codex", "result back"},
	}
	for _, s := range All() {
		got := frontMatter([]byte(claudeStub(s))).Description
		if agent := frontMatter([]byte(AgentStub(s))).Description; got == "" || got != agent {
			t.Errorf("%s: installed %q, per-agent %q", s.Name, got, agent)
		}
		if len(got) > 350 {
			t.Errorf("%s: %d characters", s.Name, len(got))
		}
		for _, w := range want[s.Name] {
			if !strings.Contains(got, w) {
				t.Errorf("%s: %q lacks %q", s.Name, got, w)
			}
		}
	}
}

func TestRefresh(t *testing.T) {
	home := t.TempDir()
	d := Dirs{Claude: filepath.Join(home, ".claude"), Codex: filepath.Join(home, ".codex")}
	refresh := func(want ...string) {
		t.Helper()
		wrote, err := Refresh(d)
		if err != nil || strings.Join(wrote, ",") != strings.Join(want, ",") {
			t.Fatalf("refresh wrote %q %v, want %q", wrote, err, want)
		}
	}
	write := func(p, s string) {
		t.Helper()
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	refresh() // nothing installed: nothing appears
	if ents, _ := os.ReadDir(home); len(ents) != 0 {
		t.Fatalf("refresh installed %v", ents)
	}

	// An older build's stub is rewritten; the user's own SKILL.md is not.
	paths := claudePaths(d)
	write(paths[0], "my own")
	write(paths[1], "---\nname: aven-orchestration\ndescription: Old.\n---\n"+marker+"\n")
	// An older block, with the user's text on both sides.
	agents := codexPath(d)
	write(agents, "# Mine\n\n"+codexBegin+"\n"+marker+"\n"+codexCreated+"\nold\n"+codexEnd+"\n\n# After\n")
	refresh(paths[1], agents)
	s, _ := Get("orchestration")
	if b, _ := os.ReadFile(paths[1]); string(b) != claudeStub(s) {
		t.Fatalf("stub = %q", b)
	}
	if b, _ := os.ReadFile(paths[0]); string(b) != "my own" {
		t.Fatalf("user's SKILL.md = %q", b)
	}
	if b, _ := os.ReadFile(agents); string(b) != "# Mine\n\n"+codexBlock(true)+"\n# After\n" {
		t.Fatalf("AGENTS.md = %q", b)
	}
	refresh() // up to date: no write

	// An AGENTS.md without Aven's block stays as it is.
	write(agents, "# Mine\n")
	refresh()
}

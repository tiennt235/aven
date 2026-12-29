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
	if st := State(d).Targets[0]; st.Installed || len(st.Paths) != 1 {
		t.Fatalf("state = %v", st)
	}
	if err := Install(d, claude, false); err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(d.Claude, "skills", "aven", "SKILL.md"))
	if err != nil || !strings.HasPrefix(string(b), "---\nname: aven\n") || !strings.Contains(string(b), "aven skills get aven`") {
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
	if _, err := os.Stat(filepath.Join(d.Claude, "skills", "aven")); !os.IsNotExist(err) {
		t.Fatalf("skill dir left: %v", err)
	}

	// A SKILL.md Aven did not write is never replaced or removed.
	mine := filepath.Join(d.Claude, "skills", "aven", "SKILL.md")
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

func writeFile(t *testing.T, p, s string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(s), 0o644); err != nil {
		t.Fatal(err)
	}
}

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// The description decides whether an agent loads the guide: valid front
// matter, short, the same in both stubs, naming the situations.
func TestStubDescription(t *testing.T) {
	s, _ := Get("aven")
	got := frontMatter([]byte(claudeStub(s))).Description
	if agent := frontMatter([]byte(AgentStub(s))).Description; got != agent {
		t.Errorf("installed %q, per-agent %q", got, agent)
	}
	if len(got) > 400 {
		t.Errorf("%d characters", len(got))
	}
	for _, w := range []string{"AVEN_SESSION_ID", "worktrees", "board", "another repo or worktree", "spawn a worktree", "parallelizing", "Codex", "result back"} {
		if !strings.Contains(got, w) {
			t.Errorf("%q lacks %q", got, w)
		}
	}
}

func TestOldNames(t *testing.T) {
	for _, n := range []string{"aven-cli", "orchestration", "aven-orchestration"} {
		if s, ok := Get(n); !ok || s.Name != "aven" {
			t.Errorf("Get(%q) = %q %v", n, s.Name, ok)
		}
	}
	if _, ok := Get("nope"); ok {
		t.Error("Get(nope) found a guide")
	}
	if got := CurrentNames([]string{"orchestration", "pdf", "aven-cli"}); strings.Join(got, ",") != "aven,pdf" {
		t.Errorf("CurrentNames = %q", got)
	}
}

// Install, remove and Refresh take the two older stubs away, and only the
// ones Aven wrote.
func TestOldClaudeSkillsAreReplaced(t *testing.T) {
	for name, act := range map[string]func(Dirs) error{
		"install": func(d Dirs) error { return Install(d, claude, false) },
		"remove":  func(d Dirs) error { return Install(d, claude, true) },
		"refresh": func(d Dirs) error { _, err := Refresh(d); return err },
	} {
		t.Run(name, func(t *testing.T) {
			home := t.TempDir()
			d := Dirs{Claude: filepath.Join(home, ".claude"), Codex: filepath.Join(home, ".codex")}
			cli := filepath.Join(d.Claude, "skills", "aven-cli", "SKILL.md")
			orch := filepath.Join(d.Claude, "skills", "aven-orchestration", "SKILL.md")
			writeFile(t, cli, "the user's own")
			writeFile(t, orch, "---\nname: aven-orchestration\n---\n"+marker+"\n")
			if st := State(d).Targets[0]; st.Installed || !st.Outdated || st.Conflict != "" {
				t.Fatalf("state = %v", st)
			}
			if err := act(d); err != nil {
				t.Fatal(err)
			}
			if _, err := os.Stat(filepath.Dir(orch)); !os.IsNotExist(err) {
				t.Fatalf("old skill left: %v", err)
			}
			if got := readFile(t, cli); got != "the user's own" {
				t.Fatalf("user's skill = %q", got)
			}
			if st := State(d).Targets[0]; st.Installed != (name != "remove") || st.Outdated {
				t.Fatalf("state after = %v", st)
			}
		})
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
	refresh() // nothing installed: nothing appears
	if ents, _ := os.ReadDir(home); len(ents) != 0 {
		t.Fatalf("refresh installed %v", ents)
	}

	// Another build's stub and block, the block between the user's text.
	stub, agents := claudePath(d), codexPath(d)
	writeFile(t, stub, "---\nname: aven\ndescription: Old.\n---\n"+marker+"\n")
	writeFile(t, agents, "# Mine\n\n"+codexBegin+"\n"+marker+"\n"+codexCreated+"\nold\n"+codexEnd+"\n\n# After\n")
	for _, st := range State(d).Targets {
		if st.Installed || !st.Outdated {
			t.Fatalf("state = %v", st)
		}
	}
	refresh(stub, agents)
	if got := readFile(t, stub); got != string(claudeText()) {
		t.Fatalf("stub = %q", got)
	}
	if got := readFile(t, agents); got != "# Mine\n\n"+codexBlock(true)+"\n# After\n" {
		t.Fatalf("AGENTS.md = %q", got)
	}
	refresh() // up to date: no write

	// The user's own aven skill: kept, and the old stub stays with it.
	old := filepath.Join(d.Claude, "skills", "aven-cli", "SKILL.md")
	writeFile(t, stub, "my own")
	writeFile(t, old, marker)
	writeFile(t, agents, "# Mine\n")
	refresh()
	if readFile(t, stub) != "my own" || readFile(t, old) != marker {
		t.Fatal("refresh changed files despite the conflict")
	}
}

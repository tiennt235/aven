package skills

import (
	"bytes"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// marker is in every file Aven writes, so it never overwrites or deletes
// a file it did not write.
const marker = "<!-- Written by Aven. It is replaced or removed from Settings › Agents. -->"

const (
	codexBegin = "<!-- aven:begin -->"
	codexEnd   = "<!-- aven:end -->"
)

// Dirs are where the agent CLIs keep their user files.
type Dirs struct {
	// Claude is Claude Code's config dir: CLAUDE_CONFIG_DIR, else ~/.claude.
	Claude string
	// Codex is CODEX_HOME, else ~/.codex.
	Codex string
}

// DirsFromEnv resolves Dirs for home and the process environment.
func DirsFromEnv(home string) Dirs {
	d := Dirs{Claude: os.Getenv("CLAUDE_CONFIG_DIR"), Codex: os.Getenv("CODEX_HOME")}
	if d.Claude == "" {
		d.Claude = filepath.Join(home, ".claude")
	}
	if d.Codex == "" {
		d.Codex = filepath.Join(home, ".codex")
	}
	return d
}

func claudeStub(s Skill) string {
	return fmt.Sprintf(`---
name: %s
description: %s
---
%s

Run `+"`aven skills get %s`"+` and follow the guide it prints. It comes from the
Aven build you run in, so it always matches the `+"`aven`"+` command.
`, s.Name, stubDescription(s), marker, s.Name)
}

// codexCreated in the block: Aven created AGENTS.md.
const codexCreated = "<!-- aven:created-file -->"

func codexBlock(created bool) string {
	head := codexBegin + "\n" + marker + "\n"
	if created {
		head += codexCreated + "\n"
	}
	return head + `
## Aven

When AVEN_SESSION_ID is set you run inside an Aven terminal, and the ` + "`aven`" + `
command drives Aven: worktrees, terminals, agents, and worker agents that
report back. Before using it, run ` + "`aven skills get aven`" + ` and follow the
guide it prints.

Start a worker for work in another repo or worktree ("create a worktree to
do X"), to split or parallelize work, or to hand a task to another agent
(Claude Code or Codex). The guide says how.
` + codexEnd + "\n"
}

// claudePath is the SKILL.md of Aven's one skill.
func claudePath(d Dirs) string { return filepath.Join(d.Claude, "skills", "aven", "SKILL.md") }

// oldClaudePaths are the SKILL.md files of the two skills it replaced that
// are on disk and that Aven wrote.
func oldClaudePaths(d Dirs) []string {
	var out []string
	for _, name := range []string{"aven-cli", "aven-orchestration"} {
		p := filepath.Join(d.Claude, "skills", name, "SKILL.md")
		if b, err := os.ReadFile(p); err == nil && bytes.Contains(b, []byte(marker)) {
			out = append(out, p)
		}
	}
	return out
}

// removeSkill deletes a SKILL.md and its folder, unless the folder holds
// more.
func removeSkill(p string) error {
	if err := os.Remove(p); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	_ = os.Remove(filepath.Dir(p)) // only when empty
	return nil
}

func claudeText() []byte { return []byte(claudeStub(All()[0])) }

func codexPath(d Dirs) string { return filepath.Join(d.Codex, "AGENTS.md") }

// State reports, per target, whether this build's skill is installed, or
// one from another build (outdated): other text, or the two skills "aven"
// replaced.
func State(d Dirs) *avenv1.AgentSkills {
	p := claudePath(d)
	claude := &avenv1.AgentSkillState{Target: avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CLAUDE_CODE, Paths: []string{p}}
	b, err := os.ReadFile(p)
	switch {
	case err == nil && !bytes.Contains(b, []byte(marker)):
		claude.Conflict = p + " exists and was not written by Aven"
	case err == nil && bytes.Equal(b, claudeText()):
		claude.Installed = true
	case err == nil:
		claude.Outdated = true
	}
	if len(oldClaudePaths(d)) > 0 {
		claude.Installed, claude.Outdated = false, true
	}
	codex := &avenv1.AgentSkillState{Target: avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CODEX, Paths: []string{codexPath(d)}}
	if b, err := os.ReadFile(codexPath(d)); err == nil && bytes.Contains(b, []byte(codexBegin)) {
		codex.Installed = refreshedCodex(string(b)) == string(b)
		codex.Outdated = !codex.Installed
	}
	return &avenv1.AgentSkills{Targets: []*avenv1.AgentSkillState{claude, codex}}
}

// Install writes (or, with remove, deletes) the skill for target. It
// touches only the file State lists: Claude Code's SKILL.md stub, which it
// never overwrites or deletes unless Aven wrote it, and the marked block of
// Codex's AGENTS.md, keeping the rest of that file byte for byte. Either
// way the two older Claude Code stubs go, if Aven wrote them.
func Install(d Dirs, target avenv1.AgentSkillTarget, remove bool) error {
	switch target {
	case avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CLAUDE_CODE:
		p := claudePath(d)
		b, err := os.ReadFile(p)
		switch {
		case err == nil && !bytes.Contains(b, []byte(marker)):
			return fmt.Errorf("%s exists and was not written by Aven; move it away first", p)
		case err != nil && !errors.Is(err, os.ErrNotExist):
			return err
		}
		if remove {
			err = removeSkill(p)
		} else {
			err = writeAtomic(p, claudeText())
		}
		if err != nil {
			return err
		}
		for _, old := range oldClaudePaths(d) {
			if err := removeSkill(old); err != nil {
				return err
			}
		}
		return nil
	case avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CODEX:
		p := codexPath(d)
		b, err := os.ReadFile(p)
		if err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		existed := err == nil
		// Aven created the file when there was none; the block records it,
		// so remove deletes only a file Aven created.
		created := !existed || strings.Contains(blockOf(string(b)), codexCreated)
		rest := withoutBlock(string(b))
		if remove {
			if !existed {
				return nil
			}
			if fi, err := os.Lstat(p); err == nil && fi.Mode()&os.ModeSymlink == 0 && created && strings.TrimSpace(rest) == "" {
				return os.Remove(p)
			}
			return writeAtomic(p, []byte(rest))
		}
		out := rest
		if out != "" && !strings.HasSuffix(out, "\n") {
			out += "\n"
		}
		if out != "" {
			out += "\n"
		}
		return writeAtomic(p, []byte(out+codexBlock(created)))
	}
	return fmt.Errorf("unknown skill target %v", target)
}

// Refresh brings installed skills from another build up to date, as Install
// would, except that the Codex block stays where it is. It installs nothing
// new and leaves files that are not Aven's alone. It returns the targets'
// files it wrote.
func Refresh(d Dirs) ([]string, error) {
	var wrote []string
	var errs []error
	for _, st := range State(d).Targets {
		// With the user's own SKILL.md in the way, the old stubs stay: they
		// still work.
		if !st.Outdated || st.Conflict != "" {
			continue
		}
		p := st.Paths[0]
		var err error
		if st.Target == avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CODEX {
			var b []byte
			if b, err = os.ReadFile(p); err == nil {
				err = writeAtomic(p, []byte(refreshedCodex(string(b))))
			}
		} else {
			err = Install(d, st.Target, false)
		}
		if err != nil {
			errs = append(errs, err)
			continue
		}
		wrote = append(wrote, p)
	}
	return wrote, errors.Join(errs...)
}

// refreshedCodex is the AGENTS.md s with this build's text in Aven's block.
func refreshedCodex(s string) string {
	old := blockOf(s)
	if old == "" {
		return s
	}
	now := strings.TrimSuffix(codexBlock(strings.Contains(old, codexCreated)), codexEnd+"\n")
	return strings.Replace(s, old, now, 1)
}

// blockOf is Aven's block in s without its end marker, or "".
func blockOf(s string) string {
	i := strings.Index(s, codexBegin)
	if i < 0 {
		return ""
	}
	j := strings.Index(s[i:], codexEnd)
	if j < 0 {
		return ""
	}
	return s[i : i+j]
}

// withoutBlock removes Aven's block (and the blank line Install put before
// it) from s.
func withoutBlock(s string) string {
	i := strings.Index(s, codexBegin)
	if i < 0 {
		return s
	}
	j := strings.Index(s[i:], codexEnd)
	if j < 0 {
		return s
	}
	end := i + j + len(codexEnd)
	if end < len(s) && s[end] == '\n' {
		end++
	}
	before := s[:i]
	if strings.HasSuffix(before, "\n\n") {
		before = before[:len(before)-1]
	}
	return before + s[end:]
}

// writeAtomic replaces p's content through a temporary file and a rename.
// A symlink at p is followed and its target written, so a link the user
// keeps (dotfiles) stays a link.
func writeAtomic(p string, data []byte) error {
	if fi, err := os.Lstat(p); err == nil && fi.Mode()&os.ModeSymlink != 0 {
		target, err := filepath.EvalSymlinks(p)
		if err != nil {
			return fmt.Errorf("%s is a link Aven cannot follow (%v); fix or remove it first", p, err)
		}
		p = target
	}
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	mode := os.FileMode(0o644)
	if fi, err := os.Stat(p); err == nil {
		if !fi.Mode().IsRegular() {
			return fmt.Errorf("%s is not a regular file", p)
		}
		mode = fi.Mode().Perm()
	}
	tmp := p + ".aven-tmp"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

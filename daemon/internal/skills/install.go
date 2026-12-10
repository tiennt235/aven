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
description: %s Use when running inside an Aven terminal (AVEN_SESSION_ID is set).
---
%s

Run `+"`aven skills get %s`"+` and follow the guide it prints. It comes from the
Aven build you run in, so it always matches the `+"`aven`"+` command.
`, skillDir(s), s.Description, marker, s.Name)
}

func skillDir(s Skill) string {
	if strings.HasPrefix(s.Name, "aven-") {
		return s.Name
	}
	return "aven-" + s.Name
}

func codexBlock() string {
	return codexBegin + "\n" + marker + `
## Aven

When AVEN_SESSION_ID is set you run inside an Aven terminal, and the ` + "`aven`" + `
command drives Aven: worktrees, terminals, agents, and worker agents that
report back. Before using it, run ` + "`aven skills get aven-cli`" + ` (and
` + "`aven skills get orchestration`" + ` to start or act as a worker) and follow
the guide it prints.
` + codexEnd + "\n"
}

func claudePaths(d Dirs) []string {
	var out []string
	for _, s := range All() {
		out = append(out, filepath.Join(d.Claude, "skills", skillDir(s), "SKILL.md"))
	}
	return out
}

func codexPath(d Dirs) string { return filepath.Join(d.Codex, "AGENTS.md") }

// State reports, per target, whether the skill is installed.
func State(d Dirs) *avenv1.AgentSkills {
	claude := &avenv1.AgentSkillState{Target: avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CLAUDE_CODE, Paths: claudePaths(d), Installed: true}
	for _, p := range claude.Paths {
		b, err := os.ReadFile(p)
		switch {
		case err != nil:
			claude.Installed = false
		case !bytes.Contains(b, []byte(marker)):
			claude.Installed = false
			claude.Conflict = p + " exists and was not written by Aven"
		}
	}
	codex := &avenv1.AgentSkillState{Target: avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CODEX, Paths: []string{codexPath(d)}}
	if b, err := os.ReadFile(codexPath(d)); err == nil {
		codex.Installed = bytes.Contains(b, []byte(codexBegin))
	}
	return &avenv1.AgentSkills{Targets: []*avenv1.AgentSkillState{claude, codex}}
}

// Install writes (or, with remove, deletes) the skill for target. It
// touches only the files State lists: Claude Code's SKILL.md stubs, which
// it never overwrites or deletes unless Aven wrote them, and the marked
// block of Codex's AGENTS.md, keeping the rest of that file byte for byte.
func Install(d Dirs, target avenv1.AgentSkillTarget, remove bool) error {
	switch target {
	case avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_CLAUDE_CODE:
		for i, s := range All() {
			p := claudePaths(d)[i]
			b, err := os.ReadFile(p)
			if err == nil && !bytes.Contains(b, []byte(marker)) {
				return fmt.Errorf("%s exists and was not written by Aven; move it away first", p)
			}
			if remove {
				if err == nil {
					if err := os.Remove(p); err != nil {
						return err
					}
					_ = os.Remove(filepath.Dir(p)) // only when empty
				}
				continue
			}
			if err := writeAtomic(p, []byte(claudeStub(s))); err != nil {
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
		rest := withoutBlock(string(b))
		if remove {
			if err != nil {
				return nil
			}
			if strings.TrimSpace(rest) == "" {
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
		return writeAtomic(p, []byte(out+codexBlock()))
	}
	return fmt.Errorf("unknown skill target %v", target)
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

func writeAtomic(p string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return err
	}
	mode := os.FileMode(0o644)
	if fi, err := os.Stat(p); err == nil {
		mode = fi.Mode().Perm()
	}
	tmp := p + ".aven-tmp"
	if err := os.WriteFile(tmp, data, mode); err != nil {
		return err
	}
	return os.Rename(tmp, p)
}

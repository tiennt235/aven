// Package skills holds the guides agents read through `aven skills get`
// (built into avend, so they always match the binary) and the stubs Aven
// installs for Claude Code and Codex when the user asks it to.
package skills

import (
	"embed"
	"strings"
)

//go:embed *.md
var files embed.FS

// Skill is one guide.
type Skill struct {
	Name        string
	Description string
	// When tells an agent which work calls for the skill. It follows
	// Description in the installed SKILL.md: agents decide from it alone
	// whether to read the guide.
	When string
	Body string
}

var all = []Skill{
	{Name: "aven-cli", Description: "Projects, worktrees, terminals, agents and the user's board in Aven, through the aven command.",
		When: "For work that belongs in a worktree, use aven-orchestration (worker-start). Use when running inside an Aven terminal (AVEN_SESSION_ID is set)."},
	{Name: "orchestration", Description: "Start worker agents in Aven worktrees, message them and get their results back.",
		When: `Use inside an Aven terminal (AVEN_SESSION_ID is set) for work in another repo or worktree, "create/spawn a worktree to do X", splitting or parallelizing work, or handing a task to another agent (Claude Code or Codex) and getting the result back.`},
}

// stubDescription is the description in s's SKILL.md: plain YAML, so no
// ": " or " #" in it.
func stubDescription(s Skill) string { return s.Description + " " + s.When }

func load(s Skill) Skill {
	b, err := files.ReadFile(s.Name + ".md")
	if err != nil {
		panic(err)
	}
	s.Body = string(b)
	return s
}

// All lists the guides.
func All() []Skill {
	out := make([]Skill, len(all))
	for i, s := range all {
		out[i] = load(s)
	}
	return out
}

// Get returns the guide called name.
func Get(name string) (Skill, bool) {
	name = strings.TrimPrefix(name, "aven-")
	for _, s := range all {
		if strings.TrimPrefix(s.Name, "aven-") == name {
			return load(s), true
		}
	}
	return Skill{}, false
}

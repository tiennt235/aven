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
	Body        string
}

var all = []Skill{
	{Name: "aven-cli", Description: "Worktrees, terminals and agents in Aven through the aven command."},
	{Name: "orchestration", Description: "Start worker agents in Aven worktrees, message them and get their results back."},
}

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

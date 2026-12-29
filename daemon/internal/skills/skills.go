// Package skills holds the guide agents read through `aven skills get aven`
// (built into avend, so it always matches the binary) and the stubs Aven
// installs for Claude Code and Codex when the user asks it to.
package skills

import (
	"embed"
	"slices"
	"strconv"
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
	{Name: "aven", Description: "Projects, worktrees, terminals, agents and the user's board in Aven, through the aven command.",
		When: `Use inside an Aven terminal (AVEN_SESSION_ID is set) for any of these, and to start worker agents: work in another repo or worktree, "create/spawn a worktree to do X", splitting or parallelizing work, or handing a task to another agent (Claude Code or Codex) and getting the result back.`},
}

// oldNames are the two skills "aven" replaced. Running agents, saved
// profiles and installed stubs may still name them.
var oldNames = []string{"aven-cli", "orchestration", "aven-orchestration"}

// stubDescription is the description in s's SKILL.md, as a YAML string.
func stubDescription(s Skill) string { return strconv.Quote(s.Description + " " + s.When) }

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

// Get returns the guide called name; the names it had before give the
// same guide.
func Get(name string) (Skill, bool) {
	name = currentName(name)
	for _, s := range all {
		if s.Name == name {
			return load(s), true
		}
	}
	return Skill{}, false
}

func currentName(name string) string {
	if slices.Contains(oldNames, name) {
		return "aven"
	}
	return name
}

// CurrentNames is names with Aven's old skills replaced by "aven", once.
func CurrentNames(names []string) []string {
	if !slices.ContainsFunc(names, func(n string) bool { return slices.Contains(oldNames, n) }) {
		return names
	}
	out := make([]string, 0, len(names))
	for _, n := range names {
		if n = currentName(n); n != "aven" || !slices.Contains(out, n) {
			out = append(out, n)
		}
	}
	return out
}

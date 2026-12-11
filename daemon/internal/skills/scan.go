package skills

import (
	"bytes"
	"fmt"
	"os"
	"path/filepath"
	"sort"

	"gopkg.in/yaml.v3"
)

// Found is a skill folder on disk: <dir>/<name>/SKILL.md.
type Found struct {
	// Name is the folder's name, which is how profiles refer to it.
	Name        string
	Description string
	// Dir is the skill's folder.
	Dir string
}

// Scan lists the skills in dir, sorted by name: every child folder with a
// SKILL.md. A missing dir has none. The description comes from SKILL.md's
// front matter.
func Scan(dir string) []Found {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return nil
	}
	var out []Found
	for _, e := range ents {
		sub := filepath.Join(dir, e.Name())
		// A symlinked skill folder counts: Stat follows it.
		if st, err := os.Stat(sub); err != nil || !st.IsDir() {
			continue
		}
		b, err := os.ReadFile(filepath.Join(sub, "SKILL.md"))
		if err != nil {
			continue
		}
		out = append(out, Found{Name: e.Name(), Description: frontMatter(b).Description, Dir: sub})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Name < out[j].Name })
	return out
}

type meta struct {
	Name        string `yaml:"name"`
	Description string `yaml:"description"`
}

// frontMatter reads the YAML between the leading "---" lines; zero when
// there is none or it does not parse.
func frontMatter(b []byte) meta {
	var m meta
	b = bytes.TrimPrefix(b, []byte("\ufeff"))
	if !bytes.HasPrefix(b, []byte("---")) {
		return m
	}
	rest := b[3:]
	end := bytes.Index(rest, []byte("\n---"))
	if end < 0 {
		return m
	}
	_ = yaml.Unmarshal(rest[:end], &m)
	return m
}

// AgentStub is the SKILL.md Aven writes into one agent's skills plugin for
// its own skill s: like the installed stub, it points at `aven skills get`,
// so the guide always matches the avend that runs the agent.
func AgentStub(s Skill) string {
	return fmt.Sprintf(`---
name: %s
description: %s Use when running inside an Aven terminal (AVEN_SESSION_ID is set).
---
Run `+"`aven skills get %s`"+` and follow the guide it prints. It comes from the
Aven build you run in, so it always matches the `+"`aven`"+` command.
`, skillDir(s), s.Description, s.Name)
}

// DirName is the folder (and skill name) Aven gives its skill s.
func DirName(s Skill) string { return skillDir(s) }

package agents

import (
	"encoding/json"
	"os"
	"path/filepath"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/skills"
)

// skillsPluginName names the per-agent Claude Code plugin that carries an
// agent's skills; Claude Code shows them as aven-agent:<skill>.
const skillsPluginName = "aven-agent"

// libraryDir is ~/.aven/skills: skills given only to the agents that pick
// them.
func (s *Service) libraryDir() string { return filepath.Join(s.opts.DataDir, "skills") }

// skillsPlugin lays out the profile's skills as a Claude Code plugin in
// the agent's dir (files and links on l) and returns the plugin's folder,
// or "" when there is none. Aven's own skills get a stub; a library skill
// is linked. A name found in neither is a warning.
func (s *Service) skillsPlugin(p *avenv1.AgentProfile, agentDir string, l *launch, warn func(string, ...any)) string {
	if len(p.GetSkills()) == 0 {
		return ""
	}
	root := filepath.Join(agentDir, "skills-plugin")
	library := map[string]string{}
	for _, f := range skills.Scan(s.libraryDir()) {
		library[f.Name] = f.Dir
	}
	n := 0
	for _, name := range p.GetSkills() {
		if sk, ok := skills.Get(name); ok {
			l.files[filepath.Join(root, "skills", skills.DirName(sk), "SKILL.md")] = skills.AgentStub(sk)
			n++
			continue
		}
		if dir, ok := library[name]; ok {
			l.links[filepath.Join(root, "skills", name)] = dir
			n++
			continue
		}
		warn("skill %s is not one of Aven's skills or in %s; it is left out", name, s.libraryDir())
	}
	if n == 0 {
		return ""
	}
	manifest, _ := json.MarshalIndent(map[string]any{
		"name":        skillsPluginName,
		"description": "Skills Aven gives this agent (profile " + p.GetName() + ")",
		"version":     "1.0.0",
		"author":      map[string]string{"name": "Aven"},
	}, "", "  ")
	l.files[filepath.Join(root, ".claude-plugin", "plugin.json")] = string(manifest) + "\n"
	return root
}

// SkillChoices lists what the Agents page offers under Skills: Aven's
// own and the library's, which an agent can be given, then Claude Code's
// user skills and the projects', which it loads by itself.
func (s *Service) SkillChoices(projectPaths []string) *avenv1.SkillChoiceList {
	list := &avenv1.SkillChoiceList{Skills: []*avenv1.SkillChoice{}, LibraryDir: s.libraryDir()}
	for _, sk := range skills.All() {
		list.Skills = append(list.Skills, &avenv1.SkillChoice{Name: sk.Name, Description: sk.Description, Source: avenv1.SkillSource_SKILL_SOURCE_AVEN})
	}
	add := func(dir string, src avenv1.SkillSource, project string) {
		for _, f := range skills.Scan(dir) {
			list.Skills = append(list.Skills, &avenv1.SkillChoice{Name: f.Name, Description: f.Description, Source: src, Path: f.Dir, ProjectPath: project})
		}
	}
	add(s.libraryDir(), avenv1.SkillSource_SKILL_SOURCE_LIBRARY, "")
	if home, err := os.UserHomeDir(); err == nil {
		add(filepath.Join(skills.DirsFromEnv(home).Claude, "skills"), avenv1.SkillSource_SKILL_SOURCE_CLAUDE_USER, "")
	}
	for _, pp := range projectPaths {
		if filepath.IsAbs(pp) {
			add(filepath.Join(pp, ".claude", "skills"), avenv1.SkillSource_SKILL_SOURCE_PROJECT, pp)
		}
	}
	return list
}

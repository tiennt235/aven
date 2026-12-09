// Package obsidianskills embeds the text-only Agent Skills vendored from
// obsidianmd/obsidian-skills (MIT, see LICENSE and README.md):
// obsidian-markdown, obsidian-bases and json-canvas. Refresh them with
// scripts/update-obsidian-skills.sh; nothing is fetched at runtime.
package obsidianskills

import (
	"embed"
	"io/fs"
	"os"
	"path/filepath"
)

//go:embed LICENSE README.md skills
var files embed.FS

// Names are the vendored skills, in the order distill offers them.
var Names = []string{"obsidian-markdown", "obsidian-bases", "json-canvas"}

// FS is the skills tree: skills/<name>/SKILL.md and skills/<name>/references/.
func FS() fs.FS { return files }

// WriteProjectSkills copies every skill to dir/.claude/skills/<name>/, the
// layout Claude Code loads project skills from, with the license beside them.
func WriteProjectSkills(dir string) error {
	root := filepath.Join(dir, ".claude", "skills")
	err := fs.WalkDir(files, "skills", func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel("skills", filepath.FromSlash(p))
		target := filepath.Join(root, rel)
		if d.IsDir() {
			return os.MkdirAll(target, 0o755)
		}
		data, err := files.ReadFile(p)
		if err != nil {
			return err
		}
		return os.WriteFile(target, data, 0o644)
	})
	if err != nil {
		return err
	}
	lic, err := files.ReadFile("LICENSE")
	if err != nil {
		return err
	}
	return os.WriteFile(filepath.Join(root, "OBSIDIAN-SKILLS-LICENSE"), lic, 0o644)
}

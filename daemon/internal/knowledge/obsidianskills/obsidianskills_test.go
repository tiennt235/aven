package obsidianskills

import (
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestEmbedded(t *testing.T) {
	for _, n := range Names {
		data, err := fs.ReadFile(FS(), "skills/"+n+"/SKILL.md")
		if err != nil {
			t.Fatal(err)
		}
		if !strings.HasPrefix(string(data), "---\nname: "+n+"\n") {
			t.Errorf("%s: SKILL.md has no name frontmatter", n)
		}
	}
	readme, _ := fs.ReadFile(FS(), "README.md")
	lic, _ := fs.ReadFile(FS(), "LICENSE")
	if !strings.Contains(string(readme), "Upstream commit: `") || !strings.Contains(string(lic), "MIT License") {
		t.Error("README must name the upstream commit and LICENSE must be the MIT license")
	}
	// Only the text skills are vendored.
	entries, _ := fs.ReadDir(FS(), "skills")
	if len(entries) != len(Names) {
		t.Errorf("skills/ has %d entries, want %d", len(entries), len(Names))
	}
}

func TestWriteProjectSkills(t *testing.T) {
	dir := t.TempDir()
	if err := WriteProjectSkills(dir); err != nil {
		t.Fatal(err)
	}
	for _, p := range []string{
		"obsidian-markdown/SKILL.md",
		"obsidian-markdown/references/PROPERTIES.md",
		"obsidian-markdown/references/CALLOUTS.md",
		"obsidian-markdown/references/EMBEDS.md",
		"obsidian-bases/SKILL.md",
		"obsidian-bases/references/FUNCTIONS_REFERENCE.md",
		"json-canvas/SKILL.md",
		"json-canvas/references/EXAMPLES.md",
		"OBSIDIAN-SKILLS-LICENSE",
	} {
		if _, err := os.Stat(filepath.Join(dir, ".claude", "skills", filepath.FromSlash(p))); err != nil {
			t.Errorf("missing %s: %v", p, err)
		}
	}
}

package knowledge

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// maxNoteBytes bounds how much of a note is read for its title and tags.
const maxNoteBytes = 256 << 10

// vaultIndex lists every markdown note of the vault at root, skipping
// .obsidian, .git, .trash and other dot folders.
func vaultIndex(root string) ([]*avenv1.VaultNote, error) {
	var notes []*avenv1.VaultNote
	err := filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if p == root {
				return err
			}
			return nil // unreadable entry: skip it
		}
		if d.IsDir() {
			if p != root && strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.EqualFold(filepath.Ext(d.Name()), ".md") || !d.Type().IsRegular() {
			return nil
		}
		rel, _ := filepath.Rel(root, p)
		n := &avenv1.VaultNote{Path: filepath.ToSlash(rel)}
		data, err := readHead(p)
		if err == nil {
			n.Title, n.Tags = parseNote(string(data))
		}
		if n.Title == "" {
			n.Title = strings.TrimSuffix(d.Name(), filepath.Ext(d.Name()))
		}
		notes = append(notes, n)
		return nil
	})
	return notes, err
}

func readHead(p string) ([]byte, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	buf := make([]byte, maxNoteBytes)
	n, _ := f.Read(buf)
	return buf[:n], nil
}

var (
	inlineTagRe = regexp.MustCompile(`(?:^|\s)#([\p{L}_][\p{L}\p{N}_/-]*)`)
	headingRe   = regexp.MustCompile(`^#\s+(.+?)\s*#*\s*$`)
)

// parseNote returns a note's title (frontmatter title, else first "# "
// heading) and tags (frontmatter tags plus inline #tags outside code).
func parseNote(md string) (string, []string) {
	md = strings.ReplaceAll(md, "\r\n", "\n")
	fm, body := splitFrontmatter(md)
	title := scalar(fm["title"])
	var tags []string
	seen := map[string]bool{}
	add := func(t string) {
		t = strings.TrimPrefix(strings.TrimSpace(t), "#")
		if t != "" && !seen[t] {
			seen[t] = true
			tags = append(tags, t)
		}
	}
	for _, t := range listValue(fm["tags"]) {
		add(t)
	}
	inFence := false
	for _, line := range strings.Split(body, "\n") {
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if m := headingRe.FindStringSubmatch(trimmed); m != nil {
			if title == "" {
				title = m[1]
			}
			continue
		}
		for _, m := range inlineTagRe.FindAllStringSubmatch(stripInlineCode(line), -1) {
			add(m[1])
		}
	}
	sort.Strings(tags)
	return title, tags
}

func stripInlineCode(line string) string {
	parts := strings.Split(line, "`")
	var b strings.Builder
	for i, p := range parts {
		if i%2 == 0 {
			b.WriteString(p)
			b.WriteByte(' ')
		}
	}
	return b.String()
}

// splitFrontmatter parses a leading "---" YAML block just enough for flat
// keys: "key: value", "key: [a, b]" and "key:" followed by "- item" lines.
// Values are returned raw (list items joined by newlines).
func splitFrontmatter(md string) (map[string]string, string) {
	fm := map[string]string{}
	if !strings.HasPrefix(md, "---\n") {
		return fm, md
	}
	rest := md[4:]
	end := strings.Index(rest, "\n---")
	if end < 0 {
		return fm, md
	}
	block, body := rest[:end], rest[end+4:]
	if i := strings.IndexByte(body, '\n'); i >= 0 {
		body = body[i+1:]
	} else {
		body = ""
	}
	var key string
	for _, line := range strings.Split(block, "\n") {
		if t := strings.TrimSpace(line); strings.HasPrefix(t, "- ") && key != "" {
			fm[key] += "\n" + strings.TrimSpace(t[2:])
			continue
		}
		k, v, ok := strings.Cut(line, ":")
		if !ok || strings.HasPrefix(line, " ") {
			continue
		}
		key = strings.TrimSpace(k)
		fm[key] = strings.TrimSpace(v)
	}
	return fm, body
}

func scalar(v string) string {
	v = strings.TrimSpace(v)
	if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
		v = v[1 : len(v)-1]
	}
	return v
}

// listValue reads a YAML list ([a, b] or "- a" lines) or a comma/space
// separated string.
func listValue(v string) []string {
	v = strings.TrimSpace(v)
	if v == "" {
		return nil
	}
	v = strings.TrimSuffix(strings.TrimPrefix(v, "["), "]")
	var out []string
	for _, f := range strings.FieldsFunc(v, func(r rune) bool { return r == ',' || r == '\n' || r == ' ' }) {
		if f = scalar(f); f != "" {
			out = append(out, f)
		}
	}
	return out
}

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
	err := walkNotes(root, func(rel string, m noteMeta) {
		notes = append(notes, &avenv1.VaultNote{Path: rel, Title: m.title, Tags: m.tags})
	})
	return notes, err
}

// walkNotes calls fn for every markdown note under root (dot folders
// skipped) with its slash path and what parseMeta found in its first
// maxNoteBytes; the title falls back to the file name.
func walkNotes(root string, fn func(rel string, m noteMeta)) error {
	return filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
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
		var m noteMeta
		if data, err := readHead(p); err == nil {
			m = parseMeta(string(data))
		}
		if m.title == "" {
			m.title = strings.TrimSuffix(d.Name(), filepath.Ext(d.Name()))
		}
		fn(filepath.ToSlash(rel), m)
		return nil
	})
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
	// [[target]], [[target|alias]], [[target#heading]], ![[embed]].
	wikilinkRe = regexp.MustCompile(`\[\[([^\[\]\n]+?)\]\]`)
)

// noteMeta is what the graph and index read from a note.
type noteMeta struct {
	title   string
	tags    []string
	aliases []string
	// Frontmatter keys distill writes.
	source, project, kind string
	// Wikilink and embed targets as written, without alias or heading, in
	// order; duplicates kept.
	links []string
}

// parseNote returns a note's title (frontmatter title, else first "# "
// heading) and tags (frontmatter tags plus inline #tags outside code).
func parseNote(md string) (string, []string) {
	m := parseMeta(md)
	return m.title, m.tags
}

// parseMeta reads a note's frontmatter, title, tags and wikilinks (in
// properties and the body); tags and links inside fenced code blocks and
// inline code are ignored.
func parseMeta(md string) noteMeta {
	md = strings.ReplaceAll(md, "\r\n", "\n")
	fm, body := splitFrontmatter(md)
	m := noteMeta{
		title:   scalar(fm["title"]),
		aliases: listItems(fm["aliases"]),
		source:  scalar(fm["source"]),
		project: scalar(fm["project"]),
		kind:    scalar(fm["kind"]),
	}
	m.aliases = append(m.aliases, listItems(fm["alias"])...)
	seen := map[string]bool{}
	add := func(t string) {
		t = strings.TrimPrefix(strings.TrimSpace(t), "#")
		if t != "" && !seen[t] {
			seen[t] = true
			m.tags = append(m.tags, t)
		}
	}
	for _, t := range listValue(fm["tags"]) {
		add(t)
	}
	// Wikilinks in properties (sources: ["[[...]]"], related: "[[...]]")
	// are links in Obsidian's graph too.
	for _, l := range wikilinkRe.FindAllStringSubmatch(md[:len(md)-len(body)], -1) {
		if t := linkTarget(l[1]); t != "" {
			m.links = append(m.links, t)
		}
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
		code := stripInlineCode(line)
		for _, l := range wikilinkRe.FindAllStringSubmatch(code, -1) {
			if t := linkTarget(l[1]); t != "" {
				m.links = append(m.links, t)
			}
		}
		if h := headingRe.FindStringSubmatch(trimmed); h != nil {
			if m.title == "" {
				m.title = h[1]
			}
			continue
		}
		for _, t := range inlineTagRe.FindAllStringSubmatch(code, -1) {
			add(t[1])
		}
	}
	sort.Strings(m.tags)
	return m
}

// linkTarget drops a wikilink's alias ("|", or "\|" inside a table) and
// heading or block part ("#"); "" for a link to a heading of the same note.
func linkTarget(inner string) string {
	if i := strings.IndexByte(inner, '|'); i >= 0 {
		inner = strings.TrimSuffix(inner[:i], "\\")
	}
	if i := strings.IndexByte(inner, '#'); i >= 0 {
		inner = inner[:i]
	}
	return strings.TrimSpace(inner)
}

// stripInlineCode blanks code spans: a run of n backticks up to the next
// run of exactly n (CommonMark); an unclosed run is literal text.
func stripInlineCode(line string) string {
	var b strings.Builder
	for i := 0; i < len(line); {
		if line[i] != '`' {
			b.WriteByte(line[i])
			i++
			continue
		}
		n := 0
		for i+n < len(line) && line[i+n] == '`' {
			n++
		}
		end := -1
		for j := i + n; j < len(line); {
			if line[j] != '`' {
				j++
				continue
			}
			m := 0
			for j+m < len(line) && line[j+m] == '`' {
				m++
			}
			if m == n {
				end = j + m
				break
			}
			j += m
		}
		if end < 0 {
			b.WriteString(line[i : i+n])
			i += n
			continue
		}
		b.WriteByte(' ')
		i = end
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

// listItems reads a YAML list ([a, b] or "- a" lines) or a comma
// separated string, keeping spaces inside items ("aliases: [Retry budget]").
func listItems(v string) []string {
	v = strings.TrimSpace(v)
	if v == "" {
		return nil
	}
	v = strings.TrimSuffix(strings.TrimPrefix(v, "["), "]")
	var out []string
	for _, f := range strings.FieldsFunc(v, func(r rune) bool { return r == ',' || r == '\n' }) {
		if f = scalar(strings.TrimSpace(f)); f != "" {
			out = append(out, f)
		}
	}
	return out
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

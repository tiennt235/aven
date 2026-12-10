package knowledge

import (
	"context"
	"fmt"
	"io/fs"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"
	"unicode"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"gopkg.in/yaml.v3"
)

// Lint checks draft notes before review against the obsidian-markdown
// skill: frontmatter that parses as YAML with the keys distill asks for
// and Obsidian property types, tags Obsidian accepts, wikilinks that
// resolve the way Obsidian resolves them (path or file name, not title or
// alias), callout syntax and embeds of files that exist. Each finding says
// whether fixed_markdown fixes it; only fixes that keep the meaning are
// offered (tag and list normalisation, a dangling link made plain text,
// a title link rewritten to the file name).

// LintNotes lints notes against the vault and each other.
func (s *Service) LintNotes(ctx context.Context, req *avenv1.LintNotesRequest) (*avenv1.LintNotesResult, error) {
	v, err := s.vault(ctx, req.GetVaultId())
	if err != nil {
		return nil, err
	}
	notes := make([]*avenv1.DraftNote, len(req.GetNotes()))
	for i, n := range req.GetNotes() {
		notes[i] = &avenv1.DraftNote{Path: n.GetPath(), Markdown: n.GetMarkdown(), AppendToExisting: n.GetAppendToExisting()}
	}
	if err := lintDraft(v.Path, v.InboxFolder, notes); err != nil {
		return nil, err
	}
	return &avenv1.LintNotesResult{Notes: notes}, nil
}

// requiredKeys are the frontmatter keys the distill prompt asks for.
var requiredKeys = []string{"title", "tags", "source", "project", "kind", "reason", "created"}

// noteKinds are the kind values the distill prompt allows.
var noteKinds = map[string]bool{"decision": true, "pattern": true, "debugging": true, "convention": true, "detail": true}

// calloutTypes are Obsidian's built-in callout types and aliases.
var calloutTypes = map[string]bool{}

func init() {
	for _, t := range strings.Fields(`note abstract summary tldr info todo tip hint important success check done
		question help faq warning caution attention failure fail missing danger error bug example quote cite`) {
		calloutTypes[t] = true
	}
}

var (
	dateRe     = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	tagCharsRe = regexp.MustCompile(`^[\p{L}\p{N}_/-]+$`)
	digitsRe   = regexp.MustCompile(`^[\p{N}/]+$`)
	// An embed or link: "!" (embed) and the inner text.
	linkRe = regexp.MustCompile(`(!?)\[\[([^\[\]\n]+?)\]\]`)
	// "> [!type]+ Title"; type is everything between "[!" and "]".
	calloutRe = regexp.MustCompile(`^(\s*(?:>\s*)+)\[!([^\]\n]*)\]([+-]?)(.*)$`)
	// A callout header without the quote marker.
	bareCalloutRe = regexp.MustCompile(`^\[![A-Za-z][\w-]*\][+-]?(\s|$)`)
	calloutTypeRe = regexp.MustCompile(`^[A-Za-z][\w-]*$`)
	// [text](relative/path.md): a vault note linked the Markdown way.
	mdLinkRe = regexp.MustCompile(`(!?)\[([^\]\n]+)\]\(([^)\s]+?\.md)(#[^)\s]*)?\)`)
)

// lintDraft fills lint and fixed_markdown of each note. Paths are
// sanitised the way save_notes will write them, so draft notes can link
// to each other.
func lintDraft(root, inbox string, notes []*avenv1.DraftNote) error {
	ix, err := newLintIndex(root)
	if err != nil {
		return err
	}
	paths := make([]string, len(notes))
	for i, n := range notes {
		paths[i] = sanitizePath(inbox, n.Path, n.Markdown)
		if n.AppendToExisting {
			continue // already in the vault under that path
		}
		m := parseMeta(n.Markdown)
		if m.title == "" {
			m.title = strings.TrimSuffix(path.Base(paths[i]), ".md")
		}
		ix.addNote(paths[i], m)
	}
	ix.build()
	for i, n := range notes {
		n.Lint, n.FixedMarkdown = lintNote(n.Markdown, n.AppendToExisting, paths[i], ix)
	}
	return nil
}

// lintIndex is what links and embeds may point at.
type lintIndex struct {
	notes []*avenv1.GraphNote
	metas []noteMeta
	r     *linkResolver
	// Every vault file, lower case, by path and by base name.
	files map[string]bool
	// Titles and aliases plain text may mention, longest first (built on
	// first use).
	mentions      []mention
	mentionsBuilt bool
}

func newLintIndex(root string) (*lintIndex, error) {
	ix := &lintIndex{files: map[string]bool{}}
	err := walkNotes(root, ix.addNote)
	if err != nil {
		return nil, err
	}
	err = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return nil
		}
		if d.IsDir() {
			if p != root && strings.HasPrefix(d.Name(), ".") {
				return filepath.SkipDir
			}
			return nil
		}
		rel, _ := filepath.Rel(root, p)
		rel = strings.ToLower(filepath.ToSlash(rel))
		ix.files[rel] = true
		ix.files[path.Base(rel)] = true
		return nil
	})
	return ix, err
}

func (ix *lintIndex) addNote(rel string, m noteMeta) {
	ix.notes = append(ix.notes, &avenv1.GraphNote{Path: rel, Title: m.title})
	ix.metas = append(ix.metas, m)
	ix.files[strings.ToLower(rel)] = true
	ix.files[strings.ToLower(path.Base(rel))] = true
}

func (ix *lintIndex) build() { ix.r = newLinkResolver(ix.notes, ix.metas) }

// fileExists: an embed target by vault path or file name, as Obsidian
// finds attachments.
func (ix *lintIndex) fileExists(target string) bool {
	t := strings.ToLower(strings.TrimPrefix(path.Clean("/"+strings.TrimSpace(target)), "/"))
	return ix.files[t] || ix.files[path.Base(t)]
}

type issues struct{ list []*avenv1.LintIssue }

func (is *issues) add(code string, line int, fixable bool, format string, args ...any) {
	is.list = append(is.list, &avenv1.LintIssue{Code: code, Message: fmt.Sprintf(format, args...), Line: uint32(line), Fixable: fixable})
}

// lintNote returns the findings for one note and, when any is fixable,
// the note with those fixes applied.
func lintNote(md string, appendMode bool, from string, ix *lintIndex) ([]*avenv1.LintIssue, string) {
	md = strings.ReplaceAll(md, "\r\n", "\n")
	lines := strings.Split(md, "\n")
	var is issues
	body := 0 // first body line index
	fmEnd := -1
	if len(lines) > 0 && lines[0] == "---" {
		for i := 1; i < len(lines); i++ {
			if strings.TrimRight(lines[i], " ") == "---" {
				fmEnd = i
				break
			}
		}
	}
	var newFM []string // replacement frontmatter lines, nil when unchanged
	switch {
	case fmEnd > 0:
		body = fmEnd + 1
		if !appendMode {
			newFM = lintFrontmatter(lines[1:fmEnd], &is)
		}
	case !appendMode:
		is.add("frontmatter", 1, false, "No YAML frontmatter: a new note needs %s.", strings.Join(requiredKeys, ", "))
	}

	inFence := false
	changed := false
	for i := body; i < len(lines); i++ {
		line := lines[i]
		trimmed := strings.TrimSpace(line)
		if strings.HasPrefix(trimmed, "```") || strings.HasPrefix(trimmed, "~~~") {
			inFence = !inFence
			continue
		}
		if inFence {
			continue
		}
		if fixed, ok := lintBodyLine(line, i+1, from, ix, &is); ok {
			lines[i] = fixed
			changed = true
		}
	}
	if linkMentions(lines, body, from, ix, &is) {
		changed = true
	}

	fixable := false
	for _, x := range is.list {
		fixable = fixable || x.Fixable
	}
	if !fixable {
		return is.list, ""
	}
	if newFM != nil {
		lines = append(append([]string{"---"}, newFM...), lines[fmEnd:]...)
		changed = true
	}
	if !changed {
		return is.list, ""
	}
	return is.list, strings.Join(lines, "\n")
}

// lintFrontmatter checks the YAML block and returns the fixed block lines
// when a fix applies.
func lintFrontmatter(block []string, is *issues) []string {
	var doc yaml.Node
	if err := yaml.Unmarshal([]byte(strings.Join(block, "\n")), &doc); err != nil {
		is.add("frontmatter", 1, false, "Frontmatter is not valid YAML: %s.", strings.TrimPrefix(err.Error(), "yaml: "))
		return nil
	}
	if len(doc.Content) == 0 || doc.Content[0].Kind != yaml.MappingNode {
		is.add("frontmatter", 1, false, "Frontmatter must be key: value pairs.")
		return nil
	}
	m := doc.Content[0]
	line := func(n *yaml.Node) int { return n.Line + 1 } // +1 for the opening ---
	keys := map[string]*yaml.Node{}
	keyNodes := map[string]*yaml.Node{}
	for i := 0; i+1 < len(m.Content); i += 2 {
		keys[m.Content[i].Value] = m.Content[i+1]
		keyNodes[m.Content[i].Value] = m.Content[i]
	}
	var missing []string
	for _, k := range requiredKeys {
		if keys[k] == nil {
			missing = append(missing, k)
		}
	}
	if len(missing) > 0 {
		is.add("property", 1, false, "Missing frontmatter %s: %s.", plural(len(missing), "key", "keys"), strings.Join(missing, ", "))
	}
	fixed := false
	for i := 0; i+1 < len(m.Content); i += 2 {
		k, v := m.Content[i].Value, m.Content[i+1]
		if v.Kind == yaml.MappingNode || (v.Kind == yaml.SequenceNode && hasKind(v, yaml.MappingNode, yaml.SequenceNode)) {
			is.add("property", line(m.Content[i]), false, "%s is a nested object; Obsidian properties are text, numbers, dates or flat lists.", k)
		}
	}
	if v := keys["title"]; v != nil && v.Kind != yaml.ScalarNode {
		is.add("property", line(keyNodes["title"]), false, "title must be text.")
	}
	if v := keys["kind"]; v != nil && v.Kind == yaml.ScalarNode && v.Value != "" && !noteKinds[strings.ToLower(v.Value)] {
		is.add("property", line(keyNodes["kind"]), false, "kind %q is not one of decision, pattern, debugging, convention, detail.", v.Value)
	}
	if v := keys["created"]; v != nil && v.Kind == yaml.ScalarNode && !dateRe.MatchString(v.Value) {
		if d, ok := parseLooseDate(v.Value); ok {
			is.add("property", line(v), true, "created %q is not a date; Obsidian dates are YYYY-MM-DD (fix: %s).", v.Value, d)
			v.Value, v.Tag, v.Style = d, "", 0
			fixed = true
		} else {
			is.add("property", line(v), false, "created %q is not a date; Obsidian dates are YYYY-MM-DD.", v.Value)
		}
	}
	for _, k := range []string{"tags", "aliases"} {
		v := keys[k]
		if v == nil {
			continue
		}
		if v.Kind == yaml.ScalarNode {
			if v.Value == "" && v.Tag == "!!null" {
				continue
			}
			is.add("property", line(v), true, "%s is a single value; Obsidian expects a list.", k)
			items := []string{v.Value}
			if k == "tags" {
				items = strings.FieldsFunc(v.Value, func(r rune) bool { return r == ',' || unicode.IsSpace(r) })
			} else if strings.Contains(v.Value, ",") {
				items = strings.Split(v.Value, ",")
			}
			*v = yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq", Style: yaml.FlowStyle}
			for _, it := range items {
				if it = strings.TrimSpace(it); it != "" {
					v.Content = append(v.Content, &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: it})
				}
			}
			fixed = true
		}
		if k != "tags" || v.Kind != yaml.SequenceNode {
			continue
		}
		for _, t := range v.Content {
			if t.Kind != yaml.ScalarNode {
				continue
			}
			norm := normalizeTag(t.Value)
			switch {
			case norm == "" || !tagCharsRe.MatchString(norm):
				is.add("tag", line(t), false, "Tag %q has characters Obsidian tags can't hold (letters, numbers, _, -, / only).", t.Value)
			case digitsRe.MatchString(norm):
				is.add("tag", line(t), false, "Tag %q needs at least one non-numerical character.", t.Value)
			case norm != t.Value:
				is.add("tag", line(t), true, "Tags have no # or spaces: %q → %q.", t.Value, norm)
				t.Value, t.Style = norm, 0
				fixed = true
			}
		}
	}
	if !fixed {
		return nil
	}
	var b strings.Builder
	enc := yaml.NewEncoder(&b)
	enc.SetIndent(2)
	if err := enc.Encode(m); err != nil {
		return nil
	}
	return strings.Split(strings.TrimRight(b.String(), "\n"), "\n")
}

func hasKind(n *yaml.Node, kinds ...yaml.Kind) bool {
	for _, c := range n.Content {
		for _, k := range kinds {
			if c.Kind == k {
				return true
			}
		}
	}
	return false
}

// normalizeTag strips "#" and turns runs of spaces into "-".
func normalizeTag(t string) string {
	t = strings.TrimLeft(strings.TrimSpace(t), "#")
	return strings.Join(strings.Fields(t), "-")
}

// parseLooseDate reads common date and date-time spellings as YYYY-MM-DD.
func parseLooseDate(s string) (string, bool) {
	s = strings.TrimSpace(s)
	for _, layout := range []string{time.RFC3339, "2006-01-02T15:04:05", "2006-01-02T15:04", "2006-01-02 15:04:05", "2006-01-02 15:04", "2006/01/02", "2006.01.02", "January 2, 2006", "Jan 2, 2006", "2 January 2006"} {
		if t, err := time.Parse(layout, s); err == nil {
			return t.Format("2006-01-02"), true
		}
	}
	return "", false
}

// lintBodyLine checks links, embeds and callouts on one body line and
// returns the line with fixes applied when any fix changed it.
func lintBodyLine(line string, n int, from string, ix *lintIndex, is *issues) (string, bool) {
	out := line
	if bareCalloutRe.MatchString(line) {
		is.add("callout", n, true, "A callout header needs the quote marker: \"> %s\".", strings.TrimSpace(line))
		out = "> " + line
	}
	if m := calloutRe.FindStringSubmatch(out); m != nil {
		typ := strings.TrimSpace(m[2])
		switch {
		case typ != m[2] && typ != "":
			is.add("callout", n, true, "Callout type %q has spaces inside the brackets; write [!%s].", m[2], typ)
			out = m[1] + "[!" + typ + "]" + m[3] + m[4]
		case typ == "" || !calloutTypeRe.MatchString(typ):
			is.add("callout", n, false, "Callout type %q is not a word; Obsidian renders [!%s] as plain text.", m[2], m[2])
		}
		if typ != "" && !calloutTypes[strings.ToLower(typ)] && calloutTypeRe.MatchString(typ) {
			is.add("callout", n, false, "Callout type %q is not built in; Obsidian shows it as a note unless a CSS snippet defines it.", typ)
		}
	}

	code := stripInlineCodeKeep(out)
	var b strings.Builder
	last := 0
	for _, loc := range linkRe.FindAllStringSubmatchIndex(code, -1) {
		whole := out[loc[0]:loc[1]]
		embed := loc[3] > loc[2]
		inner := out[loc[4]:loc[5]]
		repl, fixable, msg := lintLink(embed, inner, from, ix)
		if msg == "" {
			continue
		}
		is.add(map[bool]string{true: "embed", false: "link"}[embed], n, fixable, "%s", msg)
		if fixable && repl != whole {
			b.WriteString(out[last:loc[0]])
			b.WriteString(repl)
			last = loc[1]
		}
	}
	for _, loc := range mdLinkRe.FindAllStringSubmatchIndex(code, -1) {
		if loc[3] > loc[2] || loc[0] < last {
			continue // an image, or inside a rewritten span
		}
		text, target := out[loc[4]:loc[5]], out[loc[6]:loc[7]]
		if strings.Contains(target, "://") {
			continue
		}
		sub := ""
		if loc[8] >= 0 {
			sub = out[loc[8]:loc[9]]
		}
		t := strings.ReplaceAll(target, "%20", " ")
		if p, ok := ix.r.resolveName(t, from); ok {
			name := linkName(p, ix)
			is.add("link", n, true, "Vault notes take wikilinks, which follow renames: [%s](%s) → [[%s|%s]].", text, target, name, text)
			b.WriteString(out[last:loc[0]])
			b.WriteString("[[" + name + sub + "|" + text + "]]")
			last = loc[1]
		}
	}
	if last == 0 {
		return out, out != line
	}
	b.WriteString(out[last:])
	return b.String(), true
}

// lintLink checks one [[inner]] or ![[inner]] and returns the
// replacement, whether it is a safe fix, and the finding ("" when fine).
func lintLink(embed bool, inner, from string, ix *lintIndex) (string, bool, string) {
	target := linkTarget(inner)
	if target == "" {
		return "", false, "" // a heading of the same note
	}
	sep := "|"
	alias := ""
	if i := strings.IndexByte(inner, '|'); i >= 0 {
		alias = inner[i+1:]
		if strings.HasSuffix(inner[:i], "\\") {
			sep = "\\|"
		}
	}
	sub := "" // #heading or #^block
	if before, _, _ := strings.Cut(inner, "|"); strings.Contains(before, "#") {
		sub = strings.TrimSuffix(before[strings.IndexByte(before, '#'):], "\\")
	}
	ext := strings.ToLower(path.Ext(target))
	if embed && ext != "" && ext != ".md" {
		if ix.fileExists(target) {
			return "", false, ""
		}
		return "", false, fmt.Sprintf("![[%s]] embeds %s, which is not in the vault.", inner, target)
	}
	if _, ok := ix.r.resolveName(target, from); ok {
		return "", false, ""
	}
	if p, ok := ix.r.resolve(target, from); ok {
		name := linkName(p, ix)
		display := alias
		if display == "" {
			display = target
		}
		bang := map[bool]string{true: "!", false: ""}[embed]
		repl := bang + "[[" + name + sub + sep + display + "]]"
		return repl, true, fmt.Sprintf("Obsidian links by file name, not title or alias: [[%s]] → %s.", target, repl)
	}
	if embed {
		return "", false, fmt.Sprintf("![[%s]] embeds a note that is not in the vault or this draft.", inner)
	}
	text := alias
	if text == "" {
		text = target
	}
	return text, true, fmt.Sprintf("No note [[%s]] in the vault or this draft; the fix leaves plain text.", target)
}

// linkName is the shortest link text that resolves to p: its file name,
// or its path when another note shares the name.
func linkName(p string, ix *lintIndex) string {
	name := strings.TrimSuffix(path.Base(p), path.Ext(p))
	if q, ok := ix.r.resolveName(name, p); ok && q == p && len(ix.r.byName[strings.ToLower(name)]) == 1 {
		return name
	}
	return stripMd(p)
}

// stripInlineCodeKeep blanks code spans like stripInlineCode but keeps
// byte offsets, so matches index the original line.
func stripInlineCodeKeep(line string) string {
	b := []byte(line)
	for i := 0; i < len(b); {
		if b[i] != '`' {
			i++
			continue
		}
		n := 0
		for i+n < len(b) && b[i+n] == '`' {
			n++
		}
		end := -1
		for j := i + n; j < len(b); {
			if b[j] != '`' {
				j++
				continue
			}
			m := 0
			for j+m < len(b) && b[j+m] == '`' {
				m++
			}
			if m == n {
				end = j + m
				break
			}
			j += m
		}
		if end < 0 {
			i += n
			continue
		}
		for k := i; k < end; k++ {
			b[k] = ' '
		}
		i = end
	}
	return string(b)
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

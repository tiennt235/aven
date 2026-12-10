package knowledge

import (
	"fmt"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"strings"
	"unicode"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Kept sources: with "Keep distill sources" on, save_notes writes the
// material a distill read to Sources/<date> <short title>.md and gives every
// note of that distill a sources: ["[[<file name>]]"] property, so the notes
// stay checkable against what they came from and connect through it in the
// graph.

// maxSourceBytes caps a kept source's body; the rest is cut with a note.
const maxSourceBytes = 200 << 10

// maxSourceTitle bounds the short title in a source's file name (runes).
const maxSourceTitle = 60

// sourcePart is one selected source as the Sources/ note shows it.
type sourcePart struct {
	heading string // "claude-code transcript \"Fix the loop\"", "pasted chat", "Web page https://…"
	title   string // a short title for the file name, "" when none
	text    string
	fenced  bool // transcripts and terminal text keep their exact text in a fence
	url     string
}

// keptSource builds the Sources/ note for a distill's parts, at a path not
// taken in the vault at root.
func keptSource(root string, parts []sourcePart, origins []string, project, today string) *avenv1.KeptSource {
	if len(parts) == 0 {
		return nil
	}
	title := ""
	var urls []string
	for _, p := range parts {
		if title == "" {
			title = p.title
		}
		if p.url != "" {
			urls = append(urls, p.url)
		}
	}
	title = shortTitle(title)
	if title == "" {
		title = "Distill"
	}
	var b strings.Builder
	for i, p := range parts {
		if len(parts) > 1 {
			if i > 0 {
				b.WriteString("\n")
			}
			b.WriteString("## " + oneLine(p.heading) + "\n\n")
		}
		text := strings.TrimSpace(strings.ReplaceAll(p.text, "\r\n", "\n"))
		if p.fenced {
			fence := fenceFor(text)
			b.WriteString(fence + "text\n" + text + "\n" + fence + "\n")
		} else {
			b.WriteString(text + "\n")
		}
	}
	ks := &avenv1.KeptSource{
		Title: title, Kind: strings.Join(dedupe(origins), ", "), Project: project, Created: today,
		Url: strings.Join(urls, " "), Body: b.String(),
	}
	capSource(ks)
	ks.Path = freeSourcePath(root, today+" "+title, "")
	return ks
}

// capSource cuts the body at maxSourceBytes (on a rune boundary), closing
// an open fence, and says what was left out.
func capSource(ks *avenv1.KeptSource) {
	if len(ks.Body) <= maxSourceBytes {
		return
	}
	cut := maxSourceBytes
	for cut > 0 && !utf8.RuneStart(ks.Body[cut]) {
		cut--
	}
	left := len(ks.Body) - cut
	body := ks.Body[:cut]
	if fence, open := openFence(body); open {
		body += "\n" + fence
	}
	ks.Body = strings.TrimRight(body, "\n") + fmt.Sprintf("\n\n> [!note] Source cut at %d KB\n> %d KB of the material were left out.\n", maxSourceBytes>>10, (left+1023)>>10)
	ks.Truncated = true
}

// openFence reports whether text ends inside a fenced block, and its fence.
func openFence(text string) (string, bool) {
	fence := ""
	for _, line := range strings.Split(text, "\n") {
		t := strings.TrimSpace(line)
		if fence == "" {
			if strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") {
				n := 0
				for n < len(t) && t[n] == t[0] {
					n++
				}
				fence = t[:n]
			}
		} else if strings.HasPrefix(t, fence) && strings.TrimLeft(t, fence[:1]) == "" {
			fence = ""
		}
	}
	return fence, fence != ""
}

// fenceFor is a backtick fence longer than any backtick run in text.
func fenceFor(text string) string {
	longest, run := 0, 0
	for _, r := range text {
		if r == '`' {
			run++
			longest = max(longest, run)
		} else {
			run = 0
		}
	}
	return strings.Repeat("`", max(3, longest+1))
}

// sourceMarkdown is the Sources/ note: frontmatter, then the body.
func sourceMarkdown(ks *avenv1.KeptSource) string {
	var b strings.Builder
	b.WriteString("---\n")
	fmt.Fprintf(&b, "title: %s\n", yamlString(ks.GetTitle()))
	fmt.Fprintf(&b, "source: %s\n", yamlString(ks.GetKind()))
	fmt.Fprintf(&b, "project: %s\n", yamlString(ks.GetProject()))
	if dateRe.MatchString(ks.GetCreated()) {
		fmt.Fprintf(&b, "created: %s\n", ks.GetCreated())
	}
	if u := strings.TrimSpace(ks.GetUrl()); u != "" {
		fmt.Fprintf(&b, "url: %s\n", yamlString(u))
	}
	b.WriteString("---\n")
	b.WriteString(strings.TrimRight(ks.GetBody(), "\n") + "\n")
	return b.String()
}

// yamlString quotes a scalar unless it is plain text YAML reads back as
// the same string.
func yamlString(s string) string {
	s = oneLine(s)
	if s == "" {
		return `""`
	}
	plain := !strings.ContainsAny(s, ":#{}[],&*!|>'\"%@`") && !strings.HasPrefix(s, "-") && !strings.HasPrefix(s, "?")
	switch strings.ToLower(s) {
	case "true", "false", "yes", "no", "null", "on", "off", "~":
		plain = false
	}
	if plain && s[0] >= '0' && s[0] <= '9' {
		plain = false
	}
	if plain {
		return s
	}
	return `"` + strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(s) + `"`
}

func oneLine(s string) string { return strings.Join(strings.Fields(s), " ") }

// writeSource writes the kept source under Sources/ and returns its vault
// path. The file name comes from ks.path (sanitised, always in Sources/); a
// file already there with the same content is reused (a later save of the
// same distill), one with other content gets a free name.
func writeSource(root string, ks *avenv1.KeptSource) (string, error) {
	capSource(ks)
	content := sourceMarkdown(ks)
	name := strings.TrimSuffix(path.Base(sanitizePath("", path.Base(strings.ReplaceAll(ks.GetPath(), "\\", "/")), "")), ".md")
	if name == "" || name == "Untitled" {
		name = strings.TrimSuffix(path.Base(sanitizePath("", shortTitle(ks.GetCreated()+" "+ks.GetTitle()), "")), ".md")
	}
	rel := freeSourcePath(root, name, content)
	abs := filepath.Join(root, filepath.FromSlash(rel))
	if old, err := os.ReadFile(abs); err == nil && string(old) == content {
		return rel, nil
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return "", err
	}
	return rel, os.WriteFile(abs, []byte(content), 0o644)
}

// freeSourcePath is Sources/<name>.md, or "<name> 2.md" and up when that
// is taken by a file whose content is not content.
func freeSourcePath(root, name, content string) string {
	base := strings.TrimSuffix(sanitizePath("", name, ""), ".md")
	base = strings.ReplaceAll(base, "/", " ")
	for i := 1; ; i++ {
		n := base
		if i > 1 {
			n = fmt.Sprintf("%s %d", base, i)
		}
		rel := sourcesFolder + "/" + n + ".md"
		old, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(rel)))
		if err != nil || (content != "" && string(old) == content) {
			return rel
		}
	}
}

// addSourcesProperty gives a note a sources: ["[[name]]"] property, after
// its other properties. A note that already has sources keeps them.
func addSourcesProperty(md, name string) string {
	prop := `sources: ["[[` + name + `]]"]`
	md = strings.ReplaceAll(md, "\r\n", "\n")
	if !strings.HasPrefix(md, "---\n") {
		return "---\n" + prop + "\n---\n" + md
	}
	end := strings.Index(md[3:], "\n---")
	if end < 0 {
		return "---\n" + prop + "\n---\n" + md
	}
	end += 3
	for _, line := range strings.Split(md[4:end], "\n") {
		if k, _, ok := strings.Cut(line, ":"); ok && strings.TrimSpace(k) == "sources" && !strings.HasPrefix(line, " ") {
			return md
		}
	}
	return md[:end] + "\n" + prop + md[end:]
}

// addSourceLine ends an appended section with "Source: [[name]]", unless
// it links the source already.
func addSourceLine(md, name string) string {
	if strings.Contains(md, "[["+name+"]]") || strings.Contains(md, "[["+name+"|") {
		return md
	}
	return strings.TrimRight(md, "\n") + "\n\nSource: [[" + name + "]]\n"
}

// shortTitle trims a title to maxSourceTitle runes at a word boundary and
// drops characters a file name can't hold.
func shortTitle(s string) string {
	s = oneLine(strings.Map(func(r rune) rune {
		if unicode.IsControl(r) || strings.ContainsRune(`\/:*?"<>|#^[]`, r) {
			return ' '
		}
		return r
	}, s))
	s = strings.Trim(s, ". ")
	if r := []rune(s); len(r) > maxSourceTitle {
		cut := string(r[:maxSourceTitle])
		if i := strings.LastIndexByte(cut, ' '); i > maxSourceTitle/2 {
			cut = cut[:i]
		}
		s = strings.TrimRight(cut, ".,;- ")
	}
	return s
}

// genericLabels are text-source labels that say nothing about the content.
var genericLabels = map[string]bool{"": true, "text": true, "pasted text": true, "pasted chat": true, "paste": true, "import": true, "terminal": true, "terminal selection": true, "terminal output": true}

// textTitle: the label when it names the text, else its first line.
func textTitle(label, text string) string {
	if !genericLabels[strings.ToLower(strings.TrimSpace(label))] {
		return label
	}
	for _, line := range strings.Split(text, "\n") {
		line = strings.TrimSpace(strings.TrimLeft(strings.TrimSpace(line), "#>*-$ "))
		if line != "" && line != "---" {
			return line
		}
	}
	return ""
}

// pageTitle: the page's first heading, else its host and path.
func pageTitle(page, raw string) string {
	for _, line := range strings.Split(page, "\n") {
		if h := headingRe.FindStringSubmatch(strings.TrimSpace(line)); h != nil {
			return h[1]
		}
	}
	if u, err := url.Parse(raw); err == nil {
		return strings.TrimSuffix(u.Host+u.Path, "/")
	}
	return raw
}

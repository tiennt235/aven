package knowledge

import (
	"path"
	"regexp"
	"sort"
	"strings"
	"unicode"
	"unicode/utf8"
)

// Plain mentions: a draft note that names another draft note or a vault
// note by its exact title or alias without linking it gets a safe lint fix
// that links the first mention. Nothing is rewritten without the user
// applying the fix in review.

// minMentionRunes keeps short titles ("Go", "API") from matching words.
const minMentionRunes = 4

// mention is a title or alias that names the note at path. A one-word
// title matches only in its own case ("Spring" the note, not "spring" the
// season); longer ones match in any case.
type mention struct {
	lower, title, path string
	exact              bool
}

var (
	urlRe       = regexp.MustCompile(`https?://\S+`)
	anyMdLinkRe = regexp.MustCompile(`!?\[[^\]\n]*\]\([^)\n]*\)`)
)

// mentionTargets lists every title and alias of linkable notes, longest
// first. Folder notes (README, index) and kept sources are left out: they
// are not ideas a note would name.
func (ix *lintIndex) mentionTargets() []mention {
	if ix.mentionsBuilt {
		return ix.mentions
	}
	ix.mentionsBuilt = true
	seen := map[string]bool{}
	for i, n := range ix.notes {
		if isFolderNote(n.Path) || strings.HasPrefix(strings.ToLower(n.Path), strings.ToLower(sourcesFolder)+"/") {
			continue
		}
		for _, t := range append([]string{n.Title}, ix.metas[i].aliases...) {
			t = strings.TrimSpace(t)
			lower := strings.ToLower(t)
			if utf8.RuneCountInString(t) < minMentionRunes || len(lower) != len(t) || seen[lower+"\x00"+n.Path] {
				continue
			}
			seen[lower+"\x00"+n.Path] = true
			ix.mentions = append(ix.mentions, mention{lower: lower, title: t, path: n.Path, exact: !strings.ContainsAny(t, " -")})
		}
	}
	sort.SliceStable(ix.mentions, func(a, b int) bool { return len(ix.mentions[a].lower) > len(ix.mentions[b].lower) })
	return ix.mentions
}

// linkMentions links the first plain mention of each note the body does
// not link yet, outside code, headings, links and URLs, and reports a
// fixable finding for each. lines[body:] is the body.
func linkMentions(lines []string, body int, from string, ix *lintIndex, is *issues) bool {
	targets := ix.mentionTargets()
	if len(targets) == 0 {
		return false
	}
	// What the note already links, and fenced lines.
	linked := map[string]bool{from: true}
	fenced := make([]bool, len(lines))
	inFence := false
	for i := body; i < len(lines); i++ {
		t := strings.TrimSpace(lines[i])
		if strings.HasPrefix(t, "```") || strings.HasPrefix(t, "~~~") {
			inFence = !inFence
			fenced[i] = true
			continue
		}
		fenced[i] = inFence
		if inFence {
			continue
		}
		for _, m := range linkRe.FindAllStringSubmatch(stripInlineCodeKeep(lines[i]), -1) {
			if p, ok := ix.r.resolve(linkTarget(m[2]), from); ok {
				linked[p] = true
			}
		}
	}
	changed := false
	for i := body; i < len(lines); i++ {
		line := lines[i]
		t := strings.TrimSpace(line)
		if fenced[i] || t == "" || strings.HasPrefix(t, "#") {
			continue
		}
		mask := []byte(strings.ToLower(stripInlineCodeKeep(line)))
		if len(mask) != len(line) {
			continue // lower case changed byte lengths: offsets would not match
		}
		for _, re := range []*regexp.Regexp{linkRe, anyMdLinkRe, urlRe} {
			for _, loc := range re.FindAllIndex(mask, -1) {
				for k := loc[0]; k < loc[1]; k++ {
					mask[k] = 0
				}
			}
		}
		type repl struct {
			start, end int
			text       string
		}
		var repls []repl
		for _, m := range targets {
			if linked[m.path] {
				continue
			}
			want := ""
			if m.exact {
				want = m.title
			}
			at := findWord(mask, line, m.lower, want)
			if at < 0 {
				continue
			}
			end := at + len(m.lower)
			shown := line[at:end]
			name := linkName(m.path, ix)
			sep := "|"
			if strings.HasPrefix(t, "|") {
				sep = "\\|" // inside a table
			}
			link := "[[" + name + "]]"
			if shown != name {
				link = "[[" + name + sep + shown + "]]"
			}
			title := ix.titleOf(m.path)
			is.add("mention", i+1, true, "Link %q: the text names it without a link (fix: %s).", title, link)
			repls = append(repls, repl{at, end, link})
			linked[m.path] = true
			for k := at; k < end; k++ {
				mask[k] = 0
			}
		}
		if len(repls) == 0 {
			continue
		}
		sort.Slice(repls, func(a, b int) bool { return repls[a].start > repls[b].start })
		for _, r := range repls {
			line = line[:r.start] + r.text + line[r.end:]
		}
		lines[i] = line
		changed = true
	}
	return changed
}

// findWord finds needle in hay (both lower case) at word boundaries, not
// over masked (zero) bytes, and when exact is set where line holds exact
// there; -1 when absent.
func findWord(hay []byte, line, needle, exact string) int {
	h := string(hay)
	for off := 0; off < len(h); {
		j := strings.Index(h[off:], needle)
		if j < 0 {
			return -1
		}
		at := off + j
		end := at + len(needle)
		if wordEdge(h, at, end) && !strings.ContainsRune(h[at:end], 0) && (exact == "" || line[at:end] == exact) {
			return at
		}
		off = at + 1
	}
	return -1
}

func wordEdge(h string, at, end int) bool {
	if at > 0 {
		r, _ := utf8.DecodeLastRuneInString(h[:at])
		if isWordRune(r) || r == 0 {
			return false
		}
	}
	if end < len(h) {
		r, _ := utf8.DecodeRuneInString(h[end:])
		if isWordRune(r) || r == 0 {
			return false
		}
	}
	return true
}

func isWordRune(r rune) bool { return unicode.IsLetter(r) || unicode.IsDigit(r) || r == '_' }

// titleOf is the title of the note at p, else its file name.
func (ix *lintIndex) titleOf(p string) string {
	for _, n := range ix.notes {
		if n.Path == p && n.Title != "" {
			return n.Title
		}
	}
	return strings.TrimSuffix(path.Base(p), ".md")
}

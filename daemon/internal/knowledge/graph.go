package knowledge

import (
	"path"
	"sort"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// vaultGraph lists every note of the vault at root with its tags,
// distill frontmatter and wikilinks, resolved against the other notes
// (see linkResolver). Like the index it reads the first maxNoteBytes of
// each note.
//
// Folder notes (README.md, index.md, Inbox/README.md, …) describe the
// layout rather than an idea: they are left out unless a note links them.
func vaultGraph(root string) (notes []*avenv1.GraphNote, err error) {
	var metas []noteMeta
	err = walkNotes(root, func(rel string, m noteMeta) {
		notes = append(notes, &avenv1.GraphNote{
			Path: rel, Title: m.title, Tags: m.tags,
			Source: m.source, Project: m.project, Kind: m.kind,
		})
		metas = append(metas, m)
	})
	if err != nil {
		return nil, err
	}
	r := newLinkResolver(notes, metas)
	for i, n := range notes {
		seen, seenMissing := map[string]bool{}, map[string]bool{}
		for _, target := range metas[i].links {
			p, ok := r.resolve(target, n.Path)
			switch {
			case ok:
				if p != n.Path && !seen[p] {
					seen[p] = true
					n.Links = append(n.Links, p)
				}
			case !isAttachment(target):
				if k := strings.ToLower(target); !seenMissing[k] {
					seenMissing[k] = true
					n.UnresolvedLinks = append(n.UnresolvedLinks, target)
				}
			}
		}
	}
	return hideFolderNotes(notes), nil
}

// isFolderNote: a README or index note, which describes its folder.
func isFolderNote(p string) bool {
	switch strings.ToLower(path.Base(p)) {
	case "readme.md", "index.md", "_index.md":
		return true
	}
	return false
}

// hideFolderNotes drops folder notes that no other note links, and their
// own links with them.
func hideFolderNotes(notes []*avenv1.GraphNote) []*avenv1.GraphNote {
	linked := map[string]bool{}
	for _, n := range notes {
		if !isFolderNote(n.Path) {
			for _, l := range n.Links {
				linked[l] = true
			}
		}
	}
	out := notes[:0:0]
	for _, n := range notes {
		if !isFolderNote(n.Path) || linked[n.Path] {
			out = append(out, n)
		}
	}
	for _, n := range out {
		if !isFolderNote(n.Path) {
			continue
		}
		kept := n.Links[:0:0]
		for _, l := range n.Links {
			if !isFolderNote(l) || linked[l] {
				kept = append(kept, l)
			}
		}
		n.Links = kept
	}
	return out
}

// linkResolver finds the note a wikilink target names, as Obsidian does,
// ignoring case: a target with a "/" is a path (relative to the linking
// note's folder, then to the vault root, then any path ending with it);
// otherwise a file name, then a frontmatter alias, then a title. When
// several notes match, the one in the linking note's folder wins, then the
// shortest path, then the first by path.
type linkResolver struct {
	byPath  map[string]string // lower path without .md → path
	byName  map[string][]string
	byAlias map[string][]string
	byTitle map[string][]string
	paths   []string // lower paths without .md, for suffix matches
}

func newLinkResolver(notes []*avenv1.GraphNote, metas []noteMeta) *linkResolver {
	r := &linkResolver{byPath: map[string]string{}, byName: map[string][]string{}, byAlias: map[string][]string{}, byTitle: map[string][]string{}}
	for i, n := range notes {
		key := strings.ToLower(stripMd(n.Path))
		r.byPath[key] = n.Path
		r.paths = append(r.paths, key)
		r.byName[path.Base(key)] = append(r.byName[path.Base(key)], n.Path)
		for _, a := range metas[i].aliases {
			r.byAlias[strings.ToLower(a)] = append(r.byAlias[strings.ToLower(a)], n.Path)
		}
		if t := strings.ToLower(strings.TrimSpace(n.Title)); t != "" {
			r.byTitle[t] = append(r.byTitle[t], n.Path)
		}
	}
	return r
}

func (r *linkResolver) resolve(target, from string) (string, bool) {
	if p, ok := r.resolveName(target, from); ok {
		return p, true
	}
	t := strings.ToLower(stripMd(strings.TrimSpace(target)))
	if t == "" || strings.Contains(t, "/") {
		return "", false
	}
	for _, m := range []map[string][]string{r.byAlias, r.byTitle} {
		if p, ok := closest(m[t], from); ok {
			return p, true
		}
	}
	return "", false
}

// resolveName resolves a target by path or file name only, which is all
// Obsidian itself does: a link to an alias or a title that differs from
// the file name stays unresolved there.
func (r *linkResolver) resolveName(target, from string) (string, bool) {
	t := strings.ToLower(stripMd(strings.TrimSpace(target)))
	if t == "" {
		return "", false
	}
	if strings.Contains(t, "/") {
		if p, ok := r.byPath[path.Clean(path.Join(path.Dir(strings.ToLower(from)), t))]; ok {
			return p, true
		}
		if p, ok := r.byPath[strings.TrimPrefix(path.Clean("/"+t), "/")]; ok {
			return p, true
		}
		var cands []string
		for _, k := range r.paths {
			if strings.HasSuffix(k, "/"+t) {
				cands = append(cands, r.byPath[k])
			}
		}
		return closest(cands, from)
	}
	return closest(r.byName[t], from)
}

// closest picks the candidate in from's folder, else the shortest path,
// else the first by path.
func closest(cands []string, from string) (string, bool) {
	if len(cands) == 0 {
		return "", false
	}
	dir := path.Dir(from)
	best := append([]string(nil), cands...)
	sort.Slice(best, func(i, j int) bool {
		a, b := best[i], best[j]
		if ia, ib := path.Dir(a) == dir, path.Dir(b) == dir; ia != ib {
			return ia
		}
		if len(a) != len(b) {
			return len(a) < len(b)
		}
		return a < b
	})
	return best[0], true
}

func stripMd(p string) string {
	if strings.EqualFold(path.Ext(p), ".md") {
		return p[:len(p)-3]
	}
	return p
}

// attachmentExts are files Obsidian embeds that are not notes; a link to
// one that is not a note is left out of the graph rather than shown as
// unresolved.
var attachmentExts = map[string]bool{
	".png": true, ".jpg": true, ".jpeg": true, ".gif": true, ".bmp": true, ".svg": true, ".webp": true, ".avif": true,
	".pdf": true, ".mp3": true, ".wav": true, ".m4a": true, ".ogg": true, ".flac": true, ".3gp": true,
	".mp4": true, ".webm": true, ".mov": true, ".mkv": true, ".ogv": true, ".canvas": true, ".base": true,
}

func isAttachment(target string) bool {
	return attachmentExts[strings.ToLower(path.Ext(target))]
}

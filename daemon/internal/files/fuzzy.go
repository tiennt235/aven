package files

import (
	"strings"
	"unicode"
	"unicode/utf16"
	"unicode/utf8"
)

// fuzzyQuery is a lowercased query for fuzzyScore, spaces removed.
type fuzzyQuery struct {
	runes []rune
	// The query names a path ("src/main"): match the whole path, not the
	// base name first.
	pathy bool
}

func newFuzzyQuery(q string) fuzzyQuery {
	q = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return -1
		}
		return unicode.ToLower(r)
	}, q)
	return fuzzyQuery{runes: []rune(q), pathy: strings.Contains(q, "/")}
}

const (
	scoreBaseName  = 1000 // every query character is in the base name
	scoreExactBase = 400  // the base name is the query (with or without extension)
	scoreBasePre   = 200  // the base name starts with the query
	scoreAdjacent  = 15   // a match right after the previous one
	scoreBoundary  = 10   // a match at a word start: after / _ - . space, or a capital
	scoreFirst     = 5    // the first character of the text
)

// fuzzyScore ranks path for q: base-name matches first, then whole-path
// matches; within those, contiguous runs, word starts and short paths win.
// It returns the score and the matched positions as UTF-16 offsets into
// path, or ok false when q is not a subsequence of path.
func fuzzyScore(q fuzzyQuery, path string) (score int, positions []uint32, ok bool) {
	if len(q.runes) == 0 {
		return 0, nil, true
	}
	text := []rune(path)
	lower := make([]rune, len(text))
	for i, r := range text {
		lower[i] = unicode.ToLower(r)
	}
	baseStart := 0
	for i := len(text) - 1; i >= 0; i-- {
		if text[i] == '/' {
			baseStart = i + 1
			break
		}
	}
	var idx []int
	if !q.pathy {
		if s, m, ok := matchFrom(q.runes, text, lower, baseStart); ok {
			score, idx = s+scoreBaseName, m
			base := string(lower[baseStart:])
			qs := string(q.runes)
			if base == qs || strings.TrimSuffix(base, extOf(base)) == qs {
				score += scoreExactBase
			} else if strings.HasPrefix(base, qs) {
				score += scoreBasePre
			}
		}
	}
	if idx == nil {
		s, m, ok := matchFrom(q.runes, text, lower, 0)
		if !ok {
			return 0, nil, false
		}
		score, idx = s, m
	}
	score -= len(text) / 4
	return score, utf16Positions(text, idx), true
}

func extOf(base string) string {
	if i := strings.LastIndexByte(base, '.'); i > 0 {
		return base[i:]
	}
	return ""
}

// matchFrom matches q as a subsequence of lower[from:], preferring word
// starts: for each query rune it takes the next occurrence, but jumps to
// a later word start of the same rune when the next occurrence is not
// adjacent to the previous match and is not a word start itself.
func matchFrom(q, text, lower []rune, from int) (int, []int, bool) {
	if len(lower)-from < len(q) {
		return 0, nil, false
	}
	idx := make([]int, 0, len(q))
	score := 0
	pos := from
	prev := -2
	for qi, r := range q {
		i := indexRune(lower, r, pos)
		if i < 0 {
			return 0, nil, false
		}
		if i != prev+1 && !wordStart(text, i) {
			// A later word start for r, if the rest still matches after it.
			for j := i + 1; j < len(lower); j++ {
				if lower[j] == r && wordStart(text, j) && isSubseq(q[qi+1:], lower, j+1) {
					i = j
					break
				}
			}
		}
		switch {
		case i == prev+1:
			score += scoreAdjacent
		case prev >= 0:
			score -= min(i-prev-1, 10)
		}
		if wordStart(text, i) {
			score += scoreBoundary
		}
		if i == from {
			score += scoreFirst
		}
		idx = append(idx, i)
		prev = i
		pos = i + 1
	}
	return score, idx, true
}

func indexRune(s []rune, r rune, from int) int {
	for i := from; i < len(s); i++ {
		if s[i] == r {
			return i
		}
	}
	return -1
}

func isSubseq(q, lower []rune, from int) bool {
	for _, r := range q {
		i := indexRune(lower, r, from)
		if i < 0 {
			return false
		}
		from = i + 1
	}
	return true
}

func wordStart(text []rune, i int) bool {
	if i == 0 {
		return true
	}
	p, c := text[i-1], text[i]
	switch p {
	case '/', '_', '-', '.', ' ':
		return true
	}
	return unicode.IsUpper(c) && unicode.IsLower(p)
}

// utf16Positions converts rune indexes into UTF-16 offsets.
func utf16Positions(text []rune, idx []int) []uint32 {
	out := make([]uint32, 0, len(idx))
	off, ri := 0, 0
	for _, want := range idx {
		for ; ri < want; ri++ {
			off += utf16.RuneLen(text[ri])
		}
		out = append(out, uint32(off))
	}
	return out
}

// utf16Len is the length of s in UTF-16 code units, with each invalid
// byte counted as one replacement character.
func utf16Len(b []byte) int {
	n := 0
	for len(b) > 0 {
		r, size := utf8.DecodeRune(b)
		b = b[size:]
		n += utf16.RuneLen(r)
	}
	return n
}

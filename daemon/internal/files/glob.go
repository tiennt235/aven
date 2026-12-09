package files

import (
	"regexp"
	"strings"

	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// globSet matches relative, slash-separated paths against include and
// exclude globs (search_content). A path matches a glob when the glob
// matches it or one of its parent directories, so "node_modules" or
// "src/gen" exclude whole trees.
type globSet struct {
	include []*regexp.Regexp
	exclude []*regexp.Regexp
}

func newGlobSet(include, exclude []string) (*globSet, error) {
	g := &globSet{}
	for _, list := range []struct {
		in  []string
		out *[]*regexp.Regexp
	}{{include, &g.include}, {exclude, &g.exclude}} {
		for _, s := range list.in {
			for _, one := range splitGlobs(s) {
				re, err := compileGlob(one)
				if err != nil {
					return nil, err
				}
				if re != nil {
					*list.out = append(*list.out, re)
				}
			}
		}
	}
	return g, nil
}

// splitGlobs splits a field on commas outside braces: "*.ts, *.tsx".
func splitGlobs(s string) []string {
	var out []string
	depth, start := 0, 0
	for i, c := range s {
		switch c {
		case '{':
			depth++
		case '}':
			if depth > 0 {
				depth--
			}
		case ',':
			if depth == 0 {
				out = append(out, s[start:i])
				start = i + 1
			}
		}
	}
	return append(out, s[start:])
}

func (g *globSet) empty() bool { return g == nil || len(g.include)+len(g.exclude) == 0 }

func (g *globSet) match(rel string) bool {
	if g == nil {
		return true
	}
	for _, re := range g.exclude {
		if re.MatchString(rel) {
			return false
		}
	}
	if len(g.include) == 0 {
		return true
	}
	for _, re := range g.include {
		if re.MatchString(rel) {
			return true
		}
	}
	return false
}

// cleanGlob trims a glob and makes it slash-separated and root-relative.
func cleanGlob(s string) string {
	s = strings.TrimSpace(strings.ReplaceAll(s, `\`, "/"))
	s = strings.TrimPrefix(s, "./")
	return s
}

// compileGlob turns a glob into an anchored regexp over relative paths:
// "**" spans directories, "*" and "?" stay inside one, "{a,b}" is either,
// "[...]" a character class. A glob without "/" matches at any depth.
// Returns nil for an empty glob.
func compileGlob(s string) (*regexp.Regexp, error) {
	s = cleanGlob(s)
	if s == "" {
		return nil, nil
	}
	for _, part := range strings.Split(s, "/") {
		if part == ".." {
			return nil, rpc.InvalidArgument("glob %q: \"..\" is not allowed", s)
		}
	}
	if strings.HasPrefix(s, "/") {
		s = strings.TrimLeft(s, "/") // anchored at the root
	} else if !strings.Contains(strings.TrimSuffix(s, "/"), "/") {
		s = "**/" + s
	}
	s = strings.TrimSuffix(s, "/")
	var b strings.Builder
	b.WriteString("^")
	depth := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c == '*' && i+1 < len(s) && s[i+1] == '*':
			i++
			if i+1 < len(s) && s[i+1] == '/' {
				i++
				b.WriteString("(?:.*/)?")
			} else {
				b.WriteString(".*")
			}
		case c == '*':
			b.WriteString("[^/]*")
		case c == '?':
			b.WriteString("[^/]")
		case c == '{':
			depth++
			b.WriteString("(?:")
		case c == '}' && depth > 0:
			depth--
			b.WriteString(")")
		case c == ',' && depth > 0:
			b.WriteString("|")
		case c == '[':
			j := strings.IndexByte(s[i+1:], ']')
			if j < 0 {
				b.WriteString(`\[`)
				continue
			}
			class := s[i+1 : i+1+j]
			if strings.HasPrefix(class, "!") {
				class = "^" + class[1:]
			}
			b.WriteString("[" + strings.ReplaceAll(class, `\`, `\\`) + "]")
			i += j + 1
		default:
			b.WriteString(regexp.QuoteMeta(string(c)))
		}
	}
	for ; depth > 0; depth-- {
		b.WriteString(")")
	}
	b.WriteString("(?:/.*)?$")
	re, err := regexp.Compile(b.String())
	if err != nil {
		return nil, rpc.InvalidArgument("glob %q: %v", s, err)
	}
	return re, nil
}

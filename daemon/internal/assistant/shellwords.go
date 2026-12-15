package assistant

import (
	"errors"
	"strings"
)

// shellWords splits a command line into argv the way a POSIX shell reads
// its words: blanks separate words; 'single quotes' keep everything as is;
// "double quotes" keep everything but \" \\ \$ \` and a backslash-newline;
// outside quotes a backslash keeps the next character. Nothing is expanded
// ($vars, globs and ; stay literal): a command that needs a shell says
// `bash -c '...'`, and that quoted script reaches bash as one word.
//
// The model writes commands for a shell, so splitting on spaces broke any
// quoted argument: `bash -c 'a; b'` became bash -c "'a;" "b'" and bash
// exited 2 on the unterminated quote.
func shellWords(s string) ([]string, error) {
	var (
		words []string
		cur   strings.Builder
		in    bool // inside a word (an empty '' still makes one)
	)
	end := func() {
		if in {
			words = append(words, cur.String())
			cur.Reset()
			in = false
		}
	}
	rs := []rune(s)
	for i := 0; i < len(rs); i++ {
		c := rs[i]
		switch {
		case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			end()
		case c == '\'':
			in = true
			j := i + 1
			for j < len(rs) && rs[j] != '\'' {
				j++
			}
			if j >= len(rs) {
				return nil, errors.New("unclosed ' quote")
			}
			cur.WriteString(string(rs[i+1 : j]))
			i = j
		case c == '"':
			in = true
			j := i + 1
			for ; j < len(rs) && rs[j] != '"'; j++ {
				if rs[j] == '\\' && j+1 < len(rs) {
					switch rs[j+1] {
					case '"', '\\', '$', '`':
						cur.WriteRune(rs[j+1])
						j++
						continue
					case '\n':
						j++
						continue
					}
				}
				cur.WriteRune(rs[j])
			}
			if j >= len(rs) {
				return nil, errors.New("unclosed \" quote")
			}
			i = j
		case c == '\\':
			in = true
			if i+1 < len(rs) {
				if rs[i+1] != '\n' {
					cur.WriteRune(rs[i+1])
				}
				i++
			}
		default:
			in = true
			cur.WriteRune(c)
		}
	}
	end()
	return words, nil
}

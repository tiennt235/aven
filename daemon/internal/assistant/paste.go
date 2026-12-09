package assistant

import (
	"fmt"
	"regexp"
	"strings"
)

var (
	pasteMarker = regexp.MustCompile(`\x1b\[20[01]~`)
	// CSI (ESC [ params intermediates final) and OSC/DCS-style strings
	// ended by BEL or ESC \.
	escapeSequence = regexp.MustCompile(`\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)?`)
)

var controlNames = map[rune]string{0x00: "NUL", 0x07: "BEL", 0x08: "BS", 0x0d: "CR", 0x1b: "ESC", 0x7f: "DEL"}

// pasteSafe makes text safe to type into a terminal (the same rules as
// the UI's pasteSafe): bracketed-paste markers are removed until none is
// left, terminal escape sequences go, CRLF becomes LF, and every other C0
// or C1 control character but tab and newline is dropped. removed says
// what was taken out ("" if nothing).
func pasteSafe(s string) (text, removed string) {
	markers := 0
	for {
		n := len(pasteMarker.FindAllStringIndex(s, -1))
		if n == 0 {
			break
		}
		markers += n
		s = pasteMarker.ReplaceAllString(s, "")
	}
	sequences := len(escapeSequence.FindAllStringIndex(s, -1))
	s = escapeSequence.ReplaceAllString(s, "")
	s = strings.ReplaceAll(s, "\r\n", "\n")

	var b strings.Builder
	var controls int
	var names []string
	seen := map[string]bool{}
	for _, r := range s {
		if r != '\t' && r != '\n' && (r < 0x20 || (r >= 0x7f && r <= 0x9f)) {
			controls++
			name, ok := controlNames[r]
			if !ok {
				name = fmt.Sprintf("U+%04X", r)
			}
			if !seen[name] {
				seen[name] = true
				names = append(names, name)
			}
			continue
		}
		b.WriteRune(r)
	}

	count := func(n int, one string) string {
		if n == 1 {
			return fmt.Sprintf("1 %s", one)
		}
		return fmt.Sprintf("%d %ss", n, one)
	}
	var parts []string
	if markers > 0 {
		parts = append(parts, count(markers, "paste marker"))
	}
	if sequences > 0 {
		parts = append(parts, count(sequences, "escape sequence"))
	}
	if controls > 0 {
		parts = append(parts, fmt.Sprintf("%s (%s)", count(controls, "control character"), strings.Join(names, ", ")))
	}
	return b.String(), strings.Join(parts, ", ")
}

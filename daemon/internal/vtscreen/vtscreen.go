// Package vtscreen renders a terminal's raw output into the text a user
// sees: the bytes are replayed through a terminal emulator (charm.land/cvt)
// sized to the terminal, and the resulting screen is read back as lines.
//
// Stripping escape sequences from raw output works for programs that only
// print lines, but full-screen programs (Claude Code, Codex, vim, htop)
// draw with cursor moves, line clears and the alternate screen; stripped,
// their output is fragments. Rendering gives the screen.
//
// Rendering is on demand, with no state kept per session: a session's
// output buffer is replayed into a fresh emulator for each call.
package vtscreen

import (
	"bytes"
	"io"
	"strings"
	"unicode/utf8"

	"charm.land/cvt"
)

// MaxScrollback caps the scrollback lines a render returns above the
// screen.
const MaxScrollback = 2000

// resyncWindow is how far into a buffer that starts mid-stream Render looks
// for a safe place to start (an escape or a line break).
const resyncWindow = 4 << 10

// Screen is a rendered terminal.
type Screen struct {
	// Text is the scrollback lines asked for (main screen only), then the
	// visible screen, one line per row: trailing spaces and trailing
	// blank lines trimmed, leading blank lines too.
	Text string
	// AltScreen: the program is on the alternate screen (a full-screen
	// program); Text then holds no scrollback.
	AltScreen bool
}

// Render replays data into an emulator of cols x rows and returns the
// screen with up to scrollback lines above it (capped at MaxScrollback).
// fromStart says data is the terminal's output from its first byte; when
// it is not, data may begin in the middle of an escape sequence or a UTF-8
// character, and Render skips ahead to a safe place first.
func Render(data []byte, cols, rows, scrollback int, fromStart bool) Screen {
	if cols <= 0 {
		cols = 80
	}
	if rows <= 0 {
		rows = 24
	}
	scrollback = min(max(scrollback, 0), MaxScrollback)
	if !fromStart {
		data = resync(data)
	}
	emu := cvt.NewEmulator(cols, rows)
	// The emulator keeps at least one line; none are returned when none
	// are asked for.
	emu.SetScrollbackSize(max(scrollback, 1))
	// Replies to the program's queries (cursor position, device
	// attributes) come out of an unbuffered pipe: drain it, or Write
	// blocks on the first query.
	drained := make(chan struct{})
	go func() {
		_, _ = io.Copy(io.Discard, emu)
		close(drained)
	}()
	_, _ = emu.Write(dropTitles(data))
	_ = emu.Close()
	<-drained

	var lines []string
	alt := emu.IsAltScreen()
	if !alt && scrollback > 0 {
		sb := emu.Scrollback()
		n := sb.Len()
		for i := max(0, n-scrollback); i < n; i++ {
			lines = append(lines, trimLine(sb.Line(i).String()))
		}
	}
	for y := 0; y < emu.Height(); y++ {
		var b strings.Builder
		for x := 0; x < emu.Width(); x++ {
			c := emu.CellAt(x, y)
			switch {
			case c == nil || c.IsZero():
				// Past the row, or the second column of a wide character.
			case c.Content == "":
				b.WriteByte(' ')
			default:
				b.WriteString(c.Content)
			}
		}
		lines = append(lines, trimLine(b.String()))
	}
	for len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	for len(lines) > 0 && lines[0] == "" {
		lines = lines[1:]
	}
	return Screen{Text: strings.Join(lines, "\n"), AltScreen: alt}
}

// trimLine drops trailing spaces and characters a reader should not get
// (control characters the emulator kept as content, invalid UTF-8).
func trimLine(s string) string {
	s = strings.Map(func(r rune) rune {
		if r == utf8.RuneError || r < 0x20 && r != '\t' || r == 0x7f || r >= 0x80 && r <= 0x9f {
			return -1
		}
		return r
	}, s)
	return strings.TrimRight(s, " \t")
}

// dropTitles removes window titles (OSC 0, 1 and 2), which are not on the
// screen. The emulator ends one at a byte 0x9C (the C1 string terminator)
// even inside a UTF-8 character, and prints the rest at the cursor: Claude
// Code's "✳ Claude Code" (E2 9C B3) left "Claude Code" in its input line.
func dropTitles(data []byte) []byte {
	var out []byte
	for {
		i := bytes.Index(data, []byte("\x1b]"))
		if i < 0 || i+3 >= len(data) {
			break
		}
		body := data[i+2:]
		if body[0] < '0' || body[0] > '2' || body[1] != ';' {
			out, data = append(out, data[:i+2]...), body
			continue
		}
		end := bytes.IndexAny(body, "\x07\x1b")
		if end < 0 {
			return append(out, data[:i]...) // still being written
		}
		if body[end] == 0x07 {
			end++
		} else if end+1 < len(body) && body[end+1] == '\\' {
			end += 2
		}
		out, data = append(out, data[:i]...), body[end:]
	}
	if out == nil {
		return data
	}
	return append(out, data...)
}

// resync cuts the front of a buffer that may start mid-stream: the rest of
// a UTF-8 character, then everything before the first escape or line
// break (the tail of an escape sequence's parameters would print as text).
// Text before that point is the end of a line whose start was lost
// anyway.
func resync(data []byte) []byte {
	i := 0
	for i < len(data) && i < utf8.UTFMax && !utf8.RuneStart(data[i]) {
		i++
	}
	data = data[i:]
	end := min(len(data), resyncWindow)
	for j := 0; j < end; j++ {
		switch data[j] {
		case 0x1b:
			return data[j:]
		case '\n':
			return data[j+1:]
		}
	}
	return data
}

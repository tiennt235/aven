// Package termlog writes a terminal's output to a plain-text log file an
// agent can search with its own tools (`aven terminal log`).
//
// Output is stripped of escape sequences as it streams in: a sequence may
// be split across writes, so the stripper keeps its state between them.
// Lines go to the file when they end; a carriage return followed by more
// text starts the line over (a progress bar redraws itself on one line),
// so redraws cost nothing in the file. The file is capped: past Max bytes
// it moves to <name>.1 (replacing the older one) and a new file starts, so
// the last Max to 2*Max bytes are kept.
package termlog

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"
	"unicode/utf8"
)

const (
	// DefaultMax is the size at which a log rotates.
	DefaultMax = 50 << 20
	// maxLine caps a line held in memory: a longer one is written in
	// pieces (and a carriage return then no longer overwrites it).
	maxLine = 64 << 10
	// DirMode and FileMode keep logs readable by the user only.
	DirMode  = 0o700
	FileMode = 0o600
	// Suffix is the log file's extension; the rotated file adds ".1".
	Suffix = ".log"
)

// Path is the log of session id in dir.
func Path(dir, id string) string { return filepath.Join(dir, id+Suffix) }

// ValidID reports whether id can name a log file: no separators, dots or
// empty names, so a caller's id never reaches outside the directory.
func ValidID(id string) bool {
	if id == "" || len(id) > 128 {
		return false
	}
	for _, r := range id {
		ok := r >= 'a' && r <= 'z' || r >= 'A' && r <= 'Z' || r >= '0' && r <= '9' || r == '_' || r == '-'
		if !ok {
			return false
		}
	}
	return true
}

// Writer appends a terminal's output, stripped, to its log. Not safe for
// concurrent use.
type Writer struct {
	path string
	max  int64
	f    *os.File
	size int64
	err  error
	s    Stripper
}

// Open opens (appending) the log at path, creating its directory. max <= 0
// means DefaultMax.
func Open(path string, max int64) (*Writer, error) {
	if max <= 0 {
		max = DefaultMax
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, DirMode); err != nil {
		return nil, err
	}
	_ = os.Chmod(dir, DirMode)
	w := &Writer{path: path, max: max}
	if err := w.open(); err != nil {
		return nil, err
	}
	return w, nil
}

func (w *Writer) open() error {
	f, err := os.OpenFile(w.path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, FileMode)
	if err != nil {
		return err
	}
	_ = f.Chmod(FileMode)
	st, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	w.f, w.size = f, st.Size()
	return nil
}

// Path is the log file's path.
func (w *Writer) Path() string { return w.path }

// Write strips p and appends the lines it completes. It never fails: a
// log that cannot be written stops logging (Err says why), and the
// terminal goes on.
func (w *Writer) Write(p []byte) {
	if w.err != nil || w.f == nil {
		return
	}
	w.s.Feed(p, w.emit)
}

// Pending is the line the stripper holds (not yet in the file) and
// whether a carriage return will start it over: a hand-off carries them to
// the next daemon (Resume) so the line is not cut in two.
func (w *Writer) Pending() (line []byte, cr bool) {
	return bytes.Clone(w.s.line), w.s.cr
}

// Resume restores what Pending returned, on a log just opened.
func (w *Writer) Resume(line []byte, cr bool) {
	w.s.line, w.s.cr = append(w.s.line[:0], line...), cr
}

// Abandon closes the file without writing the pending line: the hand-off
// carried it to the next daemon.
func (w *Writer) Abandon() {
	if w.f != nil {
		_ = w.f.Close()
		w.f = nil
	}
}

// Close writes a pending partial line and closes the file.
func (w *Writer) Close() error {
	if w.f == nil {
		return w.err
	}
	if w.err == nil {
		w.s.Flush(w.emit)
	}
	err := w.f.Close()
	w.f = nil
	if w.err != nil {
		return w.err
	}
	return err
}

// Err is the error that stopped logging, if any.
func (w *Writer) Err() error { return w.err }

func (w *Writer) emit(b []byte) {
	if w.err != nil {
		return
	}
	if w.size > 0 && w.size+int64(len(b)) > w.max {
		w.rotate()
		if w.err != nil {
			return
		}
	}
	n, err := w.f.Write(b)
	w.size += int64(n)
	if err != nil {
		w.err = err
	}
}

func (w *Writer) rotate() {
	if err := w.f.Close(); err != nil {
		w.err = err
		return
	}
	w.f = nil
	if err := os.Rename(w.path, w.path+".1"); err != nil {
		w.err = err
		return
	}
	if err := w.open(); err != nil {
		w.err = err
	}
}

// Info describes a log on disk.
type Info struct {
	Path string
	// Bytes is the size of the log plus its rotated file.
	Bytes int64
	// Rotated: the log has rotated, and its oldest lines are gone.
	Rotated bool
}

// Stat describes the log at path.
func Stat(path string) (Info, error) {
	st, err := os.Stat(path)
	if err != nil {
		return Info{}, err
	}
	in := Info{Path: path, Bytes: st.Size()}
	if old, err := os.Stat(path + ".1"); err == nil {
		in.Bytes += old.Size()
		in.Rotated = true
	}
	return in, nil
}

// Clean deletes the logs in dir (and their rotated files) not written for
// maxAge, except those of the sessions keep names. It returns how many
// logs it removed. A missing dir is not an error.
func Clean(dir string, maxAge time.Duration, keep func(id string) bool, now time.Time) (int, error) {
	ents, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	n := 0
	for _, e := range ents {
		name := e.Name()
		id, ok := strings.CutSuffix(strings.TrimSuffix(name, ".1"), Suffix)
		if !ok || e.IsDir() || keep != nil && keep(id) {
			continue
		}
		st, err := e.Info()
		if err != nil || now.Sub(st.ModTime()) < maxAge {
			continue
		}
		// The rotated file goes with its log: when the log itself is still
		// young, keep it too.
		if strings.HasSuffix(name, ".1") {
			if cur, err := os.Stat(filepath.Join(dir, id+Suffix)); err == nil && now.Sub(cur.ModTime()) < maxAge {
				continue
			}
		}
		if os.Remove(filepath.Join(dir, name)) == nil && !strings.HasSuffix(name, ".1") {
			n++
		}
	}
	return n, nil
}

// Stripper turns a stream of terminal output into plain lines. The zero
// value is ready.
type Stripper struct {
	state state
	line  []byte
	// cr: a carriage return was seen in this line; the next printed text
	// starts the line over (unless a line feed comes first).
	cr bool
}

type state uint8

const (
	ground   state = iota
	esc            // after ESC
	escInter       // ESC, then intermediate bytes, until a final byte
	csi            // ESC [ ... until a final byte
	str            // OSC, DCS, SOS, PM, APC: until BEL (OSC) or ST
	strEsc         // ESC inside a string: ST if '\' follows
)

// Feed strips p, calling emit with each completed line (newline included).
// emit must not keep the slice.
func (s *Stripper) Feed(p []byte, emit func([]byte)) {
	for _, c := range p {
		switch s.state {
		case ground:
			s.ground(c, emit)
		case esc:
			switch {
			case c == '[':
				s.state = csi
			case c == ']' || c == 'P' || c == 'X' || c == '^' || c == '_':
				s.state = str
			case c >= 0x20 && c <= 0x2f:
				s.state = escInter
			case c == 0x1b:
				// ESC ESC: the first was cut short.
			default:
				s.state = ground
			}
		case escInter:
			if c < 0x20 || c > 0x2f {
				s.state = ground
			}
		case csi:
			if c >= 0x40 && c <= 0x7e {
				s.state = ground
			} else if c == 0x1b {
				s.state = esc
			}
		case str:
			switch c {
			case 0x07:
				s.state = ground
			case 0x1b:
				s.state = strEsc
			}
		case strEsc:
			if c == '\\' {
				s.state = ground
			} else if c != 0x1b {
				s.state = str
			}
		}
	}
}

func (s *Stripper) ground(c byte, emit func([]byte)) {
	switch {
	case c == 0x1b:
		s.state = esc
	case c == '\n':
		s.line = append(s.line, '\n')
		s.write(emit)
	case c == '\r':
		s.cr = true
	case c == '\t' || c >= 0x20 && c != 0x7f:
		if s.cr {
			s.line, s.cr = s.line[:0], false
		}
		s.line = append(s.line, c)
		if len(s.line) >= maxLine {
			s.write(emit)
		}
	}
	// Other control characters (BEL, backspace, ...) print nothing.
}

// write emits the held line, trailing spaces trimmed and invalid UTF-8
// replaced, and starts a new one.
func (s *Stripper) write(emit func([]byte)) {
	nl := len(s.line) > 0 && s.line[len(s.line)-1] == '\n'
	b := bytes.TrimRight(bytes.TrimSuffix(s.line, []byte{'\n'}), " \t")
	if !utf8.Valid(b) {
		b = bytes.ToValidUTF8(b, []byte("�"))
	}
	if nl {
		b = append(b, '\n')
	}
	if len(b) > 0 {
		emit(b)
	}
	s.line, s.cr = s.line[:0], false
}

// Flush emits a partial line, if any, without a newline.
func (s *Stripper) Flush(emit func([]byte)) {
	if len(s.line) > 0 {
		s.write(emit)
	}
}

package termlog

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func strip(chunks ...string) string {
	var s Stripper
	var out strings.Builder
	emit := func(b []byte) { out.Write(b) }
	for _, c := range chunks {
		s.Feed([]byte(c), emit)
	}
	s.Flush(emit)
	return out.String()
}

func TestStripper(t *testing.T) {
	cases := []struct {
		name   string
		chunks []string
		want   string
	}{
		{"colors", []string{"\x1b[1;32mok\x1b[0m done\r\n"}, "ok done\n"},
		{"progress", []string{"10%\r20%\r", "100%\r\nnext\n"}, "100%\nnext\n"},
		{"progress shorter", []string{"downloading 99%\rdone\n"}, "done\n"},
		{"split CSI", []string{"a\x1b", "[3", "1mred\x1b[", "0m\n"}, "ared\n"},
		{"split OSC", []string{"\x1b]0;tit", "le\x07x\x1b]8;;http://e\x1b", "\\link\x1b]8;;\x1b\\\n"}, "xlink\n"},
		{"DCS", []string{"\x1bPq#0;2\x1b\\y\n"}, "y\n"},
		{"charset", []string{"\x1b(Bz\x1b=\n"}, "z\n"},
		{"controls", []string{"a\x07b\x08c\td  \n"}, "abc\td\n"},
		{"partial line flushed", []string{"line\nprompt> "}, "line\nprompt>"},
		{"CR then LF keeps line", []string{"keep\r\r\n"}, "keep\n"},
		{"invalid utf8", []string{"a\xffb\n"}, "a\uFFFDb\n"},
		{"utf8 split", []string{"h\xc3", "\xa9llo\n"}, "héllo\n"},
	}
	for _, c := range cases {
		if got := strip(c.chunks...); got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}

// A progress bar that redraws one line thousands of times leaves one line.
func TestStripperProgressDoesNotGrow(t *testing.T) {
	var b strings.Builder
	for i := 0; i < 5000; i++ {
		b.WriteString("\r\x1b[2K[=====>    ] building")
	}
	b.WriteString("\r\x1b[2Kbuilt\n")
	if got := strip(b.String()); got != "built\n" {
		t.Fatalf("got %q", got)
	}
}

func TestLongLineWrittenInPieces(t *testing.T) {
	long := strings.Repeat("x", maxLine*2+10)
	if got := strip(long + "\n"); got != long+"\n" {
		t.Fatalf("got %d bytes, want %d", len(got), len(long)+1)
	}
}

func TestWriterRotates(t *testing.T) {
	dir := filepath.Join(t.TempDir(), "logs")
	p := Path(dir, "ses_a")
	w, err := Open(p, 100)
	if err != nil {
		t.Fatal(err)
	}
	line := strings.Repeat("a", 29) + "\n" // 30 bytes
	for i := 0; i < 3; i++ {
		w.Write([]byte(line))
	}
	if in, _ := Stat(p); in.Rotated || in.Bytes != 90 {
		t.Fatalf("before the cap: %+v", in)
	}
	w.Write([]byte("b" + line[1:])) // 120 > 100: rotate first
	w.Write([]byte("c" + line[1:]))
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	old, _ := os.ReadFile(p + ".1")
	cur, _ := os.ReadFile(p)
	if string(old) != strings.Repeat(line, 3) || string(cur) != "b"+line[1:]+"c"+line[1:] {
		t.Fatalf("old %q\ncur %q", old, cur)
	}
	in, err := Stat(p)
	if err != nil || !in.Rotated || in.Bytes != 150 || in.Path != p {
		t.Fatalf("stat %+v %v", in, err)
	}

	// Reopened (a hand-off), it appends and rotates again, replacing .1.
	w, err = Open(p, 100)
	if err != nil {
		t.Fatal(err)
	}
	w.Write([]byte("d" + line[1:]))
	w.Write([]byte("e" + line[1:]))
	w.Close()
	old, _ = os.ReadFile(p + ".1")
	cur, _ = os.ReadFile(p)
	if string(old) != "b"+line[1:]+"c"+line[1:]+"d"+line[1:] || string(cur) != "e"+line[1:] {
		t.Fatalf("after reopen: old %q\ncur %q", old, cur)
	}
}

func TestClean(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	old := now.Add(-8 * 24 * time.Hour)
	mk := func(name string, at time.Time) {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
	}
	mk("ses_old.log", old)
	mk("ses_old.log.1", old)
	mk("ses_live.log", old)
	mk("ses_new.log", now)
	mk("ses_new.log.1", old) // its log is young: kept
	mk("other.txt", old)
	n, err := Clean(dir, 7*24*time.Hour, func(id string) bool { return id == "ses_live" }, now)
	if err != nil || n != 1 {
		t.Fatalf("Clean = %d, %v", n, err)
	}
	var left []string
	ents, _ := os.ReadDir(dir)
	for _, e := range ents {
		left = append(left, e.Name())
	}
	if strings.Join(left, " ") != "other.txt ses_live.log ses_new.log ses_new.log.1" {
		t.Fatalf("left %v", left)
	}
	if n, err := Clean(filepath.Join(dir, "missing"), time.Hour, nil, now); n != 0 || err != nil {
		t.Fatalf("missing dir: %d %v", n, err)
	}
}

func TestValidID(t *testing.T) {
	for _, id := range []string{"ses_abc123", "ses-x"} {
		if !ValidID(id) {
			t.Errorf("%q refused", id)
		}
	}
	for _, id := range []string{"", "../x", "a/b", "a.b", `a\b`, strings.Repeat("a", 200)} {
		if ValidID(id) {
			t.Errorf("%q accepted", id)
		}
	}
}

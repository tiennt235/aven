package sessions

import (
	"fmt"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// recProc is a process that records each write, in order.
type recProc struct {
	writes chan string
	done   chan struct{}
}

func newRecProc() *recProc {
	return &recProc{writes: make(chan string, 16), done: make(chan struct{})}
}

func (p *recProc) Read(b []byte) (int, error) { <-p.done; return 0, errReadToEOF }
func (p *recProc) Write(b []byte) (int, error) {
	p.writes <- string(b)
	return len(b), nil
}
func (p *recProc) Resize(cols, rows uint16) error { return nil }
func (p *recProc) Signal(kill bool) error         { return nil }
func (p *recProc) Wait() int                      { <-p.done; return 0 }
func (p *recProc) Pending() (int, error)          { return 0, nil }
func (p *recProc) Pid() int                       { return 0 }
func (p *recProc) Close() error                   { return nil }

// fakeClock stands in for Manager.after: each wait is reported with its
// duration and ends when the test fires it.
type fakeClock struct {
	waits chan time.Duration
	fire  chan time.Time
}

func newFakeClock(m *Manager) *fakeClock {
	c := &fakeClock{waits: make(chan time.Duration, 4), fire: make(chan time.Time)}
	m.after = func(d time.Duration) <-chan time.Time {
		c.waits <- d
		return c.fire
	}
	return c
}

// recSession is a session on a recProc with its writeLoop running.
func recSession(t *testing.T, m *Manager) (*session, *recProc) {
	t.Helper()
	p := newRecProc()
	s := newSession(m, p, &avenv1.Session{Id: "ses_rec"})
	m.mu.Lock()
	m.sessions[s.info.Id] = s
	m.mu.Unlock()
	go s.writeLoop()
	t.Cleanup(func() {
		m.mu.Lock()
		delete(m.sessions, s.info.Id)
		m.mu.Unlock()
		select {
		case <-s.done:
		default:
			close(s.done)
		}
		<-s.writeDone
	})
	return s, p
}

func nextWrite(t *testing.T, p *recProc) string {
	t.Helper()
	select {
	case w := <-p.writes:
		return w
	case <-time.After(5 * time.Second):
		t.Fatal("no write")
		return ""
	}
}

func noWrite(t *testing.T, p *recProc) {
	t.Helper()
	select {
	case w := <-p.writes:
		t.Fatalf("unexpected write %q", w)
	case <-time.After(50 * time.Millisecond):
	}
}

func nextWait(t *testing.T, c *fakeClock) time.Duration {
	t.Helper()
	select {
	case d := <-c.waits:
		return d
	case <-time.After(5 * time.Second):
		t.Fatal("no pause")
		return 0
	}
}

// Submit writes the text, pauses for EnterDelay of its length, then
// writes the Enter alone; input sent meanwhile waits behind the Enter.
func TestSubmitWritesEnterAfterPause(t *testing.T) {
	for _, text := range []string{
		"short",
		"line 1\nline 2\nline 3",
		strings.Repeat("a long single line ", 120), // 2,280 bytes
	} {
		m, _ := newManager(t, nil)
		clock := newFakeClock(m)
		s, p := recSession(t, m)
		if err := m.Submit(s.info.Id, []byte(text)); err != nil {
			t.Fatal(err)
		}
		if w := nextWrite(t, p); w != text {
			t.Fatalf("first write %q, want the text alone", w)
		}
		if d := nextWait(t, clock); d != EnterDelay(len(text)) {
			t.Fatalf("pause %v, want %v", d, EnterDelay(len(text)))
		}
		// Typed during the pause: after the Enter.
		if err := m.Write(s.info.Id, []byte("x")); err != nil {
			t.Fatal(err)
		}
		noWrite(t, p)
		clock.fire <- time.Now()
		if w := nextWrite(t, p); w != "\r" {
			t.Fatalf("Enter write %q", w)
		}
		if w := nextWrite(t, p); w != "x" {
			t.Fatalf("later input %q", w)
		}
	}
}

// With the real clock, the Enter comes at least EnterDelay after the text.
func TestSubmitRealDelay(t *testing.T) {
	m, _ := newManager(t, nil)
	s, p := recSession(t, m)
	start := time.Now()
	if err := m.Submit(s.info.Id, []byte("hello\nworld")); err != nil {
		t.Fatal(err)
	}
	nextWrite(t, p)
	nextWrite(t, p)
	if d := time.Since(start); d < EnterDelay(11) {
		t.Fatalf("Enter after %v", d)
	}
}

// Empty text is Enter alone, without a pause; Write never presses Enter.
func TestSubmitEmptyAndWrite(t *testing.T) {
	m, _ := newManager(t, nil)
	clock := newFakeClock(m)
	s, p := recSession(t, m)
	if err := m.Submit(s.info.Id, nil); err != nil {
		t.Fatal(err)
	}
	if w := nextWrite(t, p); w != "\r" {
		t.Fatalf("write %q", w)
	}
	if err := m.Write(s.info.Id, []byte("draft")); err != nil {
		t.Fatal(err)
	}
	if w := nextWrite(t, p); w != "draft" {
		t.Fatalf("write %q", w)
	}
	noWrite(t, p)
	select {
	case d := <-clock.waits:
		t.Fatalf("paused %v", d)
	default:
	}
}

// The session ending during the pause ends the writeLoop: no Enter.
func TestSubmitCancelledDuringPause(t *testing.T) {
	m, _ := newManager(t, nil)
	clock := newFakeClock(m)
	s, p := recSession(t, m)
	if err := m.Submit(s.info.Id, []byte("bye")); err != nil {
		t.Fatal(err)
	}
	nextWrite(t, p)
	nextWait(t, clock)
	close(s.done)
	select {
	case <-s.writeDone:
	case <-time.After(5 * time.Second):
		t.Fatal("writeLoop still waiting")
	}
	noWrite(t, p)
}

// Once the program turns bracketed paste on, the text goes inside paste
// markers (unless it holds an escape); off again, it goes bare. A mode
// sequence split across two reads counts.
func TestSubmitBracketedPaste(t *testing.T) {
	m, _ := newManager(t, nil)
	clock := newFakeClock(m)
	s, p := recSession(t, m)
	submit := func(text, want string) {
		t.Helper()
		if err := m.Submit(s.info.Id, []byte(text)); err != nil {
			t.Fatal(err)
		}
		if w := nextWrite(t, p); w != want {
			t.Fatalf("text write %q, want %q", w, want)
		}
		nextWait(t, clock)
		clock.fire <- time.Now()
		if w := nextWrite(t, p); w != "\r" {
			t.Fatalf("Enter write %q", w)
		}
	}
	submit("a\nb", "a\nb")
	s.appendOutput([]byte("prompt\x1b[?20"))
	s.appendOutput([]byte("04h> "))
	submit("a\nb", "\x1b[200~a\nb\x1b[201~")
	submit("raw \x1b[A", "raw \x1b[A")
	s.appendOutput([]byte("\x1b[?2004l$ "))
	submit("a\nb", "a\nb")
}

func TestEnterDelay(t *testing.T) {
	for _, c := range []struct {
		n    int
		want time.Duration
	}{
		{0, 250 * time.Millisecond},
		{1000, 250 * time.Millisecond},
		{2500, 350 * time.Millisecond},
		{8 << 10, 650 * time.Millisecond},
		{1 << 20, time.Second},
	} {
		if d := EnterDelay(c.n); d != c.want {
			t.Errorf("EnterDelay(%d) = %v, want %v", c.n, d, c.want)
		}
	}
}

// SubmitPastes: each image path is its own bracketed paste and a pause,
// then the text (bracketed when the program asked for it) and, after a
// pause, Enter.
func TestPasteItems(t *testing.T) {
	show := func(items [][]byte) string {
		var parts []string
		for _, b := range items {
			if b == nil {
				parts = append(parts, "<pause>")
			} else {
				parts = append(parts, fmt.Sprintf("%q", b))
			}
		}
		return strings.Join(parts, " ")
	}
	got := show(pasteItems([]string{"/home/u/.aven/attachments/ses_1/a.png", "/home/u/.aven/attachments/ses_1/b.jpg"}, []byte("what is wrong here"), true))
	want := `"\x1b[200~/home/u/.aven/attachments/ses_1/a.png\x1b[201~" <pause> "\x1b[200~/home/u/.aven/attachments/ses_1/b.jpg\x1b[201~" <pause> "\x1b[200~what is wrong here\x1b[201~" <pause> "\r"`
	if got != want {
		t.Fatalf("got  %s\nwant %s", got, want)
	}
	if got := show(pasteItems([]string{"/a.png"}, nil, false)); got != `"\x1b[200~/a.png\x1b[201~" <pause> "\r"` {
		t.Fatalf("image only: %s", got)
	}
	if got := show(pasteItems([]string{"/a.png"}, []byte("hi"), false)); got != `"\x1b[200~/a.png\x1b[201~" <pause> "hi" <pause> "\r"` {
		t.Fatalf("program without bracketed paste: %s", got)
	}
}

// The writes reach the program in that order, the pauses as Submit's.
func TestSubmitPastesWrites(t *testing.T) {
	m, _ := newManager(t, nil)
	clock := newFakeClock(m)
	s, p := recSession(t, m)
	if err := m.SubmitPastes(s.info.Id, []string{"/x/a.png"}, []byte("look")); err != nil {
		t.Fatal(err)
	}
	if w := nextWrite(t, p); w != "\x1b[200~/x/a.png\x1b[201~" {
		t.Fatalf("paste %q", w)
	}
	nextWait(t, clock)
	noWrite(t, p)
	clock.fire <- time.Now()
	if w := nextWrite(t, p); w != "look" {
		t.Fatalf("text %q", w)
	}
	nextWait(t, clock)
	clock.fire <- time.Now()
	if w := nextWrite(t, p); w != "\r" {
		t.Fatalf("enter %q", w)
	}
}

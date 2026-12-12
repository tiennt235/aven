//go:build !windows

package sessions

import (
	"bytes"
	"fmt"
	"os"
	"strings"
	"testing"
	"time"

	"golang.org/x/term"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// The test binary doubles as a fake agent TUI: `<test binary> fake-tui
// [bracketed]`.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "fake-tui" {
		fakeTUI(len(os.Args) > 2 && os.Args[2] == "bracketed")
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// fakeTUI reads its terminal raw and handles input as Claude Code does: a
// read that looks like a paste (bracketed, longer than a few typed keys,
// or spanning lines) starts a paste, and whatever arrives within 100 ms of
// the paste's last chunk joins it, a CR included. Any other CR submits the
// input line, printed as SUBMIT:<quoted line>.
func fakeTUI(bracketed bool) {
	old, err := term.MakeRaw(0)
	if err != nil {
		fmt.Println("raw:", err)
		return
	}
	defer term.Restore(0, old)
	if bracketed {
		fmt.Print("\x1b[?2004h")
	}
	fmt.Print("READY\r\n")
	type read struct{ b []byte }
	reads := make(chan read)
	go func() {
		for {
			buf := make([]byte, 64<<10)
			n, err := os.Stdin.Read(buf)
			if err != nil {
				close(reads)
				return
			}
			reads <- read{buf[:n]}
		}
	}()
	var line, paste []byte
	var pasteEnds <-chan time.Time
	unwrap := func(b []byte) []byte {
		b = bytes.ReplaceAll(b, []byte("\x1b[200~"), nil)
		return bytes.ReplaceAll(b, []byte("\x1b[201~"), nil)
	}
	for {
		select {
		case r, ok := <-reads:
			if !ok {
				return
			}
			if paste != nil {
				paste = append(paste, r.b...)
				pasteEnds = time.After(100 * time.Millisecond)
				continue
			}
			if bytes.HasPrefix(r.b, []byte("\x1b[200~")) || len(r.b) > 16 || bytes.ContainsAny(r.b, "\n") {
				paste = r.b
				pasteEnds = time.After(100 * time.Millisecond)
				continue
			}
			for _, c := range r.b {
				if c == '\r' {
					fmt.Printf("SUBMIT:%q\r\n", line)
					line = nil
					continue
				}
				line = append(line, c)
			}
		case <-pasteEnds:
			line = append(line, unwrap(paste)...)
			paste, pasteEnds = nil, nil
			fmt.Printf("PASTED:%d\r\n", len(line))
		}
	}
}

func fakeTUISession(t *testing.T, m *Manager, args ...string) (*avenv1.Session, <-chan Output) {
	t.Helper()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	s := create(t, m, append([]string{exe, "fake-tui"}, args...)...)
	ch := watch(t, m, s.Id, 0)
	readUntil(t, ch, "READY\r\n")
	return s, ch
}

// readFor collects output for d.
func readFor(ch <-chan Output, d time.Duration) []byte {
	var buf []byte
	end := time.After(d)
	for {
		select {
		case o, ok := <-ch:
			if !ok {
				return buf
			}
			buf = append(buf, o.Data...)
		case <-end:
			return buf
		}
	}
}

var submitTexts = map[string]string{
	"multi-line":  "first line\nsecond line\nthird line",
	"long line":   strings.Repeat("all on one line, ", 130), // 2,210 bytes
	"short":       "yes",
	"long+breaks": strings.Repeat("a paragraph of text.\n", 300), // 6,300 bytes
}

// Against a TUI that folds a CR arriving with a paste into the paste, text
// and Enter in one write never submit a paste-sized text; Submit always
// does, with the exact text.
func TestSubmitThroughFakeTUI(t *testing.T) {
	for _, mode := range []string{"plain", "bracketed"} {
		for name, text := range submitTexts {
			t.Run(mode+"/"+name, func(t *testing.T) {
				t.Parallel()
				m, _ := newManager(t, nil)
				var args []string
				if mode == "bracketed" {
					args = []string{"bracketed"}
				}
				s, ch := fakeTUISession(t, m, args...)
				want := fmt.Sprintf("SUBMIT:%q\r\n", text)

				// The old way: one write. Only the short text gets through.
				if err := m.Write(s.Id, []byte(text+"\r")); err != nil {
					t.Fatal(err)
				}
				out := readFor(ch, 400*time.Millisecond)
				if got := bytes.Contains(out, []byte("SUBMIT:")); got != (name == "short") {
					t.Fatalf("one write submitted: %v (output %q)", got, out)
				}
				if name != "short" {
					// Clear the stuck line, as a user would.
					if err := m.Write(s.Id, []byte("\r")); err != nil {
						t.Fatal(err)
					}
					readUntil(t, ch, "SUBMIT:")
				}

				if err := m.Submit(s.Id, []byte(text)); err != nil {
					t.Fatal(err)
				}
				readUntil(t, ch, want)
			})
		}
	}
}

// write_session with submit: data's final CR is the Enter, written on its
// own after a pause; without submit, data is one write.
func TestWriteSessionSubmitHandler(t *testing.T) {
	m, _ := newManager(t, nil)
	srv := rpc.NewTestServer(t)
	m.Register(srv)
	c := rpc.StartTest(t, srv)
	s, ch := fakeTUISession(t, m)
	write := func(data string, submit bool) {
		t.Helper()
		r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteSession{WriteSession: &avenv1.WriteSessionRequest{
			SessionId: s.Id, Data: []byte(data), Submit: submit,
		}}})
		if r.GetOk() == nil {
			t.Fatalf("write: %v", r)
		}
	}
	text := submitTexts["multi-line"]
	write(text+"\r", true)
	readUntil(t, ch, fmt.Sprintf("SUBMIT:%q\r\n", text))
	// Submit with no final CR still presses Enter.
	write("no cr\nhere", true)
	readUntil(t, ch, fmt.Sprintf("SUBMIT:%q\r\n", "no cr\nhere"))
	// Without submit: typed, not sent.
	write("draft\nonly", false)
	if out := readFor(ch, 400*time.Millisecond); bytes.Contains(out, []byte("SUBMIT:")) {
		t.Fatalf("submitted without submit: %q", out)
	}
	if _, draft, _ := m.UserInput(s.Id); !draft {
		t.Fatal("typed text is not a draft")
	}
	write("\r", false)
	readUntil(t, ch, fmt.Sprintf("SUBMIT:%q\r\n", "draft\nonly"))
	// A submit counts as the user's input, ending in Enter: no draft.
	write("hi\r", true)
	readUntil(t, ch, `SUBMIT:"hi"`)
	if at, draft, _ := m.UserInput(s.Id); at.IsZero() || draft {
		t.Fatalf("user input at %v draft %v", at, draft)
	}
}

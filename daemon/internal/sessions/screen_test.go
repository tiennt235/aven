//go:build !windows

package sessions

import (
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// read_session_tail with screen renders the output at the session's size:
// scrollback above the main screen, then only the alternate screen while a
// full-screen program is on it.
func TestReadSessionScreen(t *testing.T) {
	m, _ := newManager(t, fakeLocator{"wt_1": t.TempDir()})
	srv := rpc.NewTestServer(t)
	m.Register(srv)
	c := rpc.StartTest(t, srv)

	// Lines 1-12 on a 6-row screen, then a wide line that wraps at 20
	// columns; on input, a full-screen frame drawn with cursor moves.
	script := `i=1; while [ $i -le 12 ]; do echo "line $i"; i=$((i+1)); done; ` +
		`printf 'abcdefghijklmnopqrstuvwxyz\n'; read x; ` +
		`printf '\033[?1049h\033[H\033[2J\033[3;5Htitle\033[1;1H\342\224\214\342\224\200\342\224\220\033[3;5H\033[KTITLE'; sleep 30`
	s := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		WorktreeId: "wt_1", Argv: []string{"sh", "-c", script}, Cols: 20, Rows: 6,
	}}}).GetSession()
	if s == nil {
		t.Fatal("create failed")
	}
	screen := func(scrollback uint32) *avenv1.SessionOutput {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionTail{ReadSessionTail: &avenv1.ReadSessionTailRequest{
			SessionId: s.Id, Screen: true, ScrollbackLines: scrollback, MaxBytes: 3,
		}}}).GetSessionOutput()
	}
	waitFor := func(scrollback uint32, want string) *avenv1.SessionOutput {
		t.Helper()
		deadline := time.Now().Add(10 * time.Second)
		for {
			o := screen(scrollback)
			if o.GetText() == want {
				return o
			}
			if time.Now().After(deadline) {
				t.Fatalf("screen:\n%s\nwant:\n%s", o.GetText(), want)
			}
			time.Sleep(20 * time.Millisecond)
		}
	}

	o := waitFor(0, "line 10\nline 11\nline 12\nabcdefghijklmnopqrst\nuvwxyz")
	if !o.GetRendered() || o.GetAltScreen() || len(o.GetData()) != 0 || o.GetSeq() == 0 {
		t.Fatalf("rendered %v alt %v data %q seq %d", o.GetRendered(), o.GetAltScreen(), o.GetData(), o.GetSeq())
	}
	waitFor(3, "line 7\nline 8\nline 9\nline 10\nline 11\nline 12\nabcdefghijklmnopqrst\nuvwxyz")

	c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteSession{WriteSession: &avenv1.WriteSessionRequest{SessionId: s.Id, Data: []byte("\n")}}})
	o = waitFor(100, "┌─┐\n\n    TITLE")
	if !o.GetAltScreen() {
		t.Error("not on the alternate screen")
	}

	// The raw tail is unchanged.
	if tail := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionTail{ReadSessionTail: &avenv1.ReadSessionTailRequest{SessionId: s.Id, MaxBytes: 5}}}).GetSessionOutput(); string(tail.GetData()) != "TITLE" || tail.GetRendered() {
		t.Errorf("raw tail: %q rendered %v", tail.GetData(), tail.GetRendered())
	}
	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionTail{ReadSessionTail: &avenv1.ReadSessionTailRequest{SessionId: "nope", Screen: true}}}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Errorf("screen of unknown session: %v", r)
	}
}

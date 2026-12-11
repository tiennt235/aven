//go:build !windows

package agentcli_test

import (
	"bytes"
	"context"
	"encoding/json"
	"testing"
	"time"

	"github.com/tiennt235/aven/daemon/internal/agentcli"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// terminal read and terminal wait --for regex see what a full-screen
// program draws, not the stripped bytes.
func TestTerminalReadAndWaitRenderTheScreen(t *testing.T) {
	ctx := context.Background()
	terms := sessions.New(events.New(), nil)
	defer terms.Close()
	sock := rpc.TestSocket(t)
	srv := rpc.NewTestServer(t)
	terms.Register(srv)
	rpc.StartTestAt(t, srv, sock)

	cli := func(args ...string) (int, string, string) {
		var out, errb bytes.Buffer
		code := agentcli.Run(ctx, args, agentcli.Env{Socket: sock, Stdout: &out, Stderr: &errb})
		return code, out.String(), errb.String()
	}

	// A frame drawn like Claude Code draws its words (a cursor move to the
	// next column instead of a space), on the alternate screen; on a line
	// of input, the status row is redrawn in place.
	script := `printf 'shell line\n\033[?1049h\033[H\033[2J\033[2;3HAccessing\033[13Gworkspace:\033[5;1Hstatus: busy'; ` +
		`read x; sleep 0.3; printf '\033[5;9H\033[Kready'; sleep 30`
	s, err := terms.Create(ctx, sessions.CreateOptions{Cwd: t.TempDir(), Argv: []string{"sh", "-c", script}, Cols: 40, Rows: 8})
	if err != nil {
		t.Fatal(err)
	}
	want := "  Accessing workspace:\n\n\nstatus: busy"
	deadline := time.Now().Add(10 * time.Second)
	for {
		code, out, errOut := cli("terminal", "read", s.GetId())
		if code == 0 && out == want+"\n" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("terminal read = %d %q %s, want %q", code, out, errOut, want)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, out, _ := cli("terminal", "read", s.GetId(), "--lines", "1"); out != "status: busy\n" {
		t.Errorf("--lines 1 = %q", out)
	}
	// --raw keeps the stripped bytes: the words run together.
	if _, out, _ := cli("terminal", "read", s.GetId(), "--raw"); !bytes.Contains([]byte(out), []byte("Accessingworkspace:")) {
		t.Errorf("--raw = %q", out)
	}
	var j struct {
		Text      string `json:"text"`
		Rendered  bool   `json:"rendered"`
		AltScreen bool   `json:"altScreen"`
	}
	if _, out, _ := cli("terminal", "read", s.GetId(), "--json"); json.Unmarshal([]byte(out), &j) != nil || j.Text != want || !j.Rendered || !j.AltScreen {
		t.Errorf("--json = %q", out)
	}

	// Text already on the screen does not satisfy a wait; text drawn after
	// it starts does, though the bytes hold "status: " and "ready" apart.
	if code, out, _ := cli("terminal", "wait", s.GetId(), "--for", "regex", "--pattern", "Accessing workspace", "--timeout", "1"); code != 2 {
		t.Errorf("wait for text already shown = %d %q", code, out)
	}
	if err := terms.Write(s.GetId(), []byte("\n")); err != nil {
		t.Fatal(err)
	}
	if code, out, errOut := cli("terminal", "wait", s.GetId(), "--for", "regex", "--pattern", "status: ready", "--timeout", "10"); code != 0 || !bytes.Contains([]byte(out), []byte("status: ready")) {
		t.Errorf("wait for redrawn text = %d %q %s", code, out, errOut)
	}
}

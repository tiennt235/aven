//go:build !windows

package agents

import (
	"io"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"testing"

	"github.com/coder/websocket"

	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// A daemon that closes for a hand-off (StatusServiceRestart) without
// answering did not run the report: the hook spools it for the next build.
func TestRunHookSpoolsWhenDaemonRestarts(t *testing.T) {
	dir, err := os.MkdirTemp("", "avh") // short: socket paths are length-limited
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	sock := filepath.Join(dir, "d.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	hs := &http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ws, err := websocket.Accept(w, r, nil)
		if err != nil {
			return
		}
		_, _, _ = ws.Read(r.Context()) // the report, not run
		ws.Close(rpc.StatusServiceRestart, "restarting")
	})}
	go hs.Serve(ln)
	t.Cleanup(func() { hs.Close() })

	spool := filepath.Join(t.TempDir(), "spool")
	t.Setenv("AVEN_AGENT_ID", "agt_1")
	t.Setenv("AVEN_SOCKET", sock)
	t.Setenv(spoolEnv, spool)
	withStdin(t, `{"x":1}`)
	if err := RunHook([]string{"Stop"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	if got := readSpool(t, spool); len(got) != 1 || got[0].Event != "Stop" || got[0].AgentID != "agt_1" {
		t.Fatalf("spool %+v", got)
	}
}

package agents

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// serveUnix serves srv on a temp local endpoint (a unix socket, or a
// named pipe on Windows) and returns its address.
func serveUnix(t *testing.T, srv *rpc.Server) string {
	t.Helper()
	dir, err := os.MkdirTemp("", "avh") // short: socket paths are length-limited
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "d.sock")
	if runtime.GOOS == "windows" {
		sock = `\\.\pipe\aven-test-` + filepath.Base(dir)
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.ServeLocal(ctx, sock) }()
	t.Cleanup(func() {
		cancel()
		<-done
		os.RemoveAll(dir)
	})
	for i := 0; ; i++ {
		if c, err := rpc.DialLocal(context.Background(), sock); err == nil {
			c.Close()
			return sock
		}
		if i == 200 {
			t.Fatal("server did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// withStdin makes os.Stdin a pipe carrying data for the test.
func withStdin(t *testing.T, data string) {
	t.Helper()
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	go func() { w.WriteString(data); w.Close() }()
	old := os.Stdin
	os.Stdin = r
	t.Cleanup(func() { os.Stdin = old; r.Close() })
}

func TestRunHookReportsPayload(t *testing.T) {
	var mu sync.Mutex
	var got []*avenv1.ReportAgentHookRequest
	srv := rpc.NewTestServer(t)
	srv.UnaryInline("report_agent_hook", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		mu.Lock()
		got = append(got, f.GetReportAgentHook())
		mu.Unlock()
		return nil, nil
	})
	sock := serveUnix(t, srv)
	t.Setenv("AVEN_AGENT_ID", "agt_1")
	t.Setenv("AVEN_SOCKET", sock)

	withStdin(t, `{"hook_event_name":"Notification","message":"hi"}`)
	if err := RunHook([]string{"Notification"}); err != nil {
		t.Fatal(err)
	}
	// Codex passes the JSON as the last argument and nothing on stdin.
	withStdin(t, "")
	if err := RunHook([]string{"codex-notify", `{"type":"agent-turn-complete"}`}); err != nil {
		t.Fatal(err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(got) != 2 {
		t.Fatalf("reports: %v", got)
	}
	if r := got[0]; r.AgentId != "agt_1" || r.Event != "Notification" || string(r.PayloadJson) != `{"hook_event_name":"Notification","message":"hi"}` {
		t.Errorf("report 0 = %v", r)
	}
	if r := got[1]; r.Event != "codex-notify" || string(r.PayloadJson) != `{"type":"agent-turn-complete"}` {
		t.Errorf("report 1 = %v", r)
	}
}

func TestRunHookUpdatesAgent(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	sock := serveUnix(t, srv)
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})

	t.Setenv("AVEN_AGENT_ID", a.Id)
	t.Setenv("AVEN_SOCKET", sock)
	withStdin(t, `{"message":"Claude needs your permission to use Bash"}`)
	if err := RunHook([]string{"Notification"}); err != nil {
		t.Fatal(err)
	}
	got := f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT)
	if got.StatusDetail != "Claude needs your permission to use Bash" {
		t.Fatalf("detail = %q", got.StatusDetail)
	}
	// Sub-agent count, over the same call.
	withStdin(t, `{"agent_id":"a1","agent_type":"Explore"}`)
	if err := RunHook([]string{"SubagentStart"}); err != nil {
		t.Fatal(err)
	}
	if got, _ := f.svc.Get(context.Background(), a.Id); got.RunningSubagents != 1 {
		t.Fatalf("running sub-agents = %d", got.RunningSubagents)
	}

	// The daemon's NOT_FOUND comes back as an error (avend hook ignores it).
	t.Setenv("AVEN_AGENT_ID", "agt_gone")
	withStdin(t, "")
	if err := RunHook([]string{"Stop"}); err == nil {
		t.Fatal("unknown agent: want error")
	}
}

func TestRunHookOutsideAven(t *testing.T) {
	t.Setenv("AVEN_AGENT_ID", "")
	t.Setenv("AVEN_SOCKET", "")
	if err := RunHook([]string{"Stop"}); err != nil {
		t.Fatalf("no env: %v", err)
	}
	// Daemon gone: fails fast instead of hanging the agent CLI.
	t.Setenv("AVEN_AGENT_ID", "agt_1")
	t.Setenv("AVEN_SOCKET", filepath.Join(t.TempDir(), "none.sock"))
	withStdin(t, "{}")
	start := time.Now()
	if err := RunHook([]string{"Stop"}); err == nil {
		t.Fatal("want dial error")
	}
	if d := time.Since(start); d > reportTimeout+time.Second {
		t.Fatalf("took %v", d)
	}
}

func TestReadStdinDoesNotBlock(t *testing.T) {
	// A writer that never closes: give up after stdinWait.
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer w.Close()
	defer r.Close()
	start := time.Now()
	if b := readStdin(r); b != nil {
		t.Fatalf("got %q", b)
	}
	if d := time.Since(start); d < stdinWait || d > stdinWait+time.Second {
		t.Fatalf("took %v", d)
	}
}

package assistant

import (
	"context"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// The test binary doubles as `avend mcp`: CLIs started by tests launch
// os.Args[0] mcp --run ..., as they would launch avend.
func TestMain(m *testing.M) {
	if len(os.Args) > 1 && os.Args[1] == "mcp" {
		if err := RunMCP(os.Args[2:]); err != nil {
			os.Stderr.WriteString(err.Error() + "\n")
			os.Exit(1)
		}
		os.Exit(0)
	}
	if dir := os.Getenv("AVEN_FAKE_CLI"); dir != "" {
		os.Exit(fakeCLI(dir, os.Args[1:]))
	}
	os.Exit(m.Run())
}

// harness is an assistant service on a test server with a client.
type harness struct {
	s    *Service
	srv  *rpc.Server
	c    *rpc.TestClient
	sock string
	dir  string
}

type harnessOpts struct {
	claude, codex string
	timeout       time.Duration
	register      func(srv *rpc.Server)
	// onRemote runs the service as a remote machine's daemon.
	onRemote bool
	// fetchTimeout and lookup: web_fetch card wait and host resolver.
	fetchTimeout time.Duration
	lookup       func(ctx context.Context, host string) ([]netip.Addr, error)
}

func newHarness(t *testing.T, o harnessOpts) *harness {
	t.Helper()
	dir := t.TempDir()
	if o.claude == "" {
		// The test binary plays the CLI (fakecli_test.go).
		o.claude, o.codex = os.Args[0], os.Args[0]
		td, _ := filepath.Abs("testdata")
		t.Setenv("AVEN_FAKE_CLI", dir)
		t.Setenv("AVEN_FAKE_TESTDATA", td)
	}
	if o.lookup == nil {
		// No DNS in tests: every name is a public address.
		o.lookup = func(context.Context, string) ([]netip.Addr, error) {
			return []netip.Addr{netip.MustParseAddr("93.184.215.14")}, nil
		}
	}
	db := store.OpenTest(t)
	sock := rpc.TestSocket(t)
	s, err := New(context.Background(), db, Options{
		AvendPath: os.Args[0], SocketPath: sock, RunRoot: filepath.Join(dir, "runs"),
		Hostname: "devbox", OS: runtime.GOOS, ClaudeCommand: o.claude, CodexCommand: o.codex,
		RunTimeout: o.timeout, OnRemote: o.onRemote, FetchTimeout: o.fetchTimeout, LookupHost: o.lookup,
		Now: func() time.Time { return time.Date(2026, 12, 9, 10, 0, 0, 0, time.UTC) },
	})
	if err != nil {
		t.Fatal(err)
	}
	srv := rpc.NewTestServer(t)
	s.Register(srv)
	if o.register != nil {
		o.register(srv)
	}
	c := rpc.StartTestAt(t, srv, sock)
	return &harness{s: s, srv: srv, c: c, sock: sock, dir: dir}
}

// send starts assistant_send and returns the call id.
func (h *harness) send(threadID, text string) uint64 {
	return h.c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AssistantSend{AssistantSend: &avenv1.AssistantSendRequest{ThreadId: threadID, Text: text}}})
}

// events collects a send's events until the stream ends; the final frame
// is returned too (an error frame or the plain end).
func (h *harness) events(id uint64) ([]*avenv1.AssistantEvent, *avenv1.ServerFrame) {
	var evs []*avenv1.AssistantEvent
	for {
		f := h.c.Next(id)
		if e := f.GetAssistantEvent(); e != nil {
			evs = append(evs, e)
		}
		if f.End {
			return evs, f
		}
	}
}

// liveRun registers a run with no CLI behind it, so tools can be called
// with its token; tool events go to h.runEvents.
func (h *harness) liveRun(t *testing.T) (*run, string) {
	t.Helper()
	ctx, cancel := context.WithCancel(context.Background())
	t.Cleanup(cancel)
	th, err := h.s.createThread(ctx, "tools", CLIClaude)
	if err != nil {
		t.Fatal(err)
	}
	r := newRun(th.Id, ctx, cancel, nil)
	r.id = "arun_test" + th.Id[4:]
	r.seq = 1
	h.s.mu.Lock()
	h.s.byThread[th.Id], h.s.byID[r.id] = r, r
	h.s.mu.Unlock()
	return r, r.token
}

// tool calls one tool for a live run and returns its text and error flag.
func (h *harness) tool(t *testing.T, r *run, name, args string) (string, bool) {
	t.Helper()
	res, err := h.s.ToolCall(context.Background(), &avenv1.AssistantToolCallRequest{RunId: r.id, Token: r.token, Tool: name, ArgumentsJson: args})
	if err != nil {
		t.Fatalf("%s: %v", name, err)
	}
	return res.Text, res.IsError
}

// runMCPProcess runs `avend mcp` (this test binary) with args, sends it
// the lines, closes stdin and returns its stdout.
func runMCPProcess(t *testing.T, args []string, lines ...string) string {
	t.Helper()
	cmd := exec.Command(os.Args[0], args...)
	cmd.Env = append(os.Environ(), "AVEN_FAKE_CLI=")
	cmd.Stdin = strings.NewReader(strings.Join(lines, "\n") + "\n")
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("avend mcp: %v", err)
	}
	return string(out)
}

func kinds(evs []*avenv1.AssistantEvent) (started *avenv1.AssistantStarted, text string, tools []*avenv1.AssistantToolCall, done *avenv1.AssistantMessage, errMsg string) {
	for _, e := range evs {
		switch k := e.Kind.(type) {
		case *avenv1.AssistantEvent_Started:
			started = k.Started
		case *avenv1.AssistantEvent_TextDelta:
			text += k.TextDelta
		case *avenv1.AssistantEvent_Tool:
			tools = append(tools, k.Tool)
		case *avenv1.AssistantEvent_Done:
			done = k.Done
		case *avenv1.AssistantEvent_Error:
			errMsg = k.Error
		}
	}
	return
}

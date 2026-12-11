package agentcli_test

import (
	"bytes"
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agentcli"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/orchestration"
	"github.com/tiennt235/aven/daemon/internal/projects"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// The test binary doubles as avend for the processes the test starts: the
// `aven` shim runs `<test binary> cli ...` and the fake CLI reports hooks
// with `<test binary> hook <event>`.
func TestMain(m *testing.M) {
	if os.Getenv("AVEN_E2E_EXEC") == "1" && len(os.Args) > 1 {
		switch os.Args[1] {
		case "cli":
			os.Exit(agentcli.Run(context.Background(), os.Args[2:], agentcli.EnvFromOS()))
		case "hook":
			_ = agents.RunHook(os.Args[2:])
			os.Exit(0)
		}
	}
	os.Exit(m.Run())
}

// fakeClaude is the `claude` the agents run. Its role comes from the
// prompt (the last argument): a worker reports worker-done at once; the
// coordinator starts a worker, goes idle (Stop hook) and waits for a line
// of input (the notice Aven types), then runs check.
const fakeClaude = `#!/bin/sh
for a in "$@"; do prompt="$a"; done
hook() { echo '{"session_id":"fake"}' | "$AVEN_E2E_BIN" hook "$1"; }
hook SessionStart
case "$prompt" in
*"You are a worker agent"*)
  aven orchestration worker-done --summary "fake worker finished" --report "$AVEN_E2E_OUT/report.md" > "$AVEN_E2E_OUT/done.txt" 2>&1
  hook Stop
  read -r line
  ;;
*COORDINATOR*)
  aven orchestration worker-start --task-title "E2E task" --spec "Say done." --name e2e-worker --json > "$AVEN_E2E_OUT/start.json" 2> "$AVEN_E2E_OUT/start.err"
  hook Stop
  read -r line
  printf '%s\n' "$line" > "$AVEN_E2E_OUT/notice.txt"
  aven orchestration check --json > "$AVEN_E2E_OUT/check.json" 2> "$AVEN_E2E_OUT/check.err"
  aven terminal read current --lines 5 > "$AVEN_E2E_OUT/read.txt" 2>&1
  aven terminal open --cmd 'echo opened-$((40+2))' --title "dev" --json > "$AVEN_E2E_OUT/open.json" 2> "$AVEN_E2E_OUT/open.err"
  read -r line
  ;;
esac
`

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=t", "GIT_AUTHOR_EMAIL=t@t", "GIT_COMMITTER_NAME=t", "GIT_COMMITTER_EMAIL=t@t")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func waitFile(t *testing.T, path string, timeout time.Duration) []byte {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for {
		b, err := os.ReadFile(path)
		if err == nil && len(b) > 0 {
			time.Sleep(50 * time.Millisecond) // let the writer finish
			b, _ = os.ReadFile(path)
			return b
		}
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", path)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func TestEndToEndWorkerStartAndDone(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell scripts")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	out := filepath.Join(tmp, "out")
	bin := filepath.Join(tmp, "bin")
	shims := filepath.Join(tmp, "shims")
	for _, d := range []string{out, bin} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(bin, "claude"), []byte(fakeClaude), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", shims+":"+bin+":/usr/bin:/bin")
	t.Setenv("AVEN_E2E_EXEC", "1")
	t.Setenv("AVEN_E2E_BIN", self)
	t.Setenv("AVEN_E2E_OUT", out)

	repo := filepath.Join(tmp, "repo")
	if err := os.MkdirAll(repo, 0o755); err != nil {
		t.Fatal(err)
	}
	git(t, repo, "init", "-q", "-b", "master")
	git(t, repo, "commit", "-q", "--allow-empty", "-m", "init")

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	db := store.OpenTest(t)
	bus := events.New()
	sock := rpc.TestSocket(t)
	var terms *sessions.Manager
	proj, err := projects.New(ctx, db, bus, projects.Options{WorktreeRoot: filepath.Join(tmp, "wt")})
	if err != nil {
		t.Fatal(err)
	}
	terms = sessions.New(bus, proj)
	defer terms.Close()
	ag, err := agents.New(ctx, db, bus, terms, agents.Options{AvendPath: self, SocketPath: sock, DataDir: filepath.Join(tmp, "data"), Worktrees: proj, Setups: proj})
	if err != nil {
		t.Fatal(err)
	}
	orch, err := orchestration.New(ctx, db, bus, proj, ag, terms, orchestration.Options{FreeMemory: func() (uint64, bool) { return 16 << 30, true }})
	if err != nil {
		t.Fatal(err)
	}
	go orch.Run(ctx)
	if err := agentcli.InstallShim(shims, self, sock); err != nil {
		t.Fatal(err)
	}
	srv := rpc.NewTestServer(t)
	bus.Register(srv)
	proj.Register(srv)
	terms.Register(srv)
	ag.Register(srv)
	orch.Register(srv)
	client := rpc.StartTestAt(t, srv, sock)

	p, err := proj.AddProject(ctx, &avenv1.AddProjectRequest{Path: repo})
	if err != nil {
		t.Fatal(err)
	}
	wts, err := proj.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{ProjectId: p.GetId()})
	if err != nil || len(wts) != 1 {
		t.Fatalf("worktrees = %v %v", wts, err)
	}
	// The coordinator: an agent the user started in the main checkout.
	r := client.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{
		WorktreeId: wts[0].GetId(), Kind: "claude-code", Prompt: "COORDINATOR: start one worker", SkipPermissions: new(bool),
	}}})
	coord := r.GetAgent()
	if coord == nil {
		t.Fatalf("start coordinator = %v", r)
	}

	// worker-start: a worktree and a worker agent appear.
	var d avenv1.Dispatch
	startJSON := waitFile(t, filepath.Join(out, "start.json"), 20*time.Second)
	if err := protoJSON(startJSON, &d); err != nil {
		errOut, _ := os.ReadFile(filepath.Join(out, "start.err"))
		t.Fatalf("start.json %q: %v (stderr %s)", startJSON, err, errOut)
	}
	if d.GetCoordinatorAgentId() != coord.GetId() || d.GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_RUNNING || d.GetDepth() != 1 {
		t.Fatalf("dispatch = %v", &d)
	}
	wts, _ = proj.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{ProjectId: p.GetId()})
	var workerWT *avenv1.Worktree
	for _, wt := range wts {
		if wt.GetId() == d.GetWorktreeId() {
			workerWT = wt
		}
	}
	if workerWT == nil || filepath.Base(workerWT.GetPath()) != "e2e-worker" || workerWT.GetBranch() != "e2e-worker" {
		t.Fatalf("worker worktree %v not in %v", d.GetWorktreeId(), wts)
	}
	worker, err := ag.Get(ctx, d.GetWorkerAgentId())
	if err != nil || worker.GetParentAgentId() != coord.GetId() || worker.GetWorktreeId() != workerWT.GetId() {
		t.Fatalf("worker = %v %v", worker, err)
	}

	// The worker reports; the coordinator's terminal gets the notice.
	notice := waitFile(t, filepath.Join(out, "notice.txt"), 20*time.Second)
	if got := strings.TrimSpace(string(notice)); got != orchestration.NoticeText(1) {
		done, _ := os.ReadFile(filepath.Join(out, "done.txt"))
		t.Fatalf("notice = %q (worker-done said %q)", got, done)
	}
	var list avenv1.OrchestrationMessageList
	if err := protoJSON(waitFile(t, filepath.Join(out, "check.json"), 10*time.Second), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.GetMessages()) != 1 {
		t.Fatalf("check = %v", &list)
	}
	m := list.GetMessages()[0]
	if m.GetType() != avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE || m.GetBody() != "fake worker finished" ||
		m.GetFromAgentId() != worker.GetId() || m.GetDispatchId() != d.GetId() || m.GetReportPath() != filepath.Join(out, "report.md") {
		t.Fatalf("message = %v", m)
	}
	// check marked it read after printing it.
	deadline := time.Now().Add(5 * time.Second)
	for {
		msgs, _ := orch.ListMessages(ctx, coord.GetId(), 0)
		if len(msgs) == 1 && msgs[0].GetRead() {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("not marked read after check: %v", msgs)
		}
		time.Sleep(20 * time.Millisecond)
	}
	ds, _ := orch.ListDispatches(ctx, coord.GetId())
	if len(ds) != 1 || ds[0].GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_DONE || ds[0].GetSummary() != "fake worker finished" {
		t.Fatalf("dispatches = %v", ds)
	}
	// terminal read sees the coordinator's own screen, escape codes gone.
	read := waitFile(t, filepath.Join(out, "read.txt"), 10*time.Second)
	if bytes.Contains(read, []byte("\x1b[")) {
		t.Fatalf("terminal read kept escapes: %q", read)
	}
	if !strings.Contains(string(read), "orchestration message") {
		t.Fatalf("terminal read = %q", read)
	}
	// terminal open: a shell beside the coordinator's terminal, running --cmd.
	var opened avenv1.Session
	if b := waitFile(t, filepath.Join(out, "open.json"), 10*time.Second); protoJSON(b, &opened) != nil {
		errOut, _ := os.ReadFile(filepath.Join(out, "open.err"))
		t.Fatalf("open.json %q (stderr %s)", b, errOut)
	}
	if opened.GetParentSessionId() != coord.GetSessionId() || opened.GetWorktreeId() != coord.GetWorktreeId() || opened.GetTitle() != "dev" {
		t.Fatalf("opened = %v", &opened)
	}
	deadline = time.Now().Add(10 * time.Second)
	for {
		tail, _ := terms.Tail(opened.GetId(), 1<<16)
		if bytes.Contains(tail.Data, []byte("opened-42")) {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("--cmd did not run: %q", tail.Data)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func protoJSON(b []byte, m proto.Message) error { return protojson.Unmarshal(b, m) }

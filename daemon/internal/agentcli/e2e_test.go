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
	"github.com/tiennt235/aven/daemon/internal/board"
	"github.com/tiennt235/aven/daemon/internal/chat"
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
			_ = agents.RunHook(os.Args[2:], os.Stdout)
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
*LISTENER*)
  # Waits for the user's message, reads it and replies to it.
  hook Stop
  read -r line
  printf '%s\n' "$line" > "$AVEN_E2E_OUT/user-notice.txt"
  aven orchestration check --json > "$AVEN_E2E_OUT/user-check.json" 2> "$AVEN_E2E_OUT/user-check.err"
  id=$(sed -n 's/.*"id": *"\(msg_[^"]*\)".*/\1/p' "$AVEN_E2E_OUT/user-check.json" | head -n 1)
  aven orchestration reply --id "$id" --body "On it." > "$AVEN_E2E_OUT/user-reply.txt" 2>&1
  read -r line
  ;;
*ASKS*)
  # Leaves the user a question, as Claude Code's hooks report it.
  echo '{"prompt":"look"}' | "$AVEN_E2E_BIN" hook UserPromptSubmit > "$AVEN_E2E_OUT/prompt.out"
  printf '%s' '{"last_assistant_message":"Should the login error message say \"Wrong password\" or \"Wrong email or password\"?"}' |
    "$AVEN_E2E_BIN" hook Stop > "$AVEN_E2E_OUT/stop.out"
  echo "hooked" > "$AVEN_E2E_OUT/hooked.txt"
  read -r line
  echo '{"prompt":"the second"}' | "$AVEN_E2E_BIN" hook UserPromptSubmit > "$AVEN_E2E_OUT/context.json"
  read -r line
  ;;
*BOARD*)
  # Asks on the user's board, gets the answer as typed text, closes the item.
  aven board add "Keep the old API?" --kind decision --priority p1 --json > "$AVEN_E2E_OUT/item.json" 2> "$AVEN_E2E_OUT/item.err"
  hook Stop
  read -r line
  read -r answer
  printf '%s\n%s\n' "$line" "$answer" > "$AVEN_E2E_OUT/answer.txt"
  id=$(sed -n 's/.*"id": *"\(itm_[^"]*\)".*/\1/p' "$AVEN_E2E_OUT/item.json" | head -n 1)
  aven board list --mine > "$AVEN_E2E_OUT/mine.txt" 2>&1
  aven board close "$id" > "$AVEN_E2E_OUT/closed.txt" 2>&1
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

type noGitHub struct{}

func (noGitHub) ListPullRequests(context.Context, string) []*avenv1.WorktreePullRequest { return nil }
func (noGitHub) Status(context.Context) *avenv1.GitHubStatus                            { return nil }

// e2e is a daemon with projects, sessions, agents and orchestration on a
// test socket, the aven shim on PATH, and a project whose main checkout is
// wt.
type e2e struct {
	ctx    context.Context
	out    string
	terms  *sessions.Manager
	proj   *projects.Service
	ag     *agents.Service
	orch   *orchestration.Service
	client *rpc.TestClient
	sock   string
	p      *avenv1.Project
	wt     *avenv1.Worktree
}

func newE2E(t *testing.T, orchOpts orchestration.Options) *e2e {
	t.Helper()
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
	if orchOpts.FreeMemory == nil {
		orchOpts.FreeMemory = func() (uint64, bool) { return 16 << 30, true }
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
	t.Cleanup(cancel)
	db := store.OpenTest(t)
	bus := events.New()
	sock := rpc.TestSocket(t)
	var terms *sessions.Manager
	proj, err := projects.New(ctx, db, bus, projects.Options{WorktreeRoot: filepath.Join(tmp, "wt")})
	if err != nil {
		t.Fatal(err)
	}
	terms = sessions.New(bus, proj)
	t.Cleanup(terms.Close)
	ag, err := agents.New(ctx, db, bus, terms, agents.Options{AvendPath: self, SocketPath: sock, DataDir: filepath.Join(tmp, "data"), Worktrees: proj, Setups: proj})
	if err != nil {
		t.Fatal(err)
	}
	chatSvc := chat.New(ag, terms, bus, chat.Options{AttachDir: filepath.Join(tmp, "attachments")})
	brd, err := board.New(ctx, db, bus, board.Options{Agents: ag, Projects: proj, Terminals: terms, Chat: chatSvc, GitHub: noGitHub{},
		// The setting's minutes, as seconds.
		PointsAfter: func(ctx context.Context) (time.Duration, bool) {
			d, on := ag.PointsAfter(ctx)
			return d / 60, on
		}})
	if err != nil {
		t.Fatal(err)
	}
	brd.Start(ctx)
	orchOpts.Board = brd
	orch, err := orchestration.New(ctx, db, bus, proj, ag, terms, orchOpts)
	if err != nil {
		t.Fatal(err)
	}
	go orch.Run(ctx)
	ag.UseBoard(brd, func(ctx context.Context) bool {
		st, err := orch.Settings(ctx)
		return err == nil && st.GetAllowAgentActions()
	})
	if err := agentcli.InstallShim(shims, self, sock); err != nil {
		t.Fatal(err)
	}
	srv := rpc.NewTestServer(t)
	bus.Register(srv)
	proj.Register(srv)
	terms.Register(srv)
	ag.Register(srv)
	orch.Register(srv)
	brd.Register(srv)
	client := rpc.StartTestAt(t, srv, sock)

	p, err := proj.AddProject(ctx, &avenv1.AddProjectRequest{Path: repo})
	if err != nil {
		t.Fatal(err)
	}
	wts, err := proj.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{ProjectId: p.GetId()})
	if err != nil || len(wts) != 1 {
		t.Fatalf("worktrees = %v %v", wts, err)
	}
	return &e2e{ctx: ctx, out: out, terms: terms, proj: proj, ag: ag, orch: orch, client: client, sock: sock, p: p, wt: wts[0]}
}

func TestEndToEndWorkerStartAndDone(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell scripts")
	}
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	e := newE2E(t, orchestration.Options{})
	ctx, out, terms, proj, ag, orch, client, p := e.ctx, e.out, e.terms, e.proj, e.ag, e.orch, e.client, e.p
	wts := []*avenv1.Worktree{e.wt}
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
	if got := strings.TrimSpace(string(notice)); got != orchestration.NoticeText(1, 0) {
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

// A terminal opened through `aven terminal open` closes by itself when its
// shell exits 0, stays with its exit code on a failure or with --keep, and
// `aven terminal close current` answers before its own terminal goes.
// protojson puts one or two spaces after a colon (fixed per binary), so the
// script's sed takes either.
func TestEndToEndChildClose(t *testing.T) {
	e := newE2E(t, orchestration.Options{})
	t.Setenv("SHELL", "/bin/sh")
	o := e.out
	// A terminal the user opened: not the caller's to close.
	user, err := e.terms.Create(e.ctx, sessions.CreateOptions{WorktreeID: e.wt.GetId(), Argv: []string{"sleep", "30"}})
	if err != nil {
		t.Fatal(err)
	}
	script := `aven terminal open --cmd 'exit 0' --json > "` + o + `/ok.json" 2>&1
aven terminal open --cmd 'exit 3' --json > "` + o + `/fail.json" 2>&1
aven terminal open --keep --cmd 'exit 0' --json > "` + o + `/keep.json" 2>&1
aven terminal open --keep --json > "` + o + `/stop.json" 2>&1
sleep 1
aven terminal close "$(sed -n 's/.*"id": *"\(ses_[^"]*\)".*/\1/p' "` + o + `/stop.json" | head -n 1)" > "` + o + `/stopped.txt" 2>&1
sleep 0.5
aven terminal list > "` + o + `/list.txt" 2>&1
aven terminal close ` + user.GetId() + ` --json > "` + o + `/deny.txt" 2>&1
aven terminal close current > "` + o + `/self.tmp" 2>&1
echo "status $?" >> "` + o + `/self.tmp"
mv "` + o + `/self.tmp" "` + o + `/self.txt"
sleep 30
`
	parent, err := e.terms.Create(e.ctx, sessions.CreateOptions{WorktreeID: e.wt.GetId(), Argv: []string{"/bin/sh", "-c", script}})
	if err != nil {
		t.Fatal(err)
	}
	child := func(name string) *avenv1.Session {
		t.Helper()
		var s avenv1.Session
		if b := waitFile(t, filepath.Join(o, name), 60*time.Second); protoJSON(b, &s) != nil {
			t.Fatalf("%s: %q", name, b)
		}
		if s.GetParentSessionId() != parent.GetId() {
			t.Fatalf("%s: parent %q", name, s.GetParentSessionId())
		}
		return &s
	}
	ok, fail, keep, stopped := child("ok.json"), child("fail.json"), child("keep.json"), child("stop.json")
	if !ok.GetAutoClose() || !fail.GetAutoClose() || keep.GetAutoClose() {
		t.Fatalf("auto_close: ok %v fail %v keep %v", ok.GetAutoClose(), fail.GetAutoClose(), keep.GetAutoClose())
	}

	defer func() {
		if t.Failed() {
			es, _ := os.ReadDir(o)
			for _, x := range es {
				b, _ := os.ReadFile(filepath.Join(o, x.Name()))
				t.Logf("%s: %s", x.Name(), b)
			}
		}
	}()
	self := string(waitFile(t, filepath.Join(o, "self.txt"), 60*time.Second))
	if deny, _ := os.ReadFile(filepath.Join(o, "deny.txt")); !strings.Contains(string(deny), "ERROR_CODE_PERMISSION_DENIED") || !strings.Contains(string(deny), "this terminal was not opened by you; close it in Aven") {
		t.Fatalf("closing the user's terminal: %s", deny)
	}
	if got, err := e.terms.Get(user.GetId()); err != nil || got.GetState() != avenv1.SessionState_SESSION_STATE_RUNNING {
		t.Fatalf("user terminal = %v %v", got, err)
	}
	if self != "Closing this terminal\nstatus 0\n" {
		t.Fatalf("terminal close current printed %q", self)
	}
	gone := func(id string) bool {
		deadline := time.Now().Add(15 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := e.terms.Get(id); err != nil {
				return true
			}
			time.Sleep(50 * time.Millisecond)
		}
		return false
	}
	if !gone(ok.GetId()) {
		t.Fatal("the child that exited 0 is still there")
	}
	// Closed on purpose by its parent, --keep or not, killed by a signal: gone,
	// and not listed meanwhile.
	if !gone(stopped.GetId()) {
		b, _ := os.ReadFile(filepath.Join(o, "stopped.txt"))
		t.Fatalf("the child its parent closed is still there (%s)", b)
	}
	if list, _ := os.ReadFile(filepath.Join(o, "list.txt")); strings.Contains(string(list), stopped.GetId()) {
		t.Fatalf("terminal list shows the closed child: %s", list)
	}
	if !gone(parent.GetId()) {
		t.Fatal("terminal close current did not close the caller's terminal")
	}
	for _, s := range []*avenv1.Session{fail, keep} {
		code, err := e.terms.Wait(e.ctx, s.GetId())
		if err != nil {
			t.Fatalf("%s: %v", s.GetId(), err)
		}
		time.Sleep(1500 * time.Millisecond) // past the auto-close delay
		got, err := e.terms.Get(s.GetId())
		if err != nil || got.GetState() != avenv1.SessionState_SESSION_STATE_EXITED || got.GetExitCode() != int32(code) {
			t.Fatalf("%s: %v %v", s.GetId(), got, err)
		}
	}
	if got, _ := e.terms.Get(fail.GetId()); got.GetExitCode() != 3 {
		t.Fatalf("failed child exit code = %d", got.GetExitCode())
	}
}

// aven runs the CLI in this process with env (no AVEN_* from the test's
// own environment) and returns its exit status, stdout and stderr.
func (e *e2e) aven(env agentcli.Env, args ...string) (int, string, string) {
	var stdout, stderr bytes.Buffer
	env.Socket, env.Stdout, env.Stderr = e.sock, &stdout, &stderr
	code := agentcli.Run(e.ctx, args, env)
	return code, stdout.String(), stderr.String()
}

// The user, from a plain terminal (no AVEN_SESSION_ID): messages an agent,
// which gets a notice saying it is from the user and replies; the user's
// check reads the reply. What changes things stays refused, and an
// identity claimed without its terminal's token is not believed.
func TestEndToEndUserCaller(t *testing.T) {
	e := newE2E(t, orchestration.Options{})
	r := e.client.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{
		WorktreeId: e.wt.GetId(), Kind: "claude-code", Prompt: "LISTENER: wait for the user", SkipPermissions: new(bool),
	}}})
	a := r.GetAgent()
	if a == nil {
		t.Fatalf("start agent = %v", r)
	}
	deadline := time.Now().Add(20 * time.Second)
	for {
		got, _ := e.ag.Get(e.ctx, a.GetId())
		if got.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_IDLE {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("agent never idle: %v", got)
		}
		time.Sleep(20 * time.Millisecond)
	}
	userEnv := agentcli.Env{}
	if code, out, errOut := e.aven(userEnv, "orchestration", "send", "--to", a.GetId(), "--subject", "Updater", "--body", "The updater never retries."); code != 0 || !strings.HasPrefix(out, "Sent msg_") {
		t.Fatalf("send: %d %q %q", code, out, errOut)
	}
	notice := strings.TrimSpace(string(waitFile(t, filepath.Join(e.out, "user-notice.txt"), 20*time.Second)))
	if notice != orchestration.NoticeText(1, 1) {
		t.Fatalf("notice = %q", notice)
	}
	var got avenv1.OrchestrationMessageList
	if err := protoJSON(waitFile(t, filepath.Join(e.out, "user-check.json"), 10*time.Second), &got); err != nil || len(got.GetMessages()) != 1 || !got.GetMessages()[0].GetFromUser() {
		errOut, _ := os.ReadFile(filepath.Join(e.out, "user-check.err"))
		t.Fatalf("agent's check = %v %v (%s)", &got, err, errOut)
	}
	if b := waitFile(t, filepath.Join(e.out, "user-reply.txt"), 10*time.Second); !strings.HasPrefix(string(b), "Sent msg_") {
		t.Fatalf("reply: %s", b)
	}
	code, out, errOut := e.aven(userEnv, "orchestration", "check")
	if code != 0 || !strings.Contains(out, "reply from "+a.GetId()) || !strings.Contains(out, "On it.") {
		t.Fatalf("user check: %d %q %q", code, out, errOut)
	}
	if _, out, _ := e.aven(userEnv, "orchestration", "check"); strings.TrimSpace(out) != "No messages." {
		t.Fatalf("second check: %q", out)
	}
	// Reads work outside a terminal.
	if code, out, errOut := e.aven(userEnv, "agent", "status", a.GetId()); code != 0 || !strings.Contains(out, a.GetId()) {
		t.Fatalf("agent status: %d %q %q", code, out, errOut)
	}
	if code, _, errOut := e.aven(userEnv, "terminal", "read", a.GetId(), "--lines", "5"); code != 0 {
		t.Fatalf("terminal read: %d %q", code, errOut)
	}
	// Refused for the user.
	for _, args := range [][]string{
		{"orchestration", "worker-start", "--task-title", "x", "--spec", "y"},
		{"terminal", "send", a.GetId(), "--text", "hello"},
		{"agent", "stop", a.GetId()},
		{"project", "add", e.p.GetPath()},
	} {
		code, _, errOut := e.aven(userEnv, args...)
		if code == 0 || !strings.Contains(errOut, "run this inside an Aven terminal, or use the app") {
			t.Errorf("%v as the user: %d %q", args, code, errOut)
		}
	}
	// Claiming the agent's terminal without its token, or with a made-up one.
	for _, env := range []agentcli.Env{
		{SessionID: a.GetSessionId(), AgentID: a.GetId()},
		{AgentID: a.GetId(), SessionToken: "made-up"},
	} {
		code, _, errOut := e.aven(env, "orchestration", "check")
		if code == 0 || !strings.Contains(errOut, "AVEN_SESSION_TOKEN") {
			t.Errorf("claim %+v: %d %q", env, code, errOut)
		}
	}
	_ = e.client.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: a.GetId()}}})
}

// A question a reply leaves goes from the hook process through the daemon to
// the board once the user has been away for the time set, and the next
// prompt's hook names the item to the agent.
func TestEndToEndPointFiled(t *testing.T) {
	e := newE2E(t, orchestration.Options{})
	call := func(f *avenv1.ClientFrame) *avenv1.ServerFrame {
		t.Helper()
		r := e.client.Call(f)
		if r.GetError() != nil {
			t.Fatal(r.GetError())
		}
		return r
	}
	items := func() []*avenv1.BoardItem {
		return call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListBoard{ListBoard: &avenv1.ListBoardRequest{ProjectId: proto.String(e.p.GetId())}}}).GetBoardList().GetItems()
	}
	a := call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{
		WorktreeId: e.wt.GetId(), Kind: "claude-code", Prompt: "ASKS", SkipPermissions: new(bool),
	}}}).GetAgent()
	waitFile(t, filepath.Join(e.out, "hooked.txt"), 20*time.Second)
	if b, err := os.ReadFile(filepath.Join(e.out, "stop.out")); err != nil || len(b) > 0 {
		t.Fatalf("the Stop hook printed %q, %v", b, err)
	}
	// Longer than the board's timer, shorter than the default 15.
	time.Sleep(6 * time.Second)
	if got := items(); len(got) != 0 {
		t.Fatalf("filed before its time: %v", got)
	}
	// A shorter time holds for a point already noted.
	call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentSettings{SetAgentSettings: &avenv1.SetAgentSettingsRequest{BoardAfterMinutes: proto.Uint32(1)}}})
	deadline := time.Now().Add(15 * time.Second)
	for len(items()) == 0 && time.Now().Before(deadline) {
		time.Sleep(50 * time.Millisecond)
	}
	got := items()
	if len(got) != 1 || got[0].GetTitle() != `Should the login error message say "Wrong password" or "Wrong email or password"?` ||
		got[0].GetKind() != avenv1.BoardItemKind_BOARD_ITEM_KIND_QUESTION || got[0].GetSource().GetAgentId() != a.GetId() || got[0].GetBlocksAgentId() != a.GetId() {
		t.Fatalf("items = %v", got)
	}
	if err := e.terms.Write(a.GetSessionId(), []byte("the second\n")); err != nil {
		t.Fatal(err)
	}
	if b := waitFile(t, filepath.Join(e.out, "context.json"), 10*time.Second); !strings.Contains(string(b), "aven board close") || !strings.Contains(string(b), got[0].GetId()) {
		t.Fatalf("context = %s", b)
	}
}

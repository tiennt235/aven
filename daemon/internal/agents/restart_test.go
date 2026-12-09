package agents

import (
	"context"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func restartCall(c *rpc.TestClient, id string, resume bool) *avenv1.ServerFrame {
	return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RestartAgent{RestartAgent: &avenv1.RestartAgentRequest{AgentId: id, Resume: resume, Cols: 100, Rows: 30}}})
}

// argsAfter returns the argument after flag in argv, or "" when absent.
func argsAfter(argv []string, flag string) string {
	if i := slices.Index(argv, flag); i >= 0 && i+1 < len(argv) {
		return argv[i+1]
	}
	return ""
}

func TestRestartAgentHandler(t *testing.T) {
	fakeCLIs(t, "claude", "codex")
	f := newFixture(t)
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	ctx := context.Background()
	if _, err := f.svc.SaveProfile(&avenv1.AgentProfile{Name: "rev", Kind: KindClaudeCode, Model: "opus", InitialPrompt: "review it"}, false); err != nil {
		t.Fatal(err)
	}

	// Started from a profile, with argv, a prompt and skip mode off.
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Profile: "rev", Prompt: "hi", Argv: []string{"--verbose"}, SkipPermissions: proto.Bool(false)})
	first := f.terms.last()
	if !a.Resumable || !slices.Equal(a.Argv, []string{"--verbose"}) || a.SkipPermissions {
		t.Fatalf("started: %v", a)
	}

	// A running agent is refused.
	r := restartCall(c, a.Id, false)
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT || !strings.Contains(r.GetError().GetMessage(), "still running") {
		t.Fatalf("restart running: %v", r)
	}
	if r := restartCall(c, "agt_nope", false); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("restart unknown: %v", r)
	}

	// SessionStart gives the CLI's session id; the transcript exists.
	transcript := filepath.Join(t.TempDir(), "s.jsonl")
	os.WriteFile(transcript, []byte("{}\n"), 0o600)
	if err := f.svc.ReportHook(ctx, a.Id, "SessionStart", []byte(`{"session_id":"sess-1234","transcript_path":"`+filepath.ToSlash(transcript)+`","source":"startup"}`)); err != nil {
		t.Fatal(err)
	}
	if got, _ := f.svc.Get(ctx, a.Id); got.CliSessionId != "sess-1234" {
		t.Fatalf("cli session id = %q", got.CliSessionId)
	}
	f.terms.exit(a.SessionId, 1) // it crashed
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_ERROR)

	// Resume: same agent, worktree, profile flags and argv, skip mode kept,
	// --resume <id>, no prompt.
	r = restartCall(c, a.Id, true)
	b := r.GetAgent()
	if b == nil {
		t.Fatalf("resume: %v", r)
	}
	argv := f.terms.last().Argv
	o := f.terms.last()
	if b.Id != a.Id || b.SessionId == a.SessionId || b.Status != avenv1.AgentStatus_AGENT_STATUS_STARTING || b.Profile != "rev" {
		t.Fatalf("resumed agent: %v", b)
	}
	if o.WorktreeID != first.WorktreeID || o.Cwd != first.Cwd || o.AgentID != a.Id || o.Cols != 100 {
		t.Fatalf("resumed session opts %+v, first %+v", o, first)
	}
	if argsAfter(argv, "--resume") != "sess-1234" || argsAfter(argv, "--model") != "opus" || !slices.Contains(argv, "--verbose") ||
		count(argv, ClaudeSkipPermissionsFlag) != 0 || slices.Contains(argv, "hi") || slices.ContainsFunc(argv, func(s string) bool { return strings.Contains(s, "review it") }) {
		t.Fatalf("resume argv %q", argv)
	}
	// --settings stays last (nothing positional after it).
	if argv[len(argv)-2] != "--settings" {
		t.Fatalf("settings not last: %q", argv)
	}
	// The ended session is dropped so the new one takes its place.
	if !slices.Contains(f.terms.forgot, a.SessionId) {
		t.Fatalf("old session not forgotten: %v", f.terms.forgot)
	}
	// Its settings file exists again for the new session.
	if _, err := os.Stat(argsAfter(argv, "--settings")); err != nil {
		t.Fatalf("settings file: %v", err)
	}

	// Plain restart of a stopped agent: no --resume, the old id is dropped.
	f.svc.Stop(ctx, a.Id)
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	r = restartCall(c, a.Id, false)
	if r.GetAgent() == nil || r.GetAgent().CliSessionId != "" {
		t.Fatalf("restart: %v", r)
	}
	argv = f.terms.last().Argv
	if slices.Contains(argv, "--resume") || slices.Contains(argv, "--continue") || argsAfter(argv, "--model") != "opus" {
		t.Fatalf("restart argv %q", argv)
	}

	// Without a known id: --continue, and the agent says so.
	f.svc.Stop(ctx, a.Id)
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	r = restartCall(c, a.Id, true)
	if r.GetAgent().GetStatusDetail() != continueDetail || !slices.Contains(f.terms.last().Argv, "--continue") {
		t.Fatalf("continue: %v argv %q", r, f.terms.last().Argv)
	}
}

func TestRestartKeepsSkipModeAndCwd(t *testing.T) {
	fakeCLIs(t, "claude", "codex")
	f := newFixture(t)
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	ctx := context.Background()
	cwd := t.TempDir()

	// Instant agent skipping prompts: restarted in the same cwd, still skipping,
	// even after the machine setting changed.
	a := f.start(t, &avenv1.StartAgentRequest{Instant: true, Cwd: cwd, Kind: KindClaudeCode})
	f.svc.Stop(ctx, a.Id)
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	setSkip(t, c, false)
	r := restartCall(c, a.Id, false)
	o := f.terms.last()
	if !r.GetAgent().GetSkipPermissions() || count(o.Argv, ClaudeSkipPermissionsFlag) != 1 || o.Cwd != cwd || !o.Instant || o.WorktreeID != "" {
		t.Fatalf("instant restart %v opts %+v", r, o)
	}

	// Codex (UNVERIFIED argv): `codex resume ... --last`, its own skip flag.
	setSkip(t, c, true)
	x := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindCodex})
	f.terms.exit(x.SessionId, 0)
	f.waitStatus(t, x.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	if r := restartCall(c, x.Id, true); r.GetAgent() == nil {
		t.Fatalf("codex resume: %v", r)
	}
	argv := f.terms.last().Argv
	if argv[0] != "codex" || argv[1] != "resume" || argv[len(argv)-1] != "--last" || count(argv, CodexSkipPermissionsFlag) != 1 {
		t.Fatalf("codex resume argv %q", argv)
	}

	// Kinds that cannot resume are refused; a shell restarts with its argv.
	sh := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindShell, Argv: []string{"make", "test"}})
	f.terms.exit(sh.SessionId, 2)
	f.waitStatus(t, sh.Id, avenv1.AgentStatus_AGENT_STATUS_ERROR)
	if sh.Resumable {
		t.Fatal("shell is resumable")
	}
	if r := restartCall(c, sh.Id, true); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("shell resume: %v", r)
	}
	if r := restartCall(c, sh.Id, false); r.GetAgent() == nil || !slices.Equal(f.terms.last().Argv, []string{"make", "test"}) {
		t.Fatalf("shell restart: %v argv %q", r, f.terms.last().Argv)
	}
}

func TestResumeRefusesMissingTranscript(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	_ = f.svc.ReportHook(ctx, a.Id, "SessionStart", []byte(`{"session_id":"s1","transcript_path":"/nonexistent/s1.jsonl"}`))
	f.terms.exit(a.SessionId, 0)
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	if _, err := f.svc.Restart(ctx, &avenv1.RestartAgentRequest{AgentId: a.Id, Resume: true}); err == nil || !strings.Contains(err.Error(), "no conversation") {
		t.Fatalf("resume without transcript: %v", err)
	}
	// Still ended, and a plain restart works.
	if got, _ := f.svc.Get(ctx, a.Id); got.Status != avenv1.AgentStatus_AGENT_STATUS_DONE {
		t.Fatalf("status after refusal: %v", got.Status)
	}
	if _, err := f.svc.Restart(ctx, &avenv1.RestartAgentRequest{AgentId: a.Id}); err != nil {
		t.Fatal(err)
	}
}

func TestEndedByRestartAfterDaemonRestart(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	live := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	_ = f.svc.ReportHook(ctx, live.Id, "SessionStart", []byte(`{"session_id":"s-live"}`))

	terms := newFakeTerms()
	svc, err := New(ctx, f.db, f.bus, terms, Options{DataDir: f.data})
	if err != nil {
		t.Fatal(err)
	}
	a, _ := svc.Get(ctx, live.Id)
	if !a.EndedByRestart || a.Status != avenv1.AgentStatus_AGENT_STATUS_ERROR || a.CliSessionId != "s-live" {
		t.Fatalf("after restart: %v", a)
	}
	// Not restarted automatically.
	if len(terms.created) != 0 {
		t.Fatalf("auto-restarted: %v", terms.created)
	}
	// The next daemon start clears the mark: only the latest restart counts.
	svc2, err := New(ctx, f.db, f.bus, newFakeTerms(), Options{DataDir: f.data})
	if err != nil {
		t.Fatal(err)
	}
	if a, _ := svc2.Get(ctx, live.Id); a.EndedByRestart {
		t.Fatalf("mark kept across two restarts: %v", a)
	}
	// Resuming clears it too.
	svc.db.ExecContext(ctx, `UPDATE agents SET ended_by_restart = 1 WHERE id = ?`, live.Id)
	b, err := svc.Restart(ctx, &avenv1.RestartAgentRequest{AgentId: live.Id, Resume: true})
	if err != nil {
		t.Fatal(err)
	}
	if b.EndedByRestart || argsAfter(terms.last().Argv, "--resume") != "s-live" {
		t.Fatalf("resumed: %v argv %q", b, terms.last().Argv)
	}
}

// SessionEnd marks an agent DONE while its PTY may still be open. A restart
// then gets a new session; the old session's late output and exit leave the
// new run (its status and launch files) alone. A StopFailure ERROR is not
// an ended agent: its CLI still runs, so a restart is refused.
func TestRestartIgnoresTheReplacedSession(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()

	failing := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	_ = f.svc.ReportHook(ctx, failing.Id, "StopFailure", []byte(`{"error":"rate_limit"}`))
	f.waitStatus(t, failing.Id, avenv1.AgentStatus_AGENT_STATUS_ERROR)
	if _, err := f.svc.Restart(ctx, &avenv1.RestartAgentRequest{AgentId: failing.Id}); err == nil || !strings.Contains(err.Error(), "still running") {
		t.Fatalf("restart after StopFailure: %v", err)
	}

	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	_ = f.svc.ReportHook(ctx, a.Id, "SessionEnd", []byte(`{"reason":"other"}`))
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
	b, err := f.svc.Restart(ctx, &avenv1.RestartAgentRequest{AgentId: a.Id})
	if err != nil {
		t.Fatal(err)
	}
	settings := argsAfter(f.terms.last().Argv, "--settings")

	// The old PTY prints, then exits non-zero, after the restart.
	f.terms.output(a.SessionId, "bye\n")
	f.terms.exit(a.SessionId, 1)
	time.Sleep(100 * time.Millisecond)
	got, _ := f.svc.Get(ctx, a.Id)
	if got.SessionId != b.SessionId || got.Status != avenv1.AgentStatus_AGENT_STATUS_STARTING {
		t.Fatalf("old session's exit changed the new run: %v", got)
	}
	if _, err := os.Stat(settings); err != nil {
		t.Fatalf("old session's exit removed the new run's settings: %v", err)
	}
	// The new session's own exit still ends it.
	f.terms.exit(b.SessionId, 0)
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
}

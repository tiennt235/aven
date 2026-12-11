//go:build !windows

package assistant

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// newRemoteHarness is the assistant of a remote machine's daemon ("devbox",
// avend serve --remote). Its machines service still lists machines and a
// Remote is set, so the tests show that neither is used.
func newRemoteHarness(t *testing.T) (*harness, *recorder) {
	t.Helper()
	rec := &recorder{}
	h := newHarness(t, harnessOpts{register: actionWorkspace(t, t.TempDir(), "", rec), onRemote: true})
	h.s.opts.Remote = remoteRecorder{rec}
	h.s.opts.Events = rec
	return h, rec
}

// On a remote daemon the tools see that machine only.
func TestRemoteDaemonToolsSeeThisMachineOnly(t *testing.T) {
	h, rec := newRemoteHarness(t)
	r, _ := h.liveRun(t)
	ok := func(name, args string) string {
		t.Helper()
		text, isErr := h.tool(t, r, name, args)
		if isErr {
			t.Fatalf("%s(%s): %s", name, args, text)
		}
		return text
	}
	fail := func(name, args, want string) {
		t.Helper()
		text, isErr := h.tool(t, r, name, args)
		if !isErr || !strings.Contains(text, want) {
			t.Errorf("%s(%s) = %q (error %v), want error with %q", name, args, text, isErr, want)
		}
	}

	if got := ok("list_machines", `{}`); got != `[{"name":"devbox","kind":"remote (this machine; no other machine is reachable from here)","connected":true,"os":"`+h.s.opts.OS+`"}]` {
		t.Errorf("machines %s", got)
	}
	// Empty, "local" and the machine's own name mean this machine; nothing else.
	for _, m := range []string{"", "local", "devbox", "DEVBOX"} {
		got := ok("list_projects", `{"machine":"`+m+`"}`)
		if got != `[{"machine":"devbox (this machine)","items":[{"id":"prj_1","name":"zebra","path":"/src/zebra","default_branch":"main"}]}]` {
			t.Errorf("projects %q: %s", m, got)
		}
	}
	for _, m := range []string{"buildbox", "mch_1", "host"} {
		fail("list_projects", `{"machine":"`+m+`"}`, `is not reachable from here: this assistant runs on the remote machine "devbox"`)
		fail("get_agent_output", `{"machine":"`+m+`","agent":"agt_1"}`, "not reachable from here")
		fail("start_agent", `{"machine":"`+m+`","worktree":"auth-fix","kind":"claude-code","prompt":"go"}`, "not reachable from here")
	}
	if got := ok("list_ports", `{}`); strings.Contains(got, "forwards") || !strings.Contains(got, `"port":5173`) {
		t.Errorf("ports %s", got)
	}
	fail("start_port_forward", `{"machine":"buildbox","port":3000}`, "port forwards run on the host")
	fail("start_port_forward", `{"port":3000}`, "port forwards run on the host")

	// Cards run on this daemon.
	p := h.propose(t, r, "start_agent", `{"worktree":"auth-fix","kind":"claude-code","prompt":"go"}`)
	if p.Machine != "devbox (this machine)" {
		t.Errorf("card machine %q", p.Machine)
	}
	if a := h.resolve(p.ActionID, true).GetAssistantAction(); a.GetStatus() != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE || a.GetMachineId() != "" {
		t.Errorf("run: %v", a)
	}
	for _, f := range rec.ran() {
		if f.GetStartAgent() == nil {
			t.Errorf("ran %v", f)
		}
	}
}

// A paired phone on a remote daemon keeps its limits when it clicks Run.
func TestRemoteDaemonPairedDeviceRun(t *testing.T) {
	h, rec := newRemoteHarness(t)
	r, _ := h.liveRun(t)
	p := h.propose(t, r, "start_agent", `{"worktree":"auth-fix","kind":"claude-code","prompt":"go"}`)
	device := rpc.WithOrigin(context.Background(), rpc.Origin{Remote: true, DeviceID: "dev_phone"})
	a, err := h.s.Resolve(device, &avenv1.ResolveAssistantActionRequest{ActionId: p.ActionID, Run: true})
	if err != nil {
		t.Fatal(err)
	}
	if a.Status != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_FAILED || a.Error != errDeviceRefused.Message || len(rec.ran()) != 0 {
		t.Errorf("device run: %v, ran %v", a, rec.ran())
	}
}

// A phone's Run that its host forwards arrives on the remote's local
// socket, marked for the phone: the phone's limits still apply there, and
// the host's own Run is not limited.
func TestRemoteDaemonForwardedDeviceRun(t *testing.T) {
	h, rec := newRemoteHarness(t)
	r, _ := h.liveRun(t)
	p := h.propose(t, r, "start_agent", `{"worktree":"auth-fix","kind":"claude-code","prompt":"go"}`)
	f := h.c.Call(&avenv1.ClientFrame{
		ForwardedFor: &avenv1.ForwardedFor{DeviceId: "dev_phone"},
		Call:         &avenv1.ClientFrame_ResolveAssistantAction{ResolveAssistantAction: &avenv1.ResolveAssistantActionRequest{ActionId: p.ActionID, Run: true}},
	})
	if a := f.GetAssistantAction(); a.GetStatus() != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_FAILED || a.GetError() != errDeviceRefused.Message || len(rec.ran()) != 0 {
		t.Errorf("forwarded device run: %v, ran %v", f, rec.ran())
	}
	p = h.propose(t, r, "start_agent", `{"worktree":"auth-fix","kind":"claude-code","prompt":"go"}`)
	if a := h.resolve(p.ActionID, true).GetAssistantAction(); a.GetStatus() != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE || len(rec.ran()) != 1 {
		t.Errorf("host run: %v", a)
	}
}

// Settings belong to each daemon and say where the assistant runs.
func TestRemoteDaemonSettings(t *testing.T) {
	host := newHarness(t, harnessOpts{})
	remote, _ := newRemoteHarness(t)
	get := func(h *harness) *avenv1.AssistantSettings {
		return h.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetAssistantSettings{GetAssistantSettings: &avenv1.GetAssistantSettingsRequest{}}}).GetAssistantSettings()
	}
	if s := get(remote); s.Cli != CLIClaude || s.Model != "" || s.Machine != "devbox" || !s.Remote {
		t.Errorf("remote default %v", s)
	}
	if s := get(host); s.Machine != "devbox" || s.Remote {
		t.Errorf("host default %v", s)
	}
	set := remote.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAssistantSettings{SetAssistantSettings: &avenv1.SetAssistantSettingsRequest{Cli: CLICodex, Model: "gpt-5"}}})
	if s := set.GetAssistantSettings(); s.Cli != CLICodex || !s.Remote || s.Machine != "devbox" {
		t.Errorf("set %v", set)
	}
	if s := get(host); s.Cli != CLIClaude || s.Model != "" {
		t.Errorf("host changed with the remote: %v", s)
	}
}

// The system prompt names the machine and says others are not reachable.
func TestRemoteDaemonSystemPrompt(t *testing.T) {
	h, _ := newRemoteHarness(t)
	if _, _, _, done, errMsg := kinds(first(h.events(h.send("", "which projects?")))); errMsg != "" || done == nil {
		t.Fatalf("err %q", errMsg)
	}
	sys, _ := flagValue(readArgs(t, h.dir), "--system-prompt")
	for _, want := range []string{`You run on the remote machine "devbox"`, "The host and other machines are not reachable from here", "empty means the machine you run on"} {
		if !strings.Contains(sys, want) {
			t.Errorf("system prompt lacks %q:\n%s", want, sys)
		}
	}
	if strings.Contains(sys, "The host machine is") {
		t.Errorf("system prompt calls this machine the host:\n%s", sys)
	}
}

// A missing or logged-out CLI on a remote is an error event that says
// where to fix it, not a crash.
func TestRemoteDaemonCLIErrors(t *testing.T) {
	h, _ := newRemoteHarness(t)
	evs, end := h.events(h.send("", "FAIL please"))
	_, _, _, done, errMsg := kinds(evs)
	if end.GetError() != nil || done != nil || !strings.Contains(errMsg, "Not logged in") || !strings.Contains(errMsg, "log in on devbox: connect to it over SSH and run `claude` once") {
		t.Errorf("not logged in: %q", errMsg)
	}

	h2 := newHarness(t, harnessOpts{claude: filepath.Join(t.TempDir(), "no-such-claude"), onRemote: true})
	evs, end = h2.events(h2.send("", "hi"))
	_, _, _, _, errMsg = kinds(evs)
	if end.GetError() != nil || !strings.Contains(errMsg, "not found on PATH on devbox: connect to devbox over SSH, install it there and log in first") {
		t.Errorf("missing CLI: %q", errMsg)
	}
}

//go:build !windows

package machines

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"syscall"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// upgradeFixture is one SSH box and the hosts (host avends of different
// versions) that connect to it in turn.
type upgradeFixture struct {
	t    *testing.T
	root string
	fx   *sshdFixture
}

func newUpgradeFixture(t *testing.T) *upgradeFixture {
	if testing.Short() {
		t.Skip("end-to-end SSH test skipped in -short mode")
	}
	root, err := os.MkdirTemp("", "avu")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	fx := testSSHD(t, root)
	t.Setenv("SSH_AUTH_SOCK", "")
	return &upgradeFixture{t: t, root: root, fx: fx}
}

// upgradeHost is a host avend connected to the box.
type upgradeHost struct {
	t   *testing.T
	c   *client
	svc *Service
	m   string
	ids uint64
}

// host starts a host avend of version v (built with ldflags) and connects
// it to the box; tune adjusts the service before it connects.
func (u *upgradeFixture) host(v string, tune func(*Service), ldflags ...string) *upgradeHost {
	t := u.t
	bin := filepath.Join(u.root, "bin-"+v)
	buildAvend(t, bin, v, ldflags...)
	svc, bus := newService(t, Options{BinaryDir: bin, Version: v, SSHDir: u.fx.sshDir})
	if tune != nil {
		tune(svc)
	}
	srv := rpc.NewTestServer(t)
	bus.Register(srv)
	svc.Register(srv)
	srv.SetRouter(svc)
	c := dial(t, serve(t, srv))
	m := c.call(&avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_AddMachine{AddMachine: &avenv1.AddMachineRequest{
		Name: "box", Target: &avenv1.AddMachineRequest_Ssh{Ssh: &avenv1.SshTarget{Host: "testbox"}}, Connect: true,
	}}}).GetMachine()
	c.connected(m.GetId())
	return &upgradeHost{t: t, c: c, svc: svc, m: m.GetId(), ids: 100}
}

func (h *upgradeHost) call(f *avenv1.ClientFrame) *avenv1.ServerFrame {
	h.ids++
	f.Id = h.ids
	return h.c.call(f)
}

// remote calls the box's daemon through the host.
func (h *upgradeHost) remote(f *avenv1.ClientFrame) *avenv1.ServerFrame {
	f.Machine = h.m
	return h.call(f)
}

func (h *upgradeHost) info() *avenv1.GetInfoResponse {
	return h.remote(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}).GetGetInfo()
}

func (h *upgradeHost) machine() *avenv1.Machine {
	h.t.Helper()
	for _, m := range h.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListMachines{ListMachines: &avenv1.ListMachinesRequest{}}}).GetMachineList().GetMachines() {
		if m.GetId() == h.m {
			return m
		}
	}
	h.t.Fatal("machine gone")
	return nil
}

// connectedMachine waits until the machine is connected again and cond holds.
func (h *upgradeHost) waitMachine(what string, cond func(*avenv1.Machine) bool) *avenv1.Machine {
	h.t.Helper()
	var m *avenv1.Machine
	waitFor(h.t, what, func() bool {
		m = h.machine()
		return m.GetState() == avenv1.MachineState_MACHINE_STATE_CONNECTED && cond(m)
	})
	return m
}

func (h *upgradeHost) startSleep() string {
	h.t.Helper()
	s := h.remote(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		Argv: []string{"sleep", "300"},
	}}}).GetSession()
	if s.GetId() == "" {
		h.t.Fatal("create_session on remote failed")
	}
	return s.GetId()
}

func (h *upgradeHost) kill(id string) {
	h.remote(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: id}}})
}

func (h *upgradeHost) disconnect() {
	h.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_DisconnectMachine{DisconnectMachine: &avenv1.DisconnectMachineRequest{MachineId: h.m}}})
}

func (h *upgradeHost) reconnect() {
	h.disconnect()
	h.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ConnectMachine{ConnectMachine: &avenv1.ConnectMachineRequest{MachineId: h.m}}})
	h.c.connected(h.m)
}

func (h *upgradeHost) sessionRunning(id string) bool {
	for _, s := range h.remote(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}}).GetSessionList().GetSessions() {
		if s.GetId() == id {
			return s.GetState() == avenv1.SessionState_SESSION_STATE_RUNNING
		}
	}
	return false
}

func killPid(t *testing.T, pid uint32) {
	t.Cleanup(func() { syscall.Kill(int(pid), syscall.SIGKILL) })
}

func waitExit(t *testing.T, pid uint32) {
	t.Helper()
	waitFor(t, "the old remote daemon to exit", func() bool { return syscall.Kill(int(pid), 0) != nil })
}

const withoutUpgrade = "-X main.withoutUpgrade=1"

// noDrain keeps a waiting daemon from being restarted by the drain.
func noDrain(s *Service) { s.drainPoll = time.Hour }

// A host that updated meets the old daemon with a terminal running: it
// upgrades it in place (same pid, the terminal keeps running) and says so
// on the machine.
func TestEndToEndSSHUpgradesBusyRemoteDaemonInPlace(t *testing.T) {
	u := newUpgradeFixture(t)
	h1 := u.host("e2e-v1", nil)
	old := h1.info()
	killPid(t, old.GetPid())
	sess := h1.startSleep()
	h1.disconnect()

	h2 := u.host("e2e-v2", noDrain)
	info := h2.info()
	if info.GetVersion() != "e2e-v2" || info.GetPid() != old.GetPid() || info.GetLastHandoff().GetFromVersion() != "e2e-v1" {
		t.Fatalf("remote daemon not upgraded in place: %v (old pid %d)", info, old.GetPid())
	}
	if !h2.sessionRunning(sess) {
		t.Fatal("the terminal did not survive the in-place upgrade")
	}
	m := h2.machine()
	up := m.GetDaemonUpdate()
	if m.GetDaemonVersion() != "e2e-v2" || up.GetState() != avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_UPGRADED ||
		!up.GetKept() || up.GetFromVersion() != "e2e-v1" || up.GetToVersion() != "e2e-v2" {
		t.Fatalf("machine after in-place upgrade = %v", m)
	}
	h2.kill(sess)
}

// A daemon from before upgrade_daemon (UNIMPLEMENTED) with a terminal
// running is kept, the machine says it waits; once idle, the next connect
// replaces it (the idle path).
func TestEndToEndSSHUpgradesIdleRemoteDaemon(t *testing.T) {
	u := newUpgradeFixture(t)
	h1 := u.host("e2e-v1", nil, withoutUpgrade)
	old := h1.info()
	killPid(t, old.GetPid())
	sess := h1.startSleep()
	h1.disconnect()

	h2 := u.host("e2e-v2", noDrain)
	if info := h2.info(); info.GetVersion() != "e2e-v1" || info.GetPid() != old.GetPid() {
		t.Fatalf("busy remote daemon was replaced: %v (old pid %d)", info, old.GetPid())
	}
	if _, err := os.Stat(filepath.Join(u.fx.remoteHome, ".aven", "bin", "avend-e2e-v2")); err != nil {
		t.Fatalf("new binary not uploaded: %v", err)
	}
	up := h2.machine().GetDaemonUpdate()
	if up.GetState() != avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_WAITING || up.GetTerminals() != 1 || up.GetAgents() != 0 ||
		up.GetError() != "" || up.GetFromVersion() != "e2e-v1" || up.GetToVersion() != "e2e-v2" {
		t.Fatalf("update of a daemon without upgrade_daemon = %v", up)
	}

	// The session ends; the next connect upgrades the daemon.
	h2.kill(sess)
	waitFor(t, "the remote session to exit", func() bool { return !h2.sessionRunning(sess) })
	h2.reconnect()
	info := h2.info()
	if info.GetVersion() != "e2e-v2" || info.GetPid() == old.GetPid() {
		t.Fatalf("idle remote daemon not upgraded: %v (old pid %d)", info, old.GetPid())
	}
	killPid(t, info.GetPid())
	waitExit(t, old.GetPid())
	if up := h2.machine().GetDaemonUpdate(); up != nil {
		t.Fatalf("update after the idle upgrade = %v", up)
	}
	// Up to date: nothing to restart.
	if f := h2.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RestartMachineDaemon{RestartMachineDaemon: &avenv1.RestartMachineDaemonRequest{MachineId: h2.m}}}); errCode(f) != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("restart an up-to-date daemon = %v", f)
	}
}

// While connected, a waiting daemon is restarted on the new build once its
// last terminal ends; a terminal started right before the restart keeps it.
func TestEndToEndSSHRestartsWaitingRemoteDaemonWhenIdle(t *testing.T) {
	u := newUpgradeFixture(t)
	h1 := u.host("e2e-v1", nil, withoutUpgrade)
	old := h1.info()
	killPid(t, old.GetPid())
	first := h1.startSleep()
	h1.disconnect()

	var h2 *upgradeHost
	var second atomic.Value
	var recounts atomic.Int32
	h2 = u.host("e2e-v2", func(s *Service) {
		s.drainPoll = 100 * time.Millisecond
		s.beforeRestart = func() {
			// The first time the drain finds it idle, a terminal starts
			// before the recount.
			if recounts.Add(1) == 1 {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				resp, err := s.Call(ctx, h2.m, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{Argv: []string{"sleep", "300"}}}})
				if err != nil || resp.GetSession().GetId() == "" {
					t.Errorf("create_session before the recount: %v %v", resp, err)
					return
				}
				second.Store(resp.GetSession().GetId())
			}
		}
	})
	h2.waitMachine("the machine to wait", func(m *avenv1.Machine) bool {
		return m.GetDaemonUpdate().GetState() == avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_WAITING
	})

	h2.kill(first)
	waitFor(t, "the drain to recount", func() bool { return recounts.Load() >= 1 && second.Load() != nil })
	m := h2.waitMachine("the new terminal to be counted", func(m *avenv1.Machine) bool {
		return m.GetDaemonUpdate().GetTerminals() == 1
	})
	if m.GetDaemonUpdate().GetState() != avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_WAITING {
		t.Fatalf("machine after a terminal started before the restart = %v", m)
	}
	if info := h2.info(); info.GetPid() != old.GetPid() || info.GetVersion() != "e2e-v1" {
		t.Fatalf("daemon restarted with a terminal running: %v", info)
	}

	h2.kill(second.Load().(string))
	m = h2.waitMachine("the idle daemon to restart on the new build", func(m *avenv1.Machine) bool {
		return m.GetDaemonVersion() == "e2e-v2"
	})
	if m.GetDaemonUpdate() != nil {
		t.Fatalf("update after the restart = %v", m.GetDaemonUpdate())
	}
	info := h2.info()
	killPid(t, info.GetPid())
	if info.GetPid() == old.GetPid() {
		t.Fatalf("same daemon after the restart: %v", info)
	}
	waitExit(t, old.GetPid())
}

// Restart now stops the waiting daemon's terminals and restarts it; a
// restart that comes back with the old build is an error on the machine
// and is not retried by itself.
func TestEndToEndSSHRemoteRestartStillOld(t *testing.T) {
	u := newUpgradeFixture(t)
	h1 := u.host("e2e-v1", nil, withoutUpgrade)
	old := h1.info()
	killPid(t, old.GetPid())
	h1.startSleep()
	h1.disconnect()

	var stops atomic.Int32
	h2 := u.host("e2e-v2", func(s *Service) {
		s.drainPoll = 50 * time.Millisecond
		// The stop "works" but the daemon stays: the reconnect finds it.
		s.stopPid = func(context.Context, *ssh.Client, uint32) error { stops.Add(1); return nil }
	})
	h2.waitMachine("the machine to wait", func(m *avenv1.Machine) bool {
		return m.GetDaemonUpdate().GetState() == avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_WAITING
	})
	if r := h2.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RestartMachineDaemon{RestartMachineDaemon: &avenv1.RestartMachineDaemonRequest{MachineId: h2.m}}}); r.GetMachine() == nil {
		t.Fatalf("restart_machine_daemon = %v", r)
	}
	m := h2.waitMachine("the restart to fail", func(m *avenv1.Machine) bool {
		return m.GetDaemonUpdate().GetState() == avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_FAILED
	})
	if !strings.Contains(m.GetDaemonUpdate().GetError(), "still e2e-v1") {
		t.Fatalf("failed update = %v", m.GetDaemonUpdate())
	}
	time.Sleep(500 * time.Millisecond) // ten drain periods: nothing may retry
	if n := stops.Load(); n != 1 {
		t.Fatalf("daemon stopped %d times; want 1", n)
	}
	if m := h2.machine(); m.GetDaemonUpdate().GetState() != avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_FAILED ||
		m.GetState() != avenv1.MachineState_MACHINE_STATE_CONNECTED {
		t.Fatalf("machine after a failed restart = %v", m)
	}
}

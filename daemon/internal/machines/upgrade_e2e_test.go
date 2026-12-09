//go:build !windows

package machines

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// After the host updates, its avend uploads the new binary, but the remote
// may still run the old daemon (detached, it outlives the connection).
// Connecting replaces it when no session runs there, and keeps it while one
// does.
func TestEndToEndSSHUpgradesIdleRemoteDaemon(t *testing.T) {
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

	// host starts a host avend of version v and connects it to the box.
	host := func(v string) (*client, string) {
		bin := filepath.Join(root, "bin-"+v)
		buildAvend(t, bin, v)
		svc, bus := newService(t, Options{BinaryDir: bin, Version: v, SSHDir: fx.sshDir})
		srv := rpc.NewTestServer(t)
		bus.Register(srv)
		svc.Register(srv)
		srv.SetRouter(svc)
		c := dial(t, serve(t, srv))
		m := c.call(&avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_AddMachine{AddMachine: &avenv1.AddMachineRequest{
			Name: "box", Target: &avenv1.AddMachineRequest_Ssh{Ssh: &avenv1.SshTarget{Host: "testbox"}}, Connect: true,
		}}}).GetMachine()
		c.connected(m.GetId())
		return c, m.GetId()
	}
	remoteInfo := func(c *client, id uint64, m string) *avenv1.GetInfoResponse {
		return c.call(getInfo(id, m)).GetGetInfo()
	}
	reconnect := func(c *client, id uint64, m string) {
		c.call(&avenv1.ClientFrame{Id: id, Call: &avenv1.ClientFrame_DisconnectMachine{DisconnectMachine: &avenv1.DisconnectMachineRequest{MachineId: m}}})
		c.call(&avenv1.ClientFrame{Id: id + 1, Call: &avenv1.ClientFrame_ConnectMachine{ConnectMachine: &avenv1.ConnectMachineRequest{MachineId: m}}})
		c.connected(m)
	}

	// Version 1 starts the remote daemon and a long-running session there.
	c1, m1 := host("e2e-v1")
	old := remoteInfo(c1, 2, m1)
	oldPid := int(old.GetPid())
	t.Cleanup(func() { syscall.Kill(oldPid, syscall.SIGKILL) })
	sess := c1.call(&avenv1.ClientFrame{Id: 3, Machine: m1, Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		Argv: []string{"sleep", "300"}, Cwd: fx.remoteHome,
	}}}).GetSession()
	if sess.GetId() == "" {
		t.Fatal("create_session on remote failed")
	}
	c1.call(&avenv1.ClientFrame{Id: 4, Call: &avenv1.ClientFrame_DisconnectMachine{DisconnectMachine: &avenv1.DisconnectMachineRequest{MachineId: m1}}})

	// Version 2 meets the old daemon with a session running: it stays.
	c2, m2 := host("e2e-v2")
	if info := remoteInfo(c2, 2, m2); info.GetVersion() != "e2e-v1" || int(info.GetPid()) != oldPid {
		t.Fatalf("busy remote daemon was replaced: %v (old pid %d)", info, oldPid)
	}
	if _, err := os.Stat(filepath.Join(fx.remoteHome, ".aven", "bin", "avend-e2e-v2")); err != nil {
		t.Fatalf("new binary not uploaded: %v", err)
	}

	// The session ends; the next connect upgrades the daemon.
	c2.call(&avenv1.ClientFrame{Id: 3, Machine: m2, Call: &avenv1.ClientFrame_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: sess.GetId()}}})
	waitFor(t, "the remote session to exit", func() bool {
		list := c2.call(&avenv1.ClientFrame{Id: 4, Machine: m2, Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}}).GetSessionList()
		for _, s := range list.GetSessions() {
			if s.GetState() == avenv1.SessionState_SESSION_STATE_RUNNING {
				return false
			}
		}
		return true
	})
	reconnect(c2, 5, m2)
	info := remoteInfo(c2, 7, m2)
	if info.GetVersion() != "e2e-v2" || int(info.GetPid()) == oldPid {
		t.Fatalf("idle remote daemon not upgraded: %v (old pid %d)", info, oldPid)
	}
	newPid := int(info.GetPid())
	t.Cleanup(func() { syscall.Kill(newPid, syscall.SIGKILL) })
	deadline := time.Now().Add(5 * time.Second)
	for syscall.Kill(oldPid, 0) == nil {
		if time.Now().After(deadline) {
			t.Fatal("old remote daemon still running")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

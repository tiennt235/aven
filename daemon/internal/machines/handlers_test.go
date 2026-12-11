package machines

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"golang.org/x/crypto/ssh"
)

func TestMachineRegistry(t *testing.T) {
	svc, bus := newService(t, Options{})
	srv := rpc.NewTestServer(t)
	bus.Register(srv)
	svc.Register(srv)
	c := rpc.StartTest(t, srv)

	evctx, stopEvents := context.WithCancel(context.Background())
	defer stopEvents()
	events := bus.Subscribe(evctx) // subscribed before anything happens
	nextEvent := func() *avenv1.Event {
		select {
		case e := <-events:
			return e
		case <-time.After(60 * time.Second):
			t.Fatal("no event")
			return nil
		}
	}

	add := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddMachine{AddMachine: &avenv1.AddMachineRequest{
		Target: &avenv1.AddMachineRequest_Ssh{Ssh: &avenv1.SshTarget{Host: " devbox ", Port: 2222}},
	}}}).GetMachine()
	if add.GetName() != "devbox" || add.GetSsh().GetHost() != "devbox" || add.GetSsh().GetPort() != 2222 ||
		add.GetState() != avenv1.MachineState_MACHINE_STATE_DISCONNECTED || add.GetKind() != avenv1.MachineKind_MACHINE_KIND_SSH {
		t.Fatalf("add_machine = %v", add)
	}
	if e := nextEvent().GetMachineUpserted(); e.GetId() != add.GetId() {
		t.Fatalf("upsert event = %v", e)
	}

	coder := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddMachine{AddMachine: &avenv1.AddMachineRequest{
		Name: "ws", Target: &avenv1.AddMachineRequest_Coder{Coder: &avenv1.CoderTarget{DeploymentUrl: "https://coder.example", Workspace: "w"}},
	}}}).GetMachine()
	if coder.GetKind() != avenv1.MachineKind_MACHINE_KIND_CODER || coder.GetCoder().GetWorkspace() != "w" {
		t.Fatalf("add coder = %v", coder)
	}
	// Without the coder CLI, connecting is an error state with a hint.
	t.Setenv("PATH", t.TempDir())
	cm := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ConnectMachine{ConnectMachine: &avenv1.ConnectMachineRequest{MachineId: coder.GetId()}}}).GetMachine()
	if cm.GetState() != avenv1.MachineState_MACHINE_STATE_ERROR || !strings.Contains(cm.GetStateDetail(), "install the coder CLI and run coder login") {
		t.Fatalf("connect coder without CLI = %v", cm)
	}

	bad := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddMachine{AddMachine: &avenv1.AddMachineRequest{Name: "x"}}})
	if errCode(bad) != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("add without target = %v", bad)
	}

	list := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListMachines{ListMachines: &avenv1.ListMachinesRequest{}}}).GetMachineList().GetMachines()
	if len(list) != 2 || list[0].GetId() != add.GetId() || list[1].GetId() != coder.GetId() {
		t.Fatalf("list_machines = %v", list)
	}

	if f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveMachine{RemoveMachine: &avenv1.RemoveMachineRequest{MachineId: add.GetId()}}}); f.GetOk() == nil {
		t.Fatalf("remove_machine = %v", f)
	}
	for {
		e := nextEvent()
		if e.GetMachineRemoved() == add.GetId() {
			break
		}
	}
	if f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RemoveMachine{RemoveMachine: &avenv1.RemoveMachineRequest{MachineId: add.GetId()}}}); errCode(f) != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("remove twice = %v", f)
	}
	if ms, _ := svc.List(context.Background()); len(ms) != 1 {
		t.Fatalf("after remove: %v", ms)
	}
}

func TestRestartMachineDaemonNeedsConnection(t *testing.T) {
	svc, bus := newService(t, Options{})
	srv := rpc.NewTestServer(t)
	bus.Register(srv)
	svc.Register(srv)
	c := rpc.StartTest(t, srv)
	restart := func(id string) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RestartMachineDaemon{RestartMachineDaemon: &avenv1.RestartMachineDaemonRequest{MachineId: id}}})
	}
	if f := restart("m_none"); errCode(f) != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("restart unknown machine = %v", f)
	}
	m := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddMachine{AddMachine: &avenv1.AddMachineRequest{
		Target: &avenv1.AddMachineRequest_Ssh{Ssh: &avenv1.SshTarget{Host: "devbox"}},
	}}}).GetMachine()
	if f := restart(m.GetId()); errCode(f) != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND || !strings.Contains(f.GetError().GetMessage(), "not connected") {
		t.Fatalf("restart disconnected machine = %v", f)
	}
}

func TestConnectUnknownHostIsError(t *testing.T) {
	// A host that is not in known_hosts must fail without trusting it.
	sshDir := t.TempDir()
	t.Setenv("SSH_AUTH_SOCK", "")
	ln := startFakeSSHServer(t)
	svc, _ := newService(t, Options{SSHDir: sshDir})
	writeTestKey(t, sshDir)
	m, err := svc.Add(context.Background(), &avenv1.AddMachineRequest{
		Target: &avenv1.AddMachineRequest_Ssh{Ssh: &avenv1.SshTarget{Host: "127.0.0.1", Port: ln}}, Connect: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	if m.GetState() != avenv1.MachineState_MACHINE_STATE_ERROR || !strings.Contains(m.GetStateDetail(), "connect once with `ssh 127.0.0.1`") {
		t.Fatalf("unknown host: %v", m)
	}
	if _, err := os.Stat(filepath.Join(sshDir, "known_hosts")); !os.IsNotExist(err) {
		t.Fatalf("known_hosts was written: %v", err)
	}
}

func TestListSSHConfigHosts(t *testing.T) {
	sshDir := t.TempDir()
	cfg := `Host devbox devbox-alt
  HostName 10.0.0.5
  Port 2200
  User alice

Host *.corp !bad.corp
  User corp

Host gpu
  ProxyJump devbox

Host *
  User everyone
`
	if err := os.WriteFile(filepath.Join(sshDir, "config"), []byte(cfg), 0o600); err != nil {
		t.Fatal(err)
	}
	svc, _ := newService(t, Options{SSHDir: sshDir})
	hosts, err := svc.SSHConfigHosts()
	if err != nil {
		t.Fatal(err)
	}
	got := map[string]*avenv1.SshConfigHost{}
	for _, h := range hosts {
		got[h.GetAlias()] = h
	}
	if len(hosts) != 3 || got["devbox"] == nil || got["devbox-alt"] == nil || got["gpu"] == nil {
		t.Fatalf("hosts = %v", hosts)
	}
	if d := got["devbox"]; d.GetHostname() != "10.0.0.5" || d.GetPort() != 2200 || d.GetUser() != "alice" {
		t.Fatalf("devbox = %v", d)
	}
	if g := got["gpu"]; g.GetHostname() != "gpu" || g.GetPort() != 22 || g.GetUser() != "everyone" {
		t.Fatalf("gpu = %v", g)
	}
}

// startFakeSSHServer accepts SSH handshakes with a fresh host key (and
// nothing else) and returns its port.
func startFakeSSHServer(t *testing.T) uint32 {
	t.Helper()
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatal(err)
	}
	cfg := &ssh.ServerConfig{NoClientAuth: true}
	cfg.AddHostKey(signer)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			go func() {
				defer c.Close()
				ssh.NewServerConn(c, cfg)
			}()
		}
	}()
	return uint32(ln.Addr().(*net.TCPAddr).Port)
}

// writeTestKey writes an unencrypted id_ed25519 into sshDir.
func writeTestKey(t *testing.T, sshDir string) ssh.PublicKey {
	t.Helper()
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	block, err := ssh.MarshalPrivateKey(priv, "")
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(sshDir, "id_ed25519"), pem.EncodeToMemory(block), 0o600); err != nil {
		t.Fatal(err)
	}
	pk, _ := ssh.NewPublicKey(pub)
	return pk
}

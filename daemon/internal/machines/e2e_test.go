//go:build !windows

package machines

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"os/user"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const sshdPath = "/usr/sbin/sshd"

// sshdFixture is an unprivileged sshd setup under one temp root: its
// host key, the authorized key, and the "remote" user's HOME (set with
// SetEnv), so the real ~/.ssh and ~/.aven are never touched. sshDir is
// the client's ssh dir, holding the matching private key.
type sshdFixture struct {
	config, sshDir, remoteHome string
	port                       int
	hostKey                    ssh.PublicKey
}

func newSSHDFixture(t *testing.T, root string) *sshdFixture {
	t.Helper()
	// GitHub's macOS runners refuse an unprivileged sshd after auth
	// ("BSM audit: setaudit_addr failed ... Could not create new audit
	// session"), so the session never starts. Local macOS runs still work.
	if runtime.GOOS == "darwin" && os.Getenv("GITHUB_ACTIONS") == "true" {
		t.Skip("unprivileged sshd cannot create an audit session on GitHub macOS runners")
	}
	if _, err := os.Stat(sshdPath); err != nil {
		t.Skipf("end-to-end SSH test needs %s: %v", sshdPath, err)
	}
	f := &sshdFixture{sshDir: filepath.Join(root, "client", ".ssh"), remoteHome: filepath.Join(root, "remote")}
	sshdDir := filepath.Join(root, "sshd")
	for _, d := range []string{sshdDir, f.sshDir, f.remoteHome} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}

	_, hostPriv, _ := ed25519.GenerateKey(rand.Reader)
	hostBlock, _ := ssh.MarshalPrivateKey(hostPriv, "")
	hostKeyPath := filepath.Join(sshdDir, "host_ed25519")
	writeFile(t, hostKeyPath, pemBytes(hostBlock), 0o600)
	hostSigner, _ := ssh.NewSignerFromKey(hostPriv)
	f.hostKey = hostSigner.PublicKey()

	userPub := writeTestKey(t, f.sshDir)
	authorized := filepath.Join(sshdDir, "authorized_keys")
	writeFile(t, authorized, ssh.MarshalAuthorizedKey(userPub), 0o600)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	f.port = ln.Addr().(*net.TCPAddr).Port
	ln.Close()

	cfg := fmt.Sprintf(`Port %d
ListenAddress 127.0.0.1
HostKey %s
PidFile %s
AuthorizedKeysFile %s
StrictModes no
UsePAM no
PubkeyAuthentication yes
PasswordAuthentication no
KbdInteractiveAuthentication no
SetEnv HOME=%s
LogLevel ERROR
`, f.port, hostKeyPath, filepath.Join(sshdDir, "sshd.pid"), authorized, f.remoteHome)
	f.config = filepath.Join(sshdDir, "sshd_config")
	writeFile(t, f.config, []byte(cfg), 0o600)
	return f
}

// testSSHD starts the fixture's sshd on its port and sets up the client
// to reach it as "testbox".
func testSSHD(t *testing.T, root string) *sshdFixture {
	t.Helper()
	f := newSSHDFixture(t, root)
	var log bytes.Buffer
	cmd := exec.Command(sshdPath, "-D", "-e", "-f", f.config)
	cmd.Stdout, cmd.Stderr = &log, &log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		cmd.Process.Kill()
		cmd.Wait()
		if t.Failed() {
			t.Logf("sshd log:\n%s", log.String())
		}
	})
	waitFor(t, "sshd to listen", func() bool {
		c, err := net.Dial("tcp", fmt.Sprintf("127.0.0.1:%d", f.port))
		if err == nil {
			c.Close()
		}
		return err == nil
	})

	u, err := user.Current()
	if err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(f.sshDir, "config"), []byte(fmt.Sprintf("Host testbox\n  HostName 127.0.0.1\n  Port %d\n  User %s\n", f.port, u.Username)), 0o600)
	known := fmt.Sprintf("[127.0.0.1]:%d %s", f.port, ssh.MarshalAuthorizedKey(f.hostKey))
	writeFile(t, filepath.Join(f.sshDir, "known_hosts"), []byte(known), 0o600)
	return f
}

// buildAvend builds avend for this machine into binDir/<os>-<arch>/avend.
// buildAvend builds avend as version into binDir/<os>-<arch>/avend;
// ldflags are added (e.g. "-X main.withoutUpgrade=1").
func buildAvend(t *testing.T, binDir, version string, ldflags ...string) {
	t.Helper()
	out := filepath.Join(binDir, runtime.GOOS+"-"+runtime.GOARCH, "avend")
	flags := strings.Join(append([]string{"-X github.com/tiennt235/aven/daemon/internal/version.Version=" + version}, ldflags...), " ")
	cmd := exec.Command("go", "build", "-o", out, "-ldflags", flags, "../../cmd/avend")
	cmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if b, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("go build avend: %v\n%s", err, b)
	}
}

func TestEndToEndSSH(t *testing.T) {
	if testing.Short() {
		t.Skip("end-to-end SSH test skipped in -short mode")
	}
	root, err := os.MkdirTemp("", "avs") // short: unix socket paths are limited
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	fx := testSSHD(t, root)
	sshDir, remoteHome := fx.sshDir, fx.remoteHome
	binDir := filepath.Join(root, "bin")
	const version = "e2e-test"
	buildAvend(t, binDir, version)
	t.Setenv("SSH_AUTH_SOCK", "")

	hostWeb := filepath.Join(root, "web")
	fakeWebClient(t, hostWeb, "e2e")
	svc, bus := newService(t, Options{BinaryDir: binDir, Version: version, SSHDir: sshDir, WebDir: hostWeb})
	svc.webDelay = 0
	host := rpc.NewTestServer(t)
	bus.Register(host)
	svc.Register(host)
	host.SetRouter(svc)
	c := dial(t, serve(t, host))

	var details []string
	evctx, stopEvents := context.WithCancel(context.Background())
	defer stopEvents()
	events := bus.Subscribe(evctx)
	drainDetails := func() []string {
		for {
			select {
			case e := <-events:
				if m := e.GetMachineUpserted(); m != nil {
					details = append(details, m.GetStateDetail())
				}
			default:
				d := details
				details = nil
				return d
			}
		}
	}

	// Add and connect: avend is uploaded and started on the remote.
	m := c.call(&avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_AddMachine{AddMachine: &avenv1.AddMachineRequest{
		Name: "box", Target: &avenv1.AddMachineRequest_Ssh{Ssh: &avenv1.SshTarget{Host: "testbox"}}, Connect: true,
	}}}).GetMachine()
	if m.GetId() == "" {
		t.Fatalf("add machine: %v", m)
	}
	m = c.connected(m.Id)
	if m.GetOs() != runtime.GOOS || m.GetArch() != runtime.GOARCH || m.GetDaemonVersion() != version {
		t.Fatalf("machine info: %v", m)
	}
	// The web client goes up after the connect, not as one of its steps.
	if d := drainDetails(); !slices.Contains(d, "uploading avend") || slices.Contains(d, "uploading web client") || !slices.Contains(d, "starting avend") {
		t.Fatalf("progress details = %q", d)
	}
	if _, err := os.Stat(filepath.Join(remoteHome, ".aven", "bin", "avend-"+version)); err != nil {
		t.Fatalf("binary not uploaded to the remote HOME: %v", err)
	}

	// get_info is answered by the remote daemon.
	info := c.call(getInfo(2, m.Id)).GetGetInfo()
	if info.GetHomeDir() != remoteHome || info.GetVersion() != version {
		t.Fatalf("remote get_info = %v", info)
	}
	pid := int(info.GetPid())
	t.Cleanup(func() { syscall.Kill(pid, syscall.SIGKILL) })

	// The remote daemon serves the web client uploaded after it.
	webIndex := filepath.Join(remoteHome, ".aven", "web", version, "index.html")
	waitFor(t, "the web client upload", func() bool {
		_, err := os.Stat(webIndex)
		return err == nil
	})
	ra := c.call(&avenv1.ClientFrame{Id: 12, Machine: m.Id, Call: &avenv1.ClientFrame_GetRemoteAccess{GetRemoteAccess: &avenv1.GetRemoteAccessRequest{}}})
	if ra.GetRemoteAccess() == nil || ra.GetRemoteAccess().GetWebClientMissing() {
		t.Fatalf("remote get_remote_access = %v", ra)
	}

	// DialMachine reaches a port as seen from the remote (direct-tcpip).
	echo, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer echo.Close()
	go func() {
		for {
			c, err := echo.Accept()
			if err != nil {
				return
			}
			go func() { defer c.Close(); io.Copy(c, c) }()
		}
	}()
	tc, err := svc.DialMachine(context.Background(), m.Id, "tcp", echo.Addr().String())
	if err != nil {
		t.Fatalf("DialMachine: %v", err)
	}
	tc.Write([]byte("ping"))
	buf := make([]byte, 4)
	if _, err := io.ReadFull(tc, buf); err != nil || string(buf) != "ping" {
		t.Fatalf("echo through DialMachine = %q, %v", buf, err)
	}
	tc.Close()
	if _, err := svc.DialMachine(context.Background(), "mch_nope", "tcp", echo.Addr().String()); err == nil {
		t.Fatal("DialMachine to an unknown machine succeeded")
	}

	// A remote session, attached through the host.
	sess := c.call(&avenv1.ClientFrame{Id: 3, Machine: m.Id, Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		// The process outlives its output: this checks routing, and on
		// macOS a PTY whose child exits at once can lose its output
		// (sessions TestWorktreeCwd fails the same way there).
		Argv: []string{"sh", "-c", "echo hello-from-remote; sleep 1"}, Cwd: remoteHome,
	}}}).GetSession()
	if sess.GetId() == "" {
		t.Fatal("create_session on remote failed")
	}
	c.send(&avenv1.ClientFrame{Id: 4, Machine: m.Id, Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{SessionId: sess.GetId()}}})
	var out []byte
	for {
		f := c.next(4)
		out = append(out, f.GetSessionOutput().GetData()...)
		if f.End {
			if f.GetError() != nil {
				t.Fatalf("attach: %v", f.GetError())
			}
			break
		}
	}
	if !strings.Contains(string(out), "hello-from-remote") {
		t.Fatalf("session output = %q", out)
	}

	// Disconnect: the remote is unreachable, but its daemon stays up.
	defer func() {
		if _, err := svc.DialMachine(context.Background(), m.Id, "tcp", echo.Addr().String()); err == nil {
			t.Error("DialMachine after the final disconnect succeeded")
		}
	}()
	m = c.call(&avenv1.ClientFrame{Id: 5, Call: &avenv1.ClientFrame_DisconnectMachine{DisconnectMachine: &avenv1.DisconnectMachineRequest{MachineId: m.Id}}}).GetMachine()
	if m.GetState() != avenv1.MachineState_MACHINE_STATE_DISCONNECTED {
		t.Fatalf("disconnect: %v", m)
	}
	if f := c.call(getInfo(6, m.Id)); errCode(f) != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("get_info while disconnected = %v", f)
	}
	if err := syscall.Kill(pid, 0); err != nil {
		t.Fatalf("remote daemon stopped on disconnect: %v", err)
	}

	// Reconnect: same daemon, same session, no upload. An upload would
	// replace the web client's directory, and this file with it.
	kept := filepath.Join(filepath.Dir(webIndex), "kept")
	writeFile(t, kept, []byte("x"), 0o644)
	drainDetails()
	c.call(&avenv1.ClientFrame{Id: 7, Call: &avenv1.ClientFrame_ConnectMachine{ConnectMachine: &avenv1.ConnectMachineRequest{MachineId: m.Id}}})
	m = c.connected(m.Id)
	if d := drainDetails(); slices.Contains(d, "uploading avend") || slices.Contains(d, "uploading web client") {
		t.Fatalf("re-uploaded an unchanged binary: %q", d)
	}
	time.Sleep(300 * time.Millisecond) // the web client check runs after the connect
	if _, err := os.Stat(kept); err != nil {
		t.Fatalf("web client uploaded again on reconnect: %v", err)
	}
	if info := c.call(getInfo(8, m.Id)).GetGetInfo(); int(info.GetPid()) != pid {
		t.Fatalf("remote daemon restarted: pid %d, was %d", info.GetPid(), pid)
	}
	list := c.call(&avenv1.ClientFrame{Id: 9, Machine: m.Id, Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}}).GetSessionList()
	if !slices.ContainsFunc(list.GetSessions(), func(s *avenv1.Session) bool { return s.GetId() == sess.GetId() }) {
		t.Fatalf("session gone after reconnect: %v", list)
	}

	// The SSH connection dies: the machine reconnects by itself.
	svc.mu.Lock()
	first := svc.state[m.Id].remote
	svc.mu.Unlock()
	first.client.Close()
	waitFor(t, "automatic reconnect", func() bool {
		svc.mu.Lock()
		defer svc.mu.Unlock()
		st := svc.state[m.Id]
		return st.remote != nil && st.remote != first && st.state == avenv1.MachineState_MACHINE_STATE_CONNECTED
	})
	if info := c.call(getInfo(11, m.Id)).GetGetInfo(); int(info.GetPid()) != pid {
		t.Fatalf("after reconnect: pid %d, was %d", info.GetPid(), pid)
	}

	// Disconnect and stop the remote daemon.
	f := c.call(&avenv1.ClientFrame{Id: 10, Call: &avenv1.ClientFrame_DisconnectMachine{DisconnectMachine: &avenv1.DisconnectMachineRequest{MachineId: m.Id, StopRemoteDaemon: true}}})
	if f.GetMachine().GetState() != avenv1.MachineState_MACHINE_STATE_DISCONNECTED {
		t.Fatalf("disconnect + stop: %v", f)
	}
	deadline := time.Now().Add(5 * time.Second)
	for syscall.Kill(pid, 0) == nil {
		if time.Now().After(deadline) {
			t.Fatal("remote daemon still running after stop_remote_daemon")
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func writeFile(t *testing.T, path string, b []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, b, mode); err != nil {
		t.Fatal(err)
	}
}

func pemBytes(b *pem.Block) []byte { return pem.EncodeToMemory(b) }

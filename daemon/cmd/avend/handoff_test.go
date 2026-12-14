//go:build !windows

package main

import (
	"bytes"
	"context"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Builds of avend with a given version, shared by the hand-off tests.
var builds struct {
	sync.Mutex
	dir  string
	bins map[string]string
}

func avendBuild(t *testing.T, ver string) string {
	t.Helper()
	builds.Lock()
	defer builds.Unlock()
	if bin, ok := builds.bins[ver]; ok {
		return bin
	}
	if builds.dir == "" {
		dir, err := os.MkdirTemp("", "avbin")
		if err != nil {
			t.Fatal(err)
		}
		builds.dir, builds.bins = dir, map[string]string{}
	}
	bin := filepath.Join(builds.dir, ver, "avend")
	ld := "-X github.com/tiennt235/aven/daemon/internal/version.Version=" + ver
	if out, err := exec.Command("go", "build", "-ldflags", ld, "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}
	builds.bins[ver] = bin
	return bin
}

func TestMain(m *testing.M) {
	code := m.Run()
	if builds.dir != "" {
		os.RemoveAll(builds.dir)
	}
	os.Exit(code)
}

type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

type daemon struct {
	cmd    *exec.Cmd
	sock   string
	exited chan struct{}
	log    *syncBuf
}

// startAvend runs bin as a daemon in a fresh home; it is killed (with its
// sessions) when the test ends.
func startAvend(t *testing.T, bin string, env ...string) *daemon {
	t.Helper()
	dir, err := os.MkdirTemp("", "avho") // short: unix socket paths are limited
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	d := &daemon{sock: filepath.Join(dir, "run", "d.sock"), exited: make(chan struct{})}
	d.cmd = exec.Command(bin, "serve", "--socket", d.sock, "--db", filepath.Join(dir, "avend.db"),
		"--worktree-root", filepath.Join(dir, "wt"), "--web-dir", dir)
	d.cmd.Env = append(os.Environ(), append([]string{"AVEN_HOME=" + filepath.Join(dir, "home"), "HOME=" + dir, "AVEN_SKIP_SHELL_PATH=1"}, env...)...)
	log := &syncBuf{}
	d.log = log
	d.cmd.Stdout, d.cmd.Stderr = log, log
	if err := d.cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { d.cmd.Wait(); close(d.exited) }()
	t.Cleanup(func() {
		// The sessions are in their own process groups: end them too.
		var pids []int
		if c, err := dialClientErr(d.sock, time.Second); err == nil {
			for _, s := range c.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}}).GetSessionList().GetSessions() {
				pids = append(pids, int(s.Pid))
			}
			c.ws.CloseNow()
		}
		d.cmd.Process.Kill()
		<-d.exited
		for _, p := range pids {
			syscall.Kill(-p, syscall.SIGKILL)
		}
		if t.Failed() {
			t.Logf("avend log:\n%s", log.String())
		}
	})
	return d
}

// client is a minimal protocol client for these tests.
type client struct {
	ws     *websocket.Conn
	nextID uint64
	// frames by call id, read while waiting for others.
	pending map[uint64][]*avenv1.ServerFrame
}

func dialClient(t *testing.T, sock string) *client {
	t.Helper()
	ws := dialDaemon(t, sock)
	return &client{ws: ws, pending: map[uint64][]*avenv1.ServerFrame{}}
}

func dialClientErr(sock string, timeout time.Duration) (*client, error) {
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	ws, err := dialWS(ctx, sock)
	if err != nil {
		return nil, err
	}
	return &client{ws: ws, pending: map[uint64][]*avenv1.ServerFrame{}}, nil
}

func (c *client) start(t *testing.T, f *avenv1.ClientFrame) uint64 {
	t.Helper()
	c.nextID++
	f.Id = c.nextID
	if err := c.send(f); err != nil {
		t.Fatal(err)
	}
	return f.Id
}

// send writes f as it is (its id set).
func (c *client) send(f *avenv1.ClientFrame) error {
	b, _ := proto.Marshal(f)
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	return c.ws.Write(ctx, websocket.MessageBinary, b)
}

// next returns the next frame for call id; err when the connection drops.
func (c *client) next(id uint64, timeout time.Duration) (*avenv1.ServerFrame, error) {
	if q := c.pending[id]; len(q) > 0 {
		c.pending[id] = q[1:]
		return q[0], nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	for {
		_, b, err := c.ws.Read(ctx)
		if err != nil {
			return nil, err
		}
		f := &avenv1.ServerFrame{}
		if err := proto.Unmarshal(b, f); err != nil {
			return nil, err
		}
		if f.Id == id {
			return f, nil
		}
		c.pending[f.Id] = append(c.pending[f.Id], f)
	}
}

func (c *client) call(t *testing.T, f *avenv1.ClientFrame) *avenv1.ServerFrame {
	t.Helper()
	r, err := c.next(c.start(t, f), 30*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	return r
}

// reconnect connects after an upgrade, as the app does: a connection
// the stopping build closes with StatusServiceRestart before any call ran
// (one it accepted in the instant it stopped accepting) is made again.
// It returns the client and get_info's answer.
func reconnect(t *testing.T, sock string) (*client, *avenv1.GetInfoResponse) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for {
		c := dialClient(t, sock)
		r, err := c.next(c.start(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}), 30*time.Second)
		if err == nil {
			return c, r.GetGetInfo()
		}
		if websocket.CloseStatus(err) != rpc.StatusServiceRestart || time.Now().After(deadline) {
			t.Fatal(err)
		}
		t.Logf("reconnecting: %v", err)
	}
}

func (c *client) info(t *testing.T) *avenv1.GetInfoResponse {
	t.Helper()
	return c.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}).GetGetInfo()
}

func (c *client) write(t *testing.T, id, data string) {
	t.Helper()
	r := c.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteSession{WriteSession: &avenv1.WriteSessionRequest{SessionId: id, Data: []byte(data)}}})
	if r.GetError() != nil {
		t.Fatalf("write_session: %v", r.GetError())
	}
}

func (c *client) upgrade(t *testing.T, bin string) *avenv1.ServerFrame {
	t.Helper()
	return c.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpgradeDaemon{UpgradeDaemon: &avenv1.UpgradeDaemonRequest{BinaryPath: bin}}})
}

// attachment reads one attach_session stream.
type attachment struct {
	c   *client
	id  uint64
	out []byte
	seq uint64
}

func (c *client) attach(t *testing.T, sessionID string, after uint64) *attachment {
	t.Helper()
	id := c.start(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{SessionId: sessionID, AfterSeq: after}}})
	return &attachment{c: c, id: id, seq: after}
}

// until reads until the output holds want; false when the connection
// dropped first.
func (a *attachment) until(t *testing.T, want string) bool {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for !bytes.Contains(a.out, []byte(want)) {
		f, err := a.c.next(a.id, time.Until(deadline))
		if err != nil {
			if time.Now().After(deadline) {
				t.Fatalf("timed out waiting for %q; got %q", want, a.out)
			}
			return false
		}
		if f.GetError() != nil {
			t.Fatalf("attach: %v", f.GetError())
		}
		o := f.GetSessionOutput()
		if o.GetSeq() <= a.seq && len(o.GetData()) > 0 {
			t.Fatalf("output seq %d after %d: replayed", o.GetSeq(), a.seq)
		}
		a.out = append(a.out, o.GetData()...)
		a.seq = max(a.seq, o.GetSeq())
	}
	return true
}

var tickRE = regexp.MustCompile(`tick (\d+)\r?\n`)

// ticks checks the shell's numbered lines: consecutive from 1, none
// missing or doubled. It returns the last.
func ticks(t *testing.T, out []byte) int {
	t.Helper()
	n := 0
	for _, m := range tickRE.FindAllSubmatch(out, -1) {
		i, _ := strconv.Atoi(string(m[1]))
		if i != n+1 {
			t.Fatalf("tick %d after %d: output lost or repeated\n%s", i, n, out)
		}
		n = i
	}
	return n
}

// A shell that prints numbered lines and echoes input.
const tickScript = `i=0; while :; do i=$((i+1)); echo "tick $i"; sleep 0.05; done & while IFS= read -r l; do echo "got:$l"; done`

func createSession(t *testing.T, c *client, script string) *avenv1.Session {
	t.Helper()
	r := c.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		Argv: []string{"/bin/sh", "-c", script}, Cwd: os.TempDir(),
	}}})
	if r.GetError() != nil {
		t.Fatalf("create_session: %v", r.GetError())
	}
	return r.GetSession()
}

// The real thing: avend v0.0.1 with a busy shell upgrades to v0.0.2 by
// re-exec. Same daemon pid, same shell pid, the shell still answers, and
// a client that resumes from its last seq gets every line once.
func TestHandoffKeepsSessions(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs avend")
	}
	oldBin, newBin := avendBuild(t, "v0.0.1"), avendBuild(t, "v0.0.2")
	d := startAvend(t, oldBin)
	c := dialClient(t, d.sock)
	before := c.info(t)
	if before.Version != "v0.0.1" || before.LastHandoff != nil {
		t.Fatalf("before: %v", before)
	}
	sess := createSession(t, c, tickScript)
	a := c.attach(t, sess.Id, 0)
	a.until(t, "tick 5\r")
	c.write(t, sess.Id, "one\n")
	a.until(t, "got:one")
	shellPid := sess.Pid

	up := dialClient(t, d.sock)
	r := up.upgrade(t, newBin)
	if res := r.GetUpgradeDaemonResult(); res.GetVersion() != "v0.0.2" || res.GetSessions() != 1 {
		t.Fatalf("upgrade_daemon: %v", r)
	}
	// The old connection drops; whatever it read before is kept.
	for a.until(t, "never printed") {
	}

	c2, after := reconnect(t, d.sock)
	if after.Version != "v0.0.2" || after.Pid != before.Pid || int(after.Pid) != d.cmd.Process.Pid {
		t.Fatalf("after: %v (before pid %d)", after, before.Pid)
	}
	if h := after.LastHandoff; h.GetFromVersion() != "v0.0.1" || len(h.GetLost()) != 0 {
		t.Fatalf("last_handoff: %v", h)
	}
	list := c2.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}}).GetSessionList().GetSessions()
	if len(list) != 1 || list[0].Pid != shellPid || list[0].State != avenv1.SessionState_SESSION_STATE_RUNNING {
		t.Fatalf("sessions after: %v", list)
	}
	// Resume from the last seq seen: new output only, and it continues.
	b := c2.attach(t, sess.Id, a.seq)
	c2.write(t, sess.Id, "two\n")
	if !b.until(t, "got:two") {
		t.Fatal("connection dropped")
	}
	last := ticks(t, append(clone(a.out), b.out...))
	b.until(t, fmt.Sprintf("tick %d\r", last+3))
	ticks(t, append(clone(a.out), b.out...))
	if bytes.Contains(b.out, []byte("got:one")) {
		t.Fatalf("replayed output: %q", b.out)
	}

	// No hand-off state file is left behind, nor the copy of the new
	// binary the old one exec'd; the new daemon still runs as the
	// installed binary (its URL shims call that one).
	for _, pat := range []string{"handoff-*", "avend-exec-*"} {
		if m, _ := filepath.Glob(filepath.Join(filepath.Dir(d.sock), pat)); len(m) != 0 {
			t.Fatalf("left in the run dir: %v", m)
		}
	}
	shim, err := os.ReadFile(filepath.Join(filepath.Dir(filepath.Dir(d.sock)), "home", "shims", "aven-browser"))
	if err != nil || !strings.Contains(string(shim), newBin) {
		t.Fatalf("shim %q, %v", shim, err)
	}
	// A second upgrade (same build) works too.
	if r := c2.upgrade(t, newBin); r.GetError() != nil {
		t.Fatalf("second upgrade: %v", r.GetError())
	}
	c3, again := reconnect(t, d.sock)
	if again.Pid != before.Pid || again.LastHandoff.GetFromVersion() != "v0.0.2" {
		t.Fatalf("after the second upgrade: %v", again)
	}
	c3.attach(t, sess.Id, 0).until(t, fmt.Sprintf("tick %d\r", last+6))
}

// The PTYs and the socket a hand-off keeps open across exec are close-on-
// exec again before the new build starts anything: neither its login
// shell (shellenv, run with the PATH step on) nor a new session sees them.
func TestHandoffFDsDoNotLeak(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs avend")
	}
	if runtime.GOOS != "linux" {
		t.Skip("reads /proc/<pid>/fd")
	}
	oldBin, newBin := avendBuild(t, "v0.0.1"), avendBuild(t, "v0.0.2")
	dir := t.TempDir()
	report := filepath.Join(dir, "fds")
	// Lists the descriptors above stderr of the shell that runs it, with
	// what they are (except its own terminal: the shell saves copies of
	// stdout around a redirection), then a "--" line.
	list := `own=$(readlink /proc/$$/fd/0); for f in /proc/$$/fd/*; do n=${f##*/}; l=$(readlink "$f"); [ "$n" -gt 2 ] && [ "$l" != "$own" ] && echo "$n $l"; done; echo --`
	shell := filepath.Join(dir, "loginsh")
	if err := os.WriteFile(shell, []byte("#!/bin/sh\n{ "+list+"; } >>"+report+" 2>/dev/null\nexec /bin/sh \"$@\"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	d := startAvend(t, oldBin, "SHELL="+shell, "AVEN_SKIP_SHELL_PATH=")
	c := dialClient(t, d.sock)
	sess := createSession(t, c, tickScript)
	c.attach(t, sess.Id, 0).until(t, "tick 2\r")
	if r := c.upgrade(t, newBin); r.GetUpgradeDaemonResult() == nil {
		t.Fatalf("upgrade_daemon: %v", r)
	}
	c2, info := reconnect(t, d.sock)
	if info.Version != "v0.0.2" {
		t.Fatalf("after: %v", info)
	}
	after := createSession(t, c2, "{ "+list+"; } >>"+report+" 2>/dev/null; echo listed")
	c2.attach(t, after.Id, 0).until(t, "listed")

	b, err := os.ReadFile(report)
	if err != nil {
		t.Fatal(err)
	}
	// The old build's login shell, the new build's, the new session.
	if n := strings.Count(string(b), "--\n"); n < 3 {
		t.Fatalf("%d listings:\n%s", n, b)
	}
	for _, l := range strings.Split(string(b), "\n") {
		if strings.Contains(l, "/dev/pts") || strings.Contains(l, "ptmx") || strings.Contains(l, "socket:") {
			t.Fatalf("a kept descriptor leaked: %q\n%s", l, b)
		}
	}
	// The terminal itself came through.
	c2.write(t, sess.Id, "still\n")
	c2.attach(t, sess.Id, 0).until(t, "got:still")
}

// A child that exits after the old build froze the sessions, before it
// execs, keeps its exit code (it is not reaped by a build going away).
func TestHandoffExitDuringFreezeKeepsCode(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs avend")
	}
	oldBin, newBin := avendBuild(t, "v0.0.1"), avendBuild(t, "v0.0.2")
	flag := filepath.Join(t.TempDir(), "go")
	d := startAvend(t, oldBin, "AVEN_TEST_HANDOFF_PAUSE=1500ms")
	c := dialClient(t, d.sock)
	sess := createSession(t, c, `echo ready; while [ ! -e `+flag+` ]; do sleep 0.02; done; exit 7`)
	c.attach(t, sess.Id, 0).until(t, "ready")
	if r := c.upgrade(t, newBin); r.GetUpgradeDaemonResult() == nil {
		t.Fatalf("upgrade_daemon: %v", r)
	}
	// Frozen now; the old build pauses before it writes its state.
	if err := os.WriteFile(flag, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	c2, info := reconnect(t, d.sock)
	if info.Version != "v0.0.2" {
		t.Fatalf("after: %v", info)
	}
	deadline := time.Now().Add(15 * time.Second)
	for {
		var got *avenv1.Session
		for _, x := range c2.call(t, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}}).GetSessionList().GetSessions() {
			if x.Id == sess.Id {
				got = x
			}
		}
		if got.GetState() == avenv1.SessionState_SESSION_STATE_EXITED {
			if got.GetExitCode() != 7 {
				t.Fatalf("exit code %d, want 7", got.GetExitCode())
			}
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("session %v", got)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

func clone(b []byte) []byte { return append([]byte(nil), b...) }

// A failure after the old build stopped serving (here: exec refused) does
// not lose the terminals: the same build takes them over again.
func TestHandoffExecFailureKeepsServing(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs avend")
	}
	oldBin, newBin := avendBuild(t, "v0.0.1"), avendBuild(t, "v0.0.2")
	d := startAvend(t, oldBin, "AVEN_TEST_HANDOFF_EXEC_FAIL=1")
	c := dialClient(t, d.sock)
	sess := createSession(t, c, tickScript)
	a := c.attach(t, sess.Id, 0)
	a.until(t, "tick 3\r")
	if r := c.upgrade(t, newBin); r.GetUpgradeDaemonResult() == nil {
		t.Fatalf("upgrade_daemon: %v", r)
	}
	for a.until(t, "never printed") {
	}
	c2, info := reconnect(t, d.sock)
	if info.Version != "v0.0.1" || int(info.Pid) != d.cmd.Process.Pid {
		t.Fatalf("after: %v", info)
	}
	if lost := info.LastHandoff.GetLost(); len(lost) != 1 || !strings.Contains(lost[0], "exec refused") {
		t.Fatalf("lost: %v", lost)
	}
	b := c2.attach(t, sess.Id, a.seq)
	c2.write(t, sess.Id, "still\n")
	b.until(t, "got:still")
	ticks(t, append(clone(a.out), b.out...))
}

// Bad binaries are refused before anything stops; the daemon serves on.
func TestHandoffRefusesBadBinaries(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs avend")
	}
	oldBin := avendBuild(t, "v0.0.2")
	d := startAvend(t, oldBin)
	c := dialClient(t, d.sock)
	sess := createSession(t, c, tickScript)
	dir := t.TempDir()
	script := func(name, body string, mode os.FileMode) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("#!/bin/sh\n"+body+"\n"), mode); err != nil {
			t.Fatal(err)
		}
		return p
	}
	build := func(ver string, formats string) string {
		return fmt.Sprintf(`echo '{"version":"%s","protocol":1,"os":"%s","arch":"%s","handoff":%s}'`, ver, runtime.GOOS, runtime.GOARCH, formats)
	}
	for name, bin := range map[string]string{
		"relative path":  "avend",
		"missing":        filepath.Join(dir, "nope"),
		"not executable": script("noexec", build("v0.0.3", "[1]"), 0o644),
		"old style":      script("oldstyle", `echo "avend v0.0.3 (protocol 1, linux/amd64)"`, 0o755),
		"older":          script("older", build("v0.0.1", "[1]"), 0o755),
		"other format":   script("format", build("v0.0.3", "[99]"), 0o755),
		"directory":      dir,
	} {
		r := c.upgrade(t, bin)
		if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("%s: %v", name, r)
		}
	}
	// Still serving, sessions not frozen.
	a := c.attach(t, sess.Id, 0)
	c.write(t, sess.Id, "alive\n")
	a.until(t, "got:alive")
	if info := c.info(t); info.Version != "v0.0.2" || info.LastHandoff != nil {
		t.Fatalf("info: %v", info)
	}
}

func dialWS(ctx context.Context, sock string) (*websocket.Conn, error) {
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return rpc.DialLocal(ctx, sock) },
	}}
	ws, _, err := websocket.Dial(ctx, "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		return nil, err
	}
	ws.SetReadLimit(16 << 20)
	return ws, nil
}

//go:build !windows

package machines

import (
	"bytes"
	"fmt"
	"io"
	"log/slog"
	"math/rand"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// TestConnectTimeline measures how long a remote takes to connect over a
// shaped link (a TCP proxy in front of a real sshd that adds latency and
// caps bandwidth), in the cases a host meets after it starts: the first
// connect, a restart of the same version, and an update with a terminal
// running on the remote. It prints each connect's phases (the "remote
// connected" log line) and fails nothing on time: it is a measurement.
//
//	AVEN_CONNECT_TIMELINE=1 go test ./internal/machines -run TestConnectTimeline -v
//
// AVEN_TIMELINE_RTT_MS (default 80) and AVEN_TIMELINE_MBIT (default 20,
// each direction) shape the link.
func TestConnectTimeline(t *testing.T) {
	if os.Getenv("AVEN_CONNECT_TIMELINE") == "" {
		t.Skip("a measurement; set AVEN_CONNECT_TIMELINE=1 to run it")
	}
	rtt := time.Duration(envInt("AVEN_TIMELINE_RTT_MS", 80)) * time.Millisecond
	mbit := envInt("AVEN_TIMELINE_MBIT", 20)

	root, err := os.MkdirTemp("", "avt")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	fx := testSSHD(t, root)
	t.Setenv("SSH_AUTH_SOCK", "")
	port := shapedProxy(t, fmt.Sprintf("127.0.0.1:%d", fx.port), rtt/2, mbit*1_000_000/8)
	pointTestbox(t, fx, port)

	web := filepath.Join(root, "web")
	syntheticWebClient(t, web, 6<<20)

	type result struct{ name, line string }
	var results []result
	connect := func(name, version string) *upgradeHost {
		bin := filepath.Join(root, "bin-"+version)
		if _, err := os.Stat(bin); err != nil {
			buildAvend(t, bin, version, "-s -w") // stripped, as releases are
		}
		var logs syncBuffer
		log := slog.New(slog.NewTextHandler(&logs, nil))
		svc, bus := newService(t, Options{BinaryDir: bin, Version: version, SSHDir: fx.sshDir, WebDir: web, Log: log})
		srv := rpc.NewTestServer(t)
		bus.Register(srv)
		svc.Register(srv)
		srv.SetRouter(svc)
		c := dial(t, serve(t, srv))
		start := time.Now()
		m := c.call(&avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_AddMachine{AddMachine: &avenv1.AddMachineRequest{
			Name: "box", Target: &avenv1.AddMachineRequest_Ssh{Ssh: &avenv1.SshTarget{Host: "testbox"}}, Connect: true,
		}}}).GetMachine()
		c.connected(m.GetId())
		h := &upgradeHost{t: t, c: c, svc: svc, m: m.GetId(), ids: 100}
		// The first listing a client makes once the machine is connected.
		h.remote(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
		took := time.Since(start).Round(time.Millisecond)
		line := ""
		for _, l := range strings.Split(logs.String(), "\n") {
			if strings.Contains(l, "remote connected") {
				line = l[strings.Index(l, "total="):]
			}
		}
		results = append(results, result{name, fmt.Sprintf("to first listing %s; %s", took, line)})
		return h
	}

	a := connect("first connect (nothing on the remote)", "tl-1")
	a.svc.Close()
	b := connect("restart, same version", "tl-1")
	id := b.startSleep()
	b.svc.Close()
	c := connect("update, a terminal running (in place)", "tl-2")
	if !c.sessionRunning(id) {
		t.Error("the terminal did not survive the update")
	}
	c.kill(id)
	c.svc.Close()
	d := connect("restart after the update", "tl-2")
	d.svc.Close()
	e := connect("update, nothing running (restart)", "tl-3")
	e.svc.Close()

	t.Logf("link: rtt %s, %d Mbit/s each way; web client %d MB", rtt, mbit, 6)
	for _, r := range results {
		t.Logf("%-42s %s", r.name+":", r.line)
	}
}

func envInt(name string, def int) int {
	if v, err := strconv.Atoi(os.Getenv(name)); err == nil && v > 0 {
		return v
	}
	return def
}

type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// pointTestbox makes "testbox" reach the box through port.
func pointTestbox(t *testing.T, fx *sshdFixture, port int) {
	cfg := filepath.Join(fx.sshDir, "config")
	b, err := os.ReadFile(cfg)
	if err != nil {
		t.Fatal(err)
	}
	b = bytes.Replace(b, []byte(fmt.Sprintf("Port %d", fx.port)), []byte(fmt.Sprintf("Port %d", port)), 1)
	writeFile(t, cfg, b, 0o600)
	known := fmt.Sprintf("[127.0.0.1]:%d %s", port, ssh.MarshalAuthorizedKey(fx.hostKey))
	writeFile(t, filepath.Join(fx.sshDir, "known_hosts"), []byte(known), 0o600)
}

// syntheticWebClient writes a web client of about size bytes of text that
// compresses like a JS bundle (words from a small vocabulary).
func syntheticWebClient(t *testing.T, dir string, size int) {
	fakeWebClient(t, dir, "timeline")
	words := strings.Fields("const let function return import export from this props state useEffect useState div span className onClick value error machine worktree project agent session terminal true false null undefined await async =>")
	r := rand.New(rand.NewSource(1))
	var b bytes.Buffer
	for b.Len() < size {
		b.WriteString(words[r.Intn(len(words))])
		if r.Intn(8) == 0 {
			fmt.Fprintf(&b, "%d", r.Intn(100000))
		}
		b.WriteByte(" ;(){}\n"[r.Intn(7)])
	}
	writeFile(t, filepath.Join(dir, "assets", "index-abc123.js"), b.Bytes(), 0o644)
}

// shapedProxy forwards a local port to target, delaying every chunk by
// delay and capping each direction at bytesPerSec.
func shapedProxy(t *testing.T, target string, delay time.Duration, bytesPerSec int) int {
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
			up, err := net.Dial("tcp", target)
			if err != nil {
				c.Close()
				continue
			}
			go shape(c, up, delay, bytesPerSec)
			go shape(up, c, delay, bytesPerSec)
		}
	}()
	return ln.Addr().(*net.TCPAddr).Port
}

func shape(dst, src net.Conn, delay time.Duration, bytesPerSec int) {
	type chunk struct {
		b  []byte
		at time.Time
	}
	q := make(chan chunk, 4096)
	go func() {
		defer close(q)
		for {
			b := make([]byte, 16<<10)
			n, err := src.Read(b)
			if n > 0 {
				q <- chunk{b[:n], time.Now()}
			}
			if err != nil {
				return
			}
		}
	}()
	// free: when the link has sent everything so far (bandwidth); a chunk
	// arrives delay after it was sent.
	free := time.Now()
	for c := range q {
		if free.Before(c.at) {
			free = c.at
		}
		free = free.Add(time.Duration(len(c.b)) * time.Second / time.Duration(bytesPerSec))
		time.Sleep(time.Until(free.Add(delay)))
		if _, err := dst.Write(c.b); err != nil {
			break
		}
	}
	if tc, ok := dst.(*net.TCPConn); ok {
		tc.CloseWrite()
	} else {
		dst.Close()
	}
	io.Copy(io.Discard, src)
}

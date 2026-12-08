//go:build !windows

package main

import (
	"context"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// A listener avend inherits without FD_CLOEXEC (as from Chromium's
// --remote-debugging-port) must not reach its sessions, and must not stay
// bound by avend itself.
func TestInheritedFDsAreClosed(t *testing.T) {
	if testing.Short() {
		t.Skip("builds and runs avend")
	}
	dir, err := os.MkdirTemp("", "avfd") // short: unix socket paths are limited
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(dir) })
	bin := filepath.Join(dir, "avend")
	if out, err := exec.Command("go", "build", "-o", bin, ".").CombinedOutput(); err != nil {
		t.Fatalf("go build: %v\n%s", err, out)
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	lf, err := ln.(*net.TCPListener).File() // a dup, without FD_CLOEXEC in the child
	if err != nil {
		t.Fatal(err)
	}

	sock := filepath.Join(dir, "d.sock")
	cmd := exec.Command(bin, "serve", "--socket", sock, "--db", filepath.Join(dir, "avend.db"),
		"--worktree-root", filepath.Join(dir, "wt"), "--web-dir", dir)
	cmd.Env = append(os.Environ(), "AVEN_HOME="+filepath.Join(dir, "home"), "HOME="+dir, "AVEN_SKIP_SHELL_PATH=1")
	// fd 9 in avend: fds 3-8 are closed, so a stray 9 can only be this one.
	cmd.ExtraFiles = []*os.File{nil, nil, nil, nil, nil, nil, lf}
	var log strings.Builder
	cmd.Stdout, cmd.Stderr = &log, &log
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	exited := make(chan struct{})
	go func() { cmd.Wait(); close(exited) }()
	t.Cleanup(func() {
		cmd.Process.Kill()
		<-exited
		if t.Failed() {
			t.Logf("avend log:\n%s", log.String())
		}
	})
	var st syscall.Stat_t
	if err := syscall.Fstat(int(lf.Fd()), &st); err != nil {
		t.Fatal(err)
	}
	ino := uint64(st.Ino)
	lf.Close()
	ln.Close()

	// With our copies closed, the socket is free unless avend kept fd 9.
	ws := dialDaemon(t, sock)
	if socketHeld(ino, addr) {
		t.Fatal("listener still held while avend runs")
	}

	out := runSession(t, ws, "if [ -e /dev/fd/9 ]; then echo fd9-open; else echo fd9-closed; fi; sleep 0.5")
	if !strings.Contains(out, "fd9-closed") {
		t.Fatalf("session output = %q", out)
	}

	cmd.Process.Signal(syscall.SIGTERM)
	select {
	case <-exited:
	case <-time.After(30 * time.Second):
		t.Fatal("avend did not exit on SIGTERM")
	}
	if socketHeld(ino, addr) {
		t.Fatal("listener still held after avend exited")
	}
}

func dialDaemon(t *testing.T, sock string) *websocket.Conn {
	t.Helper()
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) { return rpc.DialLocal(ctx, sock) },
	}}
	deadline := time.Now().Add(30 * time.Second)
	for {
		ws, _, err := websocket.Dial(context.Background(), "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
		if err == nil {
			ws.SetReadLimit(16 << 20)
			t.Cleanup(func() { ws.CloseNow() })
			return ws
		}
		if time.Now().After(deadline) {
			t.Fatalf("avend did not start: %v", err)
		}
		time.Sleep(50 * time.Millisecond)
	}
}

// runSession runs script in a new session and returns its output.
func runSession(t *testing.T, ws *websocket.Conn, script string) string {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	send := func(f *avenv1.ClientFrame) {
		b, _ := proto.Marshal(f)
		if err := ws.Write(ctx, websocket.MessageBinary, b); err != nil {
			t.Fatal(err)
		}
	}
	read := func() *avenv1.ServerFrame {
		_, b, err := ws.Read(ctx)
		if err != nil {
			t.Fatal(err)
		}
		f := &avenv1.ServerFrame{}
		if err := proto.Unmarshal(b, f); err != nil {
			t.Fatal(err)
		}
		return f
	}
	send(&avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_CreateSession{CreateSession: &avenv1.CreateSessionRequest{
		Argv: []string{"/bin/sh", "-c", script}, Cwd: os.TempDir(),
	}}})
	var id string
	for id == "" {
		f := read()
		if f.Id != 1 {
			continue
		}
		if f.GetError() != nil {
			t.Fatalf("create_session: %v", f.GetError())
		}
		id = f.GetSession().GetId()
	}
	send(&avenv1.ClientFrame{Id: 2, Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{SessionId: id}}})
	var out []byte
	for {
		f := read()
		if f.Id != 2 {
			continue
		}
		out = append(out, f.GetSessionOutput().GetData()...)
		if f.End {
			return string(out)
		}
	}
}

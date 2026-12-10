//go:build !windows

package handoff

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"sync/atomic"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

func TestCompareVersions(t *testing.T) {
	for _, tc := range []struct {
		a, b string
		want int
	}{
		{"v0.5.11", "v0.5.7", 1},
		{"v0.5.7", "v0.5.11", -1},
		{"0.5.7", "v0.5.7", 0},
		{"v1.0.0", "v1.0.0-beta.2", 1},
		{"v1.0.0-beta.1", "v1.0.0-beta.2", -1},
		{"dev", "v0.5.7", 0},
		{"v0.5.7+abc", "v0.5.7", 0},
	} {
		if got := CompareVersions(tc.a, tc.b); got != tc.want {
			t.Errorf("CompareVersions(%q, %q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
}

func TestStateFileRoundTrip(t *testing.T) {
	dir := t.TempDir()
	st := &State{Format: Format, FromVersion: "v1.0.0", ToBinary: "/x/avend", Listener: 7,
		Sessions: []sessions.HandoffSession{{Info: []byte{1, 2}, LastSeq: 9, Pid: 42, PTYMaster: 8, PTYSlave: 9,
			Chunks: []sessions.HandoffChunk{{Seq: 9, Data: []byte("out\x00\xff")}}}},
		Setups: map[string][]byte{"wt_1": {3}}, Lost: []string{"x"}}
	path, err := Write(dir, st)
	if err != nil {
		t.Fatal(err)
	}
	if fi, err := os.Stat(path); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("state file mode %v, %v", fi.Mode(), err)
	}
	got, err := Read(path)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(path); !os.IsNotExist(err) {
		t.Fatal("Read left the state file")
	}
	if got.Listener != 7 || got.Sessions[0].Pid != 42 || string(got.Sessions[0].Chunks[0].Data) != "out\x00\xff" || got.ToBinary != "/x/avend" {
		t.Fatalf("read back %+v", got)
	}
	if fds := FDs(got); len(fds) != 3 {
		t.Fatalf("fds %v", fds)
	}
	// A format this build does not read is refused.
	st.Format = 99
	path, _ = Write(dir, st)
	if _, err := Read(path); err == nil {
		t.Fatal("unknown format read")
	}
}

// fakeBinary writes a script that answers `version --json` with b.
func fakeBinary(t *testing.T, ver string, formats []int) string {
	t.Helper()
	p := filepath.Join(t.TempDir(), "avend")
	js := fmt.Sprintf(`{"version":%q,"protocol":%d,"os":%q,"arch":%q,"handoff":[%d]}`, ver, Self().Protocol, runtime.GOOS, runtime.GOARCH, formats[0])
	if err := os.WriteFile(p, []byte("#!/bin/sh\necho '"+js+"'\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

// The upgrade_daemon handler: local only, refuses bad binaries without
// touching anything, and on success freezes the sessions, answers with the
// new build and stops the server after the reply.
func TestUpgradeDaemonHandler(t *testing.T) {
	terms := sessions.New(events.New(), nil)
	t.Cleanup(func() { terms.Thaw(); terms.Close() })
	sess, err := terms.Create(context.Background(), sessions.CreateOptions{Argv: []string{"sh", "-c", "exec cat"}, Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	ln, err := rpc.ListenUnix(rpc.TestSocket(t))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	srv := rpc.NewTestServer(t)
	var stopped atomic.Int32
	runDir := t.TempDir()
	u := &Upgrader{Terms: terms, Listener: ln, Server: srv, RunDir: runDir, Stop: func() { stopped.Add(1) }, Log: testLog(t)}
	u.Register(srv)
	c := rpc.StartTest(t, srv)
	call := func(bin string) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpgradeDaemon{UpgradeDaemon: &avenv1.UpgradeDaemonRequest{BinaryPath: bin}}})
	}

	// Paired devices may not.
	_, err = srv.CallAs(context.Background(), rpc.Origin{Remote: true}, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpgradeDaemon{UpgradeDaemon: &avenv1.UpgradeDaemonRequest{BinaryPath: fakeBinary(t, "v9.0.0", []int{Format})}}})
	if err == nil {
		t.Fatal("remote upgrade accepted")
	}
	for name, bin := range map[string]string{
		"older":       fakeBinary(t, "v0.0.0", []int{Format}),
		"format":      fakeBinary(t, "v9.0.0", []int{Format + 100}),
		"not a build": "/bin/true",
	} {
		if name == "older" && CompareVersions("v0.0.0", Self().Version) == 0 {
			continue // a dev build compares equal to anything
		}
		if r := call(bin); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("%s: %v", name, r)
		}
	}
	if err := terms.Write(sess.Id, []byte("x")); err != nil {
		t.Fatalf("refusals froze the sessions: %v", err)
	}
	if stopped.Load() != 0 {
		t.Fatal("a refusal stopped the server")
	}
	if left, _ := filepath.Glob(filepath.Join(runDir, copyPattern)); len(left) != 0 {
		t.Fatalf("refusals left copies: %v", left)
	}

	bin := fakeBinary(t, "v9.0.0", []int{Format})
	r := call(bin)
	if res := r.GetUpgradeDaemonResult(); res.GetVersion() != "v9.0.0" || res.GetSessions() != 1 {
		t.Fatalf("upgrade_daemon: %v", r)
	}
	for i := 0; stopped.Load() == 0 && i < 200; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if stopped.Load() != 1 {
		t.Fatal("server not stopped after the reply")
	}
	st := u.Committed()
	if st == nil || st.Installed != bin || filepath.Dir(st.ToBinary) != runDir || st.Listener < 0 || len(st.Sessions) != 1 || st.Sessions[0].Pid != int(sess.Pid) {
		t.Fatalf("committed %+v", st)
	}
	if err := terms.Write(sess.Id, []byte("x")); err == nil {
		t.Fatal("sessions not frozen after a successful upgrade_daemon")
	}
	if r := call(bin); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("second upgrade_daemon: %v", r)
	}
	CloseFD(st.Listener)
}

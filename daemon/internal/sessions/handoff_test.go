//go:build !windows

package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"strings"
	"syscall"
	"testing"
	"time"

	"golang.org/x/sys/unix"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// cat echoes input back, so a session that still answers prints it.
func catSession(t *testing.T, m *Manager) *avenv1.Session {
	t.Helper()
	s := create(t, m, "sh", "-c", `echo ready; exec cat`)
	readUntil(t, watch(t, m, s.Id, 0), "ready")
	return s
}

func TestFreezeRefusesChangesAndThawResumes(t *testing.T) {
	m, _ := newManager(t, nil)
	s := catSession(t, m)

	state, err := m.Freeze(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(state) != 1 || state[0].Pid != int(s.Pid) || state[0].PTYMaster < 0 || state[0].PTYSlave < 0 {
		t.Fatalf("state %+v", state)
	}
	for name, err := range map[string]error{
		"write":  m.Write(s.Id, []byte("x")),
		"resize": m.Resize(s.Id, 100, 30),
		"kill":   m.Kill(s.Id),
		"forget": m.Forget(s.Id),
	} {
		var re *rpc.Error
		if !errors.As(err, &re) || re.Code != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
			t.Errorf("%s while frozen: %v", name, err)
		}
	}
	if _, err := m.Create(context.Background(), CreateOptions{Argv: []string{"true"}, Cwd: t.TempDir()}); err == nil {
		t.Error("create while frozen succeeded")
	}
	m.Thaw()
	// The duplicates are closed again.
	if _, err := unix.FcntlInt(uintptr(state[0].PTYMaster), unix.F_GETFD, 0); err == nil {
		t.Error("thaw left the duplicate PTY master open")
	}
	if err := m.Write(s.Id, []byte("after thaw\n")); err != nil {
		t.Fatal(err)
	}
	readUntil(t, watch(t, m, s.Id, 0), "after thaw")
}

// Input queued while frozen is not lost: it is written after Thaw, in order.
func TestFrozenInputHeldInOrder(t *testing.T) {
	m, _ := newManager(t, nil)
	s := catSession(t, m)
	if err := m.Write(s.Id, []byte("one\n")); err != nil {
		t.Fatal(err)
	}
	if _, err := m.Freeze(5 * time.Second); err != nil {
		t.Fatal(err)
	}
	m.Thaw()
	if err := m.Write(s.Id, []byte("two\n")); err != nil {
		t.Fatal(err)
	}
	out := readUntil(t, watch(t, m, s.Id, 0), "two")
	if i, j := bytes.Index(out, []byte("one")), bytes.Index(out, []byte("two")); i < 0 || j < i {
		t.Fatalf("output %q", out)
	}
}

// Freeze, a JSON round trip of the state, Detach and Adopt into another
// manager: what a hand-off does, minus the exec. The process stays the
// same, answers input, and output sequence numbers continue.
func TestHandoffRoundTrip(t *testing.T) {
	m, _ := newManager(t, nil)
	s := catSession(t, m)
	if err := m.Write(s.Id, []byte("before\n")); err != nil {
		t.Fatal(err)
	}
	readUntil(t, watch(t, m, s.Id, 0), "before\r\nbefore")
	done := create(t, m, "sh", "-c", "echo finished; exit 3")
	drain(t, watch(t, m, done.Id, 0))
	tailBefore, err := m.Tail(s.Id, 0)
	if err != nil {
		t.Fatal(err)
	}

	state, err := m.Freeze(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	m.Detach()
	m.Close() // after a hand-off: must not kill the sessions
	var back []HandoffSession
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatal(err)
	}

	m2 := New(events.New(), nil)
	t.Cleanup(m2.Close)
	if lost := m2.Adopt(back); len(lost) != 0 {
		t.Fatalf("lost %v", lost)
	}
	got, err := m2.Get(s.Id)
	if err != nil {
		t.Fatal(err)
	}
	if got.Pid != s.Pid || got.State != avenv1.SessionState_SESSION_STATE_RUNNING {
		t.Fatalf("adopted %+v", got)
	}
	tail, err := m2.Tail(s.Id, 0)
	if err != nil {
		t.Fatal(err)
	}
	if tail.Seq != tailBefore.Seq || !bytes.Equal(tail.Data, tailBefore.Data) {
		t.Fatalf("scrollback changed: seq %d → %d", tailBefore.Seq, tail.Seq)
	}
	// Resuming from the last seq gets only new output.
	ch := watch(t, m2, s.Id, tail.Seq)
	if err := m2.Write(s.Id, []byte("after\n")); err != nil {
		t.Fatal(err)
	}
	out := readUntil(t, ch, "after\r\nafter")
	if strings.Contains(string(out), "before") || strings.Contains(string(out), "ready") {
		t.Fatalf("replayed old output: %q", out)
	}
	if after, _ := m2.Tail(s.Id, 0); after.Seq <= tail.Seq {
		t.Fatalf("seq did not continue: %d after %d", after.Seq, tail.Seq)
	}

	ended, err := m2.Get(done.Id)
	if err != nil || ended.State != avenv1.SessionState_SESSION_STATE_EXITED || ended.ExitCode != 3 {
		t.Fatalf("exited session %+v, %v", ended, err)
	}
	if o := drain(t, watch(t, m2, done.Id, 0)); !strings.Contains(string(data(o)), "finished") {
		t.Fatalf("exited session's scrollback %q", data(o))
	}

	// The adopted process's exit is seen (waited for by pid).
	if err := m2.Kill(s.Id); err != nil {
		t.Fatal(err)
	}
	waitExit(t, m2, s.Id)
}

// A process that exits while frozen is carried over as exited-to-drain:
// its last output and exit code still arrive.
func TestHandoffExitWhileFrozen(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "sh", "-c", `echo ready; read x; echo bye; exit 5`)
	readUntil(t, watch(t, m, s.Id, 0), "ready")
	state, err := m.Freeze(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	// The child cannot get input now; end it by signal instead.
	if err := syscall.Kill(int(s.Pid), syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	time.Sleep(200 * time.Millisecond) // run sees the exit and holds it
	b, _ := json.Marshal(state)
	m.Detach()
	// The state predates the exit; the adopting manager waits for the pid
	// and gets the exit the old run already reaped (one wait per pid).
	var back []HandoffSession
	_ = json.Unmarshal(b, &back)
	m2 := New(events.New(), nil)
	t.Cleanup(m2.Close)
	if lost := m2.Adopt(back); len(lost) != 0 {
		t.Fatalf("lost %v", lost)
	}
	waitExit(t, m2, s.Id)
	got, _ := m2.Get(s.Id)
	if got.ExitCode != 128+int32(syscall.SIGTERM) {
		t.Fatalf("exit code %d", got.ExitCode)
	}
}

func TestAdoptBadStateKeepsScrollback(t *testing.T) {
	m := New(events.New(), nil)
	info := &avenv1.Session{Id: "ses_x", Title: "zsh", State: avenv1.SessionState_SESSION_STATE_RUNNING}
	b, _ := json.Marshal(info) // not protobuf: unreadable
	lost := m.Adopt([]HandoffSession{
		{Info: b, PTYMaster: -1, PTYSlave: -1},
		{Info: mustProto(t, info), Pid: 1 << 30, PTYMaster: 1 << 20, PTYSlave: 1 << 20, LastSeq: 2,
			Chunks: []HandoffChunk{{Seq: 2, Data: []byte("kept")}}},
	})
	if len(lost) != 2 {
		t.Fatalf("lost %v", lost)
	}
	got, err := m.Get("ses_x")
	if err != nil || got.State != avenv1.SessionState_SESSION_STATE_EXITED {
		t.Fatalf("%+v %v", got, err)
	}
	if tail, _ := m.Tail("ses_x", 0); string(tail.Data) != "kept" || tail.Seq != 2 {
		t.Fatalf("tail %+v", tail)
	}
}

func mustProto(t *testing.T, m proto.Message) []byte {
	t.Helper()
	b, err := proto.Marshal(m)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

// The user's typing state survives the hand-off: a notice still waits for
// a half-typed line in the new build (UserInput).
func TestHandoffKeepsUserInput(t *testing.T) {
	m, _ := newManager(t, nil)
	s := catSession(t, m)
	if err := m.WriteUser(s.Id, []byte("half typed")); err != nil {
		t.Fatal(err)
	}
	at, draft, err := m.UserInput(s.Id)
	if err != nil || at.IsZero() || !draft {
		t.Fatalf("before: %v %v %v", at, draft, err)
	}
	state, err := m.Freeze(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	m.Detach()
	m.Close()
	var back []HandoffSession
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatal(err)
	}
	m2 := New(events.New(), nil)
	t.Cleanup(m2.Close)
	if lost := m2.Adopt(back); len(lost) != 0 {
		t.Fatalf("lost %v", lost)
	}
	at2, draft2, err := m2.UserInput(s.Id)
	if err != nil || !draft2 || at2.UnixMilli() != at.UnixMilli() {
		t.Fatalf("after: %v %v %v (before %v)", at2, draft2, err, at)
	}
	if err := m2.Kill(s.Id); err != nil {
		t.Fatal(err)
	}
	waitExit(t, m2, s.Id)
}

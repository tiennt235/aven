//go:build !windows

package sessions

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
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

// A child that exits after Freeze took its snapshot (between Freeze and
// the exec) keeps its exit code: HoldExits records the exits collected
// since, and stops collecting, so later ones are left for the next build.
func TestHoldExitsRecordsExitsAfterFreeze(t *testing.T) {
	m, _ := newManager(t, nil)
	early := create(t, m, "sh", "-c", `echo ready; read x; exit 7`)
	readUntil(t, watch(t, m, early.Id, 0), "ready")
	late := create(t, m, "sh", "-c", `echo ready; read x; exit 9`)
	readUntil(t, watch(t, m, late.Id, 0), "ready")
	state, err := m.Freeze(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(m.Thaw)
	syscall.Kill(int(early.Pid), syscall.SIGTERM)
	r := reap(int(early.Pid))
	select {
	case <-r.done:
	case <-time.After(5 * time.Second):
		t.Fatal("exit not collected")
	}
	release := HoldExits(state)
	byPid := map[int]HandoffSession{}
	for _, h := range state {
		byPid[h.Pid] = h
	}
	if h := byPid[int(early.Pid)]; !h.ExitKnown || h.ExitCode != 128+int(syscall.SIGTERM) {
		t.Fatalf("early exit not recorded: %+v", h)
	}
	if h := byPid[int(late.Pid)]; h.ExitKnown {
		t.Fatalf("running child recorded as exited: %+v", h)
	}
	// Held: an exit now is not collected; the zombie waits.
	syscall.Kill(int(late.Pid), syscall.SIGTERM)
	time.Sleep(3 * reapTick / 2)
	select {
	case <-reap(int(late.Pid)).done:
		t.Fatal("collected an exit while held")
	default:
	}
	release()
	select {
	case <-reap(int(late.Pid)).done:
	case <-time.After(5 * time.Second):
		t.Fatal("exit not collected after release")
	}
}

// Input accepted while a hand-off freezes the sessions is never dropped:
// each Write either fails with FAILED_PRECONDITION or ends up in the
// state (or was written before), so every accepted line reaches the
// adopting manager's process.
func TestWriteDuringFreezeIsNotLost(t *testing.T) {
	m, _ := newManager(t, nil)
	s := catSession(t, m)
	var accepted []string
	stop := make(chan struct{})
	done := make(chan struct{})
	go func() {
		defer close(done)
		for i := 0; i < 2000; i++ {
			select {
			case <-stop:
				return
			default:
			}
			line := fmt.Sprintf("w%d\n", i)
			err := m.Write(s.Id, []byte(line))
			if err == nil {
				accepted = append(accepted, strings.TrimSpace(line))
				time.Sleep(500 * time.Microsecond) // within what a tty buffers
				continue
			}
			var re *rpc.Error
			if !errors.As(err, &re) || re.Code != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
				if !strings.Contains(err.Error(), "full") {
					t.Errorf("write: %v", err)
					return
				}
			}
			time.Sleep(time.Millisecond)
		}
	}()
	time.Sleep(20 * time.Millisecond)
	state, err := m.Freeze(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(20 * time.Millisecond) // writes refused from here
	close(stop)
	<-done
	b, _ := json.Marshal(state)
	m.Detach()
	var back []HandoffSession
	_ = json.Unmarshal(b, &back)
	m2 := New(events.New(), nil)
	t.Cleanup(m2.Close)
	if lost := m2.Adopt(back); len(lost) != 0 {
		t.Fatalf("lost %v", lost)
	}
	if len(accepted) == 0 {
		t.Fatal("no write accepted")
	}
	// Each accepted line shows twice: the terminal's echo, then cat's copy.
	// They need not be adjacent: when cat lags, several echoes come first
	// ("w8\r\nw9\r\nw8\r\nw9"), so wait for the last line's second copy.
	last := accepted[len(accepted)-1]
	out := readUntilLines(t, watch(t, m2, s.Id, 0), last, 2)
	seen := lineCounts(out)
	for _, l := range accepted {
		if seen[l] != 2 {
			t.Fatalf("accepted %q seen %d times, want echo and output (%d accepted) in %q", l, seen[l], len(accepted), out)
		}
	}
}

// lineCounts counts the whole lines of terminal output.
func lineCounts(out []byte) map[string]int {
	n := map[string]int{}
	for _, l := range strings.Split(string(out), "\r\n") {
		n[l]++
	}
	return n
}

// readUntilLines reads ch until line has shown as a whole line times times.
func readUntilLines(t *testing.T, ch <-chan Output, line string, times int) []byte {
	t.Helper()
	var buf []byte
	timeout := time.After(10 * time.Second)
	for {
		// A last line without its "\r\n" may still grow ("w1" into "w12").
		if i := bytes.LastIndex(buf, []byte("\r\n")); i >= 0 && lineCounts(buf[:i+2])[line] >= times {
			return buf
		}
		select {
		case o, ok := <-ch:
			if !ok {
				t.Fatalf("channel closed before %q showed %d times; got %q", line, times, buf)
			}
			buf = append(buf, o.Data...)
		case <-timeout:
			t.Fatalf("timed out waiting for %q to show %d times; got %q", line, times, buf)
		}
	}
}

// A Freeze that starts between Write's checks and its queueing waits for
// the input to be queued, and carries it over.
func TestWriteRacingFreezeIsCarriedOver(t *testing.T) {
	m, _ := newManager(t, nil)
	s := catSession(t, m)
	frozen := make(chan []HandoffSession, 1)
	m.beforeEnqueue = func() {
		m.beforeEnqueue = nil
		go func() {
			st, err := m.Freeze(5 * time.Second)
			if err != nil {
				t.Error(err)
			}
			frozen <- st
		}()
		time.Sleep(100 * time.Millisecond) // Freeze runs as far as it can
	}
	if err := m.Write(s.Id, []byte("raced\n")); err != nil {
		t.Fatal(err)
	}
	state := <-frozen
	b, _ := json.Marshal(state)
	m.Detach()
	var back []HandoffSession
	_ = json.Unmarshal(b, &back)
	m2 := New(events.New(), nil)
	t.Cleanup(m2.Close)
	if lost := m2.Adopt(back); len(lost) != 0 {
		t.Fatalf("lost %v", lost)
	}
	readUntil(t, watch(t, m2, s.Id, 0), "raced\r\nraced")
}

// Input queued just before Freeze marks the session lets the writer park
// before Freeze starts waiting for it. That park counts: Freeze must not
// take it for one left over from an earlier hand-off, wait the full timeout
// and drop the terminal from the hand-off.
func TestWriterParkedBeforeFreezeWaitsCounts(t *testing.T) {
	m, _ := newManager(t, nil)
	info := catSession(t, m)
	s, err := m.get(info.Id)
	if err != nil {
		t.Fatal(err)
	}
	m.afterFreezeMark = func() {
		s.input <- []byte("raced\n") // accepted by Write before the mark
		for end := time.Now().Add(2 * time.Second); len(s.parkedW) == 0; {
			if time.Now().After(end) {
				t.Fatal("writer did not park")
			}
			time.Sleep(time.Millisecond)
		}
	}
	state, err := m.Freeze(time.Second)
	if err != nil {
		t.Fatal(err)
	}
	b, _ := json.Marshal(state)
	m.Detach()
	var back []HandoffSession
	_ = json.Unmarshal(b, &back)
	m2 := New(events.New(), nil)
	t.Cleanup(m2.Close)
	if lost := m2.Adopt(back); len(lost) != 0 {
		t.Fatalf("lost %v", lost)
	}
	readUntil(t, watch(t, m2, info.Id, 0), "raced\r\nraced")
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

// Output recorded from a failing run of TestWriteDuringFreezeIsNotLost
// before it waited this way: cat lagged, so the echoes of w14 to w18 came
// before cat's copies and "w18\r\nw18" never showed, though nothing was
// lost.
func TestReadUntilLinesLaggingCat(t *testing.T) {
	ch := make(chan Output, 2)
	ch <- Output{Data: []byte("w12\r\nw12\r\nw13\r\nw13\r\nw14\r\nw15\r\nw16\r\nw17\r\nw18\r\nw14\r\nw15\r\nw16\r\nw1")}
	ch <- Output{Data: []byte("7\r\nw18\r\n")}
	out := readUntilLines(t, ch, "w18", 2)
	if bytes.Contains(out, []byte("w18\r\nw18")) {
		t.Fatal("fixture no longer has the lagging shape")
	}
	if n := lineCounts(out)["w17"]; n != 2 {
		t.Fatalf("w17 seen %d times", n)
	}
}

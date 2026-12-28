package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func readSpool(t *testing.T, path string) []spoolEntry {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var out []spoolEntry
	for line := range bytes.SplitSeq(b, []byte{'\n'}) {
		if len(line) == 0 {
			continue
		}
		var e spoolEntry
		if err := json.Unmarshal(line, &e); err != nil {
			t.Fatalf("bad line %q: %v", line, err)
		}
		out = append(out, e)
	}
	return out
}

// The daemon is down: hooks spool and exit fast; the next hook that
// reaches the daemon replays them first, in order.
func TestHookSpoolReplay(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	spool := f.svc.spoolPath()

	t.Setenv("AVEN_AGENT_ID", a.Id)
	t.Setenv("AVEN_SOCKET", filepath.Join(t.TempDir(), "none.sock"))
	t.Setenv(spoolEnv, spool)
	for _, h := range []struct{ event, payload string }{
		{"UserPromptSubmit", `{"prompt":"go"}`},
		{"SubagentStart", `{"agent_id":"x"}`},
		{"Notification", `{"message":"Claude needs your permission to use Bash"}`},
		{"SubagentStart", `not json`},
	} {
		withStdin(t, h.payload)
		start := time.Now()
		if err := RunHook([]string{h.event}, io.Discard); err != nil {
			t.Fatalf("%s: %v", h.event, err)
		}
		// The budget is 50 ms; leave CI some room.
		if d := time.Since(start); d > 250*time.Millisecond {
			t.Fatalf("%s took %v", h.event, d)
		}
	}
	got := readSpool(t, spool)
	if len(got) != 4 || got[0].Event != "UserPromptSubmit" || string(got[2].Payload) != `{"message":"Claude needs your permission to use Bash"}` ||
		got[3].Payload != nil || got[0].AgentID != a.Id || got[0].TimeUnixMs == 0 {
		t.Fatalf("spool = %+v", got)
	}
	if runtime.GOOS != "windows" {
		if fi, _ := os.Stat(spool); fi.Mode().Perm() != 0o600 {
			t.Fatalf("spool mode = %v", fi.Mode())
		}
	}
	// Dropped on replay: too old, and an agent this daemon does not know.
	if err := appendSpool(spool, spoolEntry{AgentID: a.Id, Event: "Stop", TimeUnixMs: time.Now().Add(-25 * time.Hour).UnixMilli()}); err != nil {
		t.Fatal(err)
	}
	if err := appendSpool(spool, spoolEntry{AgentID: "agt_gone", Event: "Stop", TimeUnixMs: time.Now().UnixMilli()}); err != nil {
		t.Fatal(err)
	}

	// The daemon is back: the next hook replays the spool before its own.
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	t.Setenv("AVEN_SOCKET", serveUnix(t, srv))
	withStdin(t, `{"agent_id":"y"}`)
	if err := RunHook([]string{"SubagentStart"}, io.Discard); err != nil {
		t.Fatal(err)
	}
	ag, _ := f.svc.Get(ctx, a.Id)
	if ag.Status != avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT || ag.StatusDetail != "Claude needs your permission to use Bash" || ag.RunningSubagents != 3 {
		t.Fatalf("after replay: %v %q %d", ag.Status, ag.StatusDetail, ag.RunningSubagents)
	}
	if b, _ := os.ReadFile(spool); len(b) != 0 {
		t.Fatalf("spool not emptied: %q", b)
	}
	if n := f.svc.ReplaySpool(ctx); n != 0 {
		t.Fatalf("second replay applied %d", n)
	}
}

// A daemon starting up replays the spool too; agents that were live when
// the old one stopped are ERROR by then, so their events change nothing.
func TestHookSpoolReplayOnStart(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	ctx := context.Background()
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	if err := appendSpool(f.svc.spoolPath(), spoolEntry{AgentID: a.Id, Event: "Stop", TimeUnixMs: time.Now().UnixMilli()}); err != nil {
		t.Fatal(err)
	}
	if _, err := New(ctx, f.db, f.bus, f.terms, Options{SocketPath: "/run/a.sock", DataDir: f.data}); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(f.svc.spoolPath()); len(b) != 0 {
		t.Fatalf("spool not emptied: %q", b)
	}
	if ag, _ := f.svc.Get(ctx, a.Id); ag.Status != avenv1.AgentStatus_AGENT_STATUS_ERROR || ag.StatusDetail != endedByRestartDetail || !ag.EndedByRestart {
		t.Fatalf("agent = %v %q", ag.Status, ag.StatusDetail)
	}
}

func TestHookSpoolBound(t *testing.T) {
	spool := filepath.Join(t.TempDir(), "s", spoolName)
	pad := strings.Repeat("x", 10_000)
	const n = 150 // ~1.5 MB of events
	for i := range n {
		p := fmt.Sprintf(`{"i":%d,"pad":%q}`, i, pad)
		if err := appendSpool(spool, spoolEntry{AgentID: "agt_1", Event: "Notification", Payload: json.RawMessage(p), TimeUnixMs: 1}); err != nil {
			t.Fatal(err)
		}
	}
	fi, err := os.Stat(spool)
	if err != nil {
		t.Fatal(err)
	}
	if fi.Size() > maxSpool || fi.Size() < maxSpool-20_000 {
		t.Fatalf("size = %d", fi.Size())
	}
	got := readSpool(t, spool) // every line still whole JSON
	idx := func(e spoolEntry) int {
		var p struct{ I int }
		json.Unmarshal(e.Payload, &p)
		return p.I
	}
	if idx(got[len(got)-1]) != n-1 || idx(got[0]) != n-len(got) {
		t.Fatalf("kept %d..%d of %d", idx(got[0]), idx(got[len(got)-1]), n)
	}
	for i := 1; i < len(got); i++ {
		if idx(got[i]) != idx(got[i-1])+1 {
			t.Fatalf("gap at %d", i)
		}
	}

	if err := appendSpool(spool, spoolEntry{AgentID: "agt_1", Event: "Big", Payload: json.RawMessage(`"` + strings.Repeat("y", maxSpool) + `"`)}); err == nil {
		t.Fatal("event larger than the bound: want error")
	}
}

// Hooks of parallel tool calls or several agents append at once; the lock
// keeps every line whole and loses none.
func TestHookSpoolConcurrentWriters(t *testing.T) {
	spool := filepath.Join(t.TempDir(), spoolName)
	const writers, each = 8, 25
	var wg sync.WaitGroup
	errs := make(chan error, writers*each)
	for w := range writers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := range each {
				p := fmt.Sprintf(`{"w":%d,"i":%d,"pad":%q}`, w, i, strings.Repeat("z", 2000))
				// Each call opens its own file, as separate hook
				// processes do, so they contend for the lock.
				for {
					err := appendSpool(spool, spoolEntry{AgentID: fmt.Sprint("agt_", w), Event: "PreToolUse", Payload: json.RawMessage(p), TimeUnixMs: 1})
					if err != errLockBusy {
						errs <- err
						break
					}
				}
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	got := readSpool(t, spool)
	if len(got) != writers*each {
		t.Fatalf("%d lines, want %d", len(got), writers*each)
	}
	// Each writer's own events stay in order.
	last := map[string]int{}
	for _, e := range got {
		var p struct{ I int }
		json.Unmarshal(e.Payload, &p)
		if prev, ok := last[e.AgentID]; ok && p.I != prev+1 {
			t.Fatalf("%s: %d after %d", e.AgentID, p.I, prev)
		}
		last[e.AgentID] = p.I
	}
}

// The same across processes: hook processes run this test binary as
// writers (TestHookSpoolWriterProcess).
func TestHookSpoolConcurrentProcesses(t *testing.T) {
	spool := filepath.Join(t.TempDir(), spoolName)
	const procs, each = 4, 30
	var wg sync.WaitGroup
	errs := make(chan error, procs)
	for p := range procs {
		wg.Add(1)
		go func() {
			defer wg.Done()
			cmd := exec.Command(os.Args[0], "-test.run=^TestHookSpoolWriterProcess$")
			cmd.Env = append(os.Environ(), "AVEN_TEST_SPOOL="+spool, fmt.Sprintf("AVEN_TEST_WRITER=%d", p), fmt.Sprintf("AVEN_TEST_EACH=%d", each))
			if out, err := cmd.CombinedOutput(); err != nil {
				errs <- fmt.Errorf("writer %d: %v\n%s", p, err, out)
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	if got := readSpool(t, spool); len(got) != procs*each {
		t.Fatalf("%d lines, want %d", len(got), procs*each)
	}
}

func TestHookSpoolWriterProcess(t *testing.T) {
	spool := os.Getenv("AVEN_TEST_SPOOL")
	if spool == "" {
		t.Skip("helper for TestHookSpoolConcurrentProcesses")
	}
	var each int
	fmt.Sscan(os.Getenv("AVEN_TEST_EACH"), &each)
	for i := range each {
		p := fmt.Sprintf(`{"i":%d,"pad":%q}`, i, strings.Repeat("w", 3000))
		for {
			err := appendSpool(spool, spoolEntry{AgentID: "agt_" + os.Getenv("AVEN_TEST_WRITER"), Event: "PreToolUse", Payload: json.RawMessage(p), TimeUnixMs: 1})
			if err == nil {
				break
			}
			if err != errLockBusy {
				t.Fatal(err)
			}
		}
	}
}

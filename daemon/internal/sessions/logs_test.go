//go:build !windows

package sessions

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/termlog"
)

func logged(t *testing.T, m *Manager, argv ...string) *avenv1.Session {
	t.Helper()
	s, err := m.Create(context.Background(), CreateOptions{Argv: argv, Cwd: t.TempDir(), Log: true})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

// waitFile polls until the file at p contains want.
func waitFile(t *testing.T, p, want string) string {
	t.Helper()
	var b []byte
	for i := 0; i < 1000; i++ {
		b, _ = os.ReadFile(p)
		if strings.Contains(string(b), want) {
			return string(b)
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("%s never held %q; it has %q", p, want, b)
	return ""
}

func rpcCode(err error) avenv1.ErrorCode {
	var re *rpc.Error
	if errors.As(err, &re) {
		return re.Code
	}
	return 0
}

// A logged session's output lands in its log as plain text: colors gone,
// a progress line redrawn with CR kept at its last state, the last partial
// line written when the session exits. A session without Log keeps none.
func TestLogWrittenStripped(t *testing.T) {
	m, _ := newManager(t, nil)
	dir := filepath.Join(t.TempDir(), "logs", "sessions")
	m.SetLogDir(dir)

	s := logged(t, m, "sh", "-c", `printf '\033[1;31mred\033[0m text\n'; printf '10%%\r'; sleep 0.05; printf '50%%\r100%%\n'; printf 'last'`)
	drain(t, watch(t, m, s.Id, 0))
	b, err := os.ReadFile(termlog.Path(dir, s.Id))
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != "red text\n100%\nlast" {
		t.Fatalf("log %q", b)
	}
	in, err := m.LogInfo(s.Id)
	if err != nil || in.Path != termlog.Path(dir, s.Id) || in.Bytes != int64(len(b)) || in.Rotated {
		t.Fatalf("LogInfo %+v %v", in, err)
	}

	// Forgotten (a terminal that closed by itself), the log is still found.
	if err := m.Forget(s.Id); err != nil {
		t.Fatal(err)
	}
	if in, err := m.LogInfo(s.Id); err != nil || in.Path != termlog.Path(dir, s.Id) {
		t.Fatalf("LogInfo after forget %+v %v", in, err)
	}

	user := create(t, m, "sh", "-c", "echo hi; sleep 30")
	if _, err := m.LogInfo(user.Id); rpcCode(err) != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("user terminal: %v", err)
	}
	if _, err := os.Stat(termlog.Path(dir, user.Id)); !os.IsNotExist(err) {
		t.Fatalf("user terminal has a log file: %v", err)
	}
	for _, id := range []string{"ses_gone", "../../etc/passwd"} {
		if _, err := m.LogInfo(id); rpcCode(err) != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
			t.Fatalf("%s: %v", id, err)
		}
	}
}

// Without a log directory nothing is logged and LogInfo says so.
func TestNoLogDir(t *testing.T) {
	m, _ := newManager(t, nil)
	s := logged(t, m, "true")
	drain(t, watch(t, m, s.Id, 0))
	if _, err := m.LogInfo(s.Id); rpcCode(err) != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("LogInfo: %v", err)
	}
}

// Rotation at the manager's cap keeps the newest output in two files.
func TestLogRotatesAtCap(t *testing.T) {
	m, _ := newManager(t, nil)
	dir := t.TempDir()
	m.SetLogDir(dir)
	m.logMax = 1000
	s := logged(t, m, "sh", "-c", `i=0; while [ $i -lt 300 ]; do echo "line $i"; i=$((i+1)); done`)
	drain(t, watch(t, m, s.Id, 0))
	in, err := m.LogInfo(s.Id)
	if err != nil || !in.Rotated {
		t.Fatalf("LogInfo %+v %v", in, err)
	}
	cur, _ := os.ReadFile(in.Path)
	old, _ := os.ReadFile(in.Path + ".1")
	if len(cur) > 1000 || len(old) > 1000 || !strings.HasSuffix(string(cur), "line 299\n") || in.Bytes != int64(len(cur)+len(old)) {
		t.Fatalf("cur %d bytes %q..., old %d bytes", len(cur), cur[:min(len(cur), 20)], len(old))
	}
	// Together they hold an unbroken run of the newest lines.
	all := strings.Split(strings.TrimSuffix(string(old)+string(cur), "\n"), "\n")
	for i, l := range all {
		if want := "line " + itoa(300-len(all)+i); l != want {
			t.Fatalf("line %d = %q, want %q", i, l, want)
		}
	}
}

func itoa(i int) string {
	b, _ := json.Marshal(i)
	return string(b)
}

// A hand-off carries the log: the new daemon appends to the same file,
// starting from the line the old one had not written yet.
func TestLogSurvivesHandoff(t *testing.T) {
	m, _ := newManager(t, nil)
	dir := t.TempDir()
	m.SetLogDir(dir)
	s := logged(t, m, "sh", "-c", `stty -echo; echo ready; exec cat`)
	readUntil(t, watch(t, m, s.Id, 0), "ready")
	p := termlog.Path(dir, s.Id)
	if err := m.Write(s.Id, []byte("one\n")); err != nil {
		t.Fatal(err)
	}
	waitFile(t, p, "one\n")
	state, err := m.Freeze(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	m.Detach()
	var back []HandoffSession
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatal(err)
	}
	if len(back) != 1 || !back[0].Logged {
		t.Fatalf("state %+v", back)
	}

	m2 := New(events.New(), nil)
	m2.SetLogDir(dir)
	t.Cleanup(m2.Close)
	if lost := m2.Adopt(back); len(lost) != 0 {
		t.Fatalf("lost %v", lost)
	}
	if err := m2.Write(s.Id, []byte("two\n")); err != nil {
		t.Fatal(err)
	}
	got := waitFile(t, p, "two\n")
	if got != "ready\none\ntwo\n" {
		t.Fatalf("log %q", got)
	}
	if _, err := m2.LogInfo(s.Id); err != nil {
		t.Fatal(err)
	}
}

// The line a hand-off interrupts is carried whole to the next daemon.
func TestLogHandoffCarriesPartialLine(t *testing.T) {
	m, _ := newManager(t, nil)
	dir := t.TempDir()
	m.SetLogDir(dir)
	// The shell prints half a line, waits for input, then ends it.
	s := logged(t, m, "sh", "-c", `stty -echo; printf 'par'; read x; printf 'tial\n'; exec cat`)
	readUntil(t, watch(t, m, s.Id, 0), "par")
	state, err := m.Freeze(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	if len(state) != 1 || string(state[0].LogLine) != "par" {
		t.Fatalf("state %+v", state)
	}
	m.Detach()
	m2 := New(events.New(), nil)
	m2.SetLogDir(dir)
	t.Cleanup(m2.Close)
	if lost := m2.Adopt(state); len(lost) != 0 {
		t.Fatalf("lost %v", lost)
	}
	if err := m2.Write(s.Id, []byte("go\n")); err != nil {
		t.Fatal(err)
	}
	if got := waitFile(t, termlog.Path(dir, s.Id), "\n"); got != "partial\n" {
		t.Fatalf("log %q", got)
	}
}

// CleanLogs deletes logs not written for LogMaxAge, but not a running
// terminal's (a dev server that has been quiet for a week).
func TestCleanLogs(t *testing.T) {
	m, _ := newManager(t, nil)
	dir := t.TempDir()
	m.SetLogDir(dir)
	live := logged(t, m, "sh", "-c", "echo up; sleep 30")
	waitFile(t, termlog.Path(dir, live.Id), "up\n")
	ended := logged(t, m, "sh", "-c", "echo done")
	drain(t, watch(t, m, ended.Id, 0))
	old := time.Now().Add(-LogMaxAge - time.Hour)
	for _, id := range []string{live.Id, ended.Id, "ses_forgotten"} {
		p := termlog.Path(dir, id)
		if id == "ses_forgotten" {
			if err := os.WriteFile(p, []byte("x\n"), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		if err := os.Chtimes(p, old, old); err != nil {
			t.Fatal(err)
		}
	}
	n, err := m.CleanLogs(time.Now())
	if err != nil || n != 2 {
		t.Fatalf("CleanLogs = %d, %v", n, err)
	}
	if _, err := os.Stat(termlog.Path(dir, live.Id)); err != nil {
		t.Fatalf("running terminal's log removed: %v", err)
	}
	if _, err := m.LogInfo(ended.Id); rpcCode(err) != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("ended terminal's log: %v", err)
	}
}

// read_session_log over the wire.
func TestReadSessionLogHandler(t *testing.T) {
	m, _ := newManager(t, nil)
	dir := t.TempDir()
	m.SetLogDir(dir)
	srv := rpc.NewTestServer(t)
	m.Register(srv)
	c := rpc.StartTest(t, srv)
	call := func(id string) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionLog{ReadSessionLog: &avenv1.ReadSessionLogRequest{SessionId: id}}})
	}

	s := logged(t, m, "sh", "-c", "echo hello")
	drain(t, watch(t, m, s.Id, 0))
	l := call(s.Id).GetSessionLog()
	if l.GetPath() != termlog.Path(dir, s.Id) || l.GetBytes() != uint64(len("hello\n")) || l.GetRotated() {
		t.Fatalf("session_log %v", l)
	}
	user := create(t, m, "sh", "-c", "sleep 30")
	for id, want := range map[string]avenv1.ErrorCode{
		user.Id:    avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION,
		"ses_none": avenv1.ErrorCode_ERROR_CODE_NOT_FOUND,
		"":         avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT,
	} {
		if r := call(id); r.GetError().GetCode() != want {
			t.Errorf("%q: %v", id, r)
		}
	}
}

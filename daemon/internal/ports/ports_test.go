package ports

import (
	"context"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// TestMain doubles as `avend open` for the shim tests: the shims exec the
// test binary with "open <url>".
func TestMain(m *testing.M) {
	if os.Getenv("AVEN_PORTS_TEST_HELPER") == "1" && len(os.Args) > 1 && os.Args[1] == "open" {
		if err := RunOpen(os.Args[2:]); err != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

type fakeWorktrees []*avenv1.Worktree

func (f fakeWorktrees) ListWorktrees(context.Context, *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error) {
	return f, nil
}

type fakeSessions []*avenv1.Session

func (f fakeSessions) List(string) []*avenv1.Session { return f }

func start(t *testing.T, wts Worktrees, sess Sessions, opts Options) (*rpc.TestClient, *events.Bus, *Service) {
	t.Helper()
	bus := events.New()
	svc := New(bus, wts, sess, opts)
	srv := rpc.NewTestServer(t)
	svc.Register(srv)
	c := rpc.StartTest(t, srv)
	t.Cleanup(svc.Close)
	return c, bus, svc
}

func wantOK(t *testing.T, f *avenv1.ServerFrame) *avenv1.ServerFrame {
	t.Helper()
	if e := f.GetError(); e != nil {
		t.Fatalf("unexpected error %v: %s", e.Code, e.Message)
	}
	return f
}

func wantErr(t *testing.T, f *avenv1.ServerFrame, code avenv1.ErrorCode, contains string) {
	t.Helper()
	e := f.GetError()
	if e == nil || e.Code != code || !strings.Contains(e.Message, contains) {
		t.Fatalf("want %v containing %q, got %v", code, contains, f)
	}
}

func listPorts(t *testing.T, c *rpc.TestClient, all bool) []*avenv1.ListeningPort {
	t.Helper()
	return wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListPorts{ListPorts: &avenv1.ListPortsRequest{All: all}}})).GetPortList().GetPorts()
}

func findPort(ps []*avenv1.ListeningPort, port int, addr string) *avenv1.ListeningPort {
	for _, p := range ps {
		if p.Port == uint32(port) && (addr == "" || p.Address == addr) {
			return p
		}
	}
	return nil
}

func listen(t *testing.T, addr string) net.Listener {
	t.Helper()
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { ln.Close() })
	return ln
}

func portOf(ln net.Listener) int { return ln.Addr().(*net.TCPAddr).Port }

func TestListPorts(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("port scanning is Linux, macOS and Windows only")
	}
	cwd, _ := os.Getwd()
	wts := fakeWorktrees{
		{Id: "wt_parent", Path: filepath.Dir(cwd)},
		{Id: "wt_here", Path: cwd},
		{Id: "wt_other", Path: cwd + "-other"},
	}
	// The session's shell is this test's parent process: the scan has to
	// walk up from the listener's pid to find it.
	sess := fakeSessions{{Id: "ses_parent", Pid: uint32(os.Getppid())}}
	c, _, _ := start(t, wts, sess, Options{})

	ln := listen(t, "127.0.0.1:0")
	p := findPort(listPorts(t, c, false), portOf(ln), "127.0.0.1")
	if p == nil {
		t.Fatalf("listener on %d not found", portOf(ln))
	}
	if p.Pid != uint32(os.Getpid()) || p.ProcessName == "" || !strings.Contains(p.Command, filepath.Base(os.Args[0])) {
		t.Fatalf("process details = %v", p)
	}
	// Windows cannot read another process's cwd (worktrees come from the
	// command line there; see TestWorktreeInCommand).
	if runtime.GOOS != "windows" && p.WorktreeId != "wt_here" {
		t.Fatalf("worktree = %q, want the longest matching path", p.WorktreeId)
	}
	if p.SessionId != "ses_parent" {
		t.Fatalf("session = %q", p.SessionId)
	}

	if ln6, err := net.Listen("tcp", "[::1]:0"); err == nil {
		defer ln6.Close()
		if findPort(listPorts(t, c, false), portOf(ln6), "::1") == nil {
			t.Fatalf("IPv6 listener on %d not found", portOf(ln6))
		}
	}
	all := listPorts(t, c, true)
	if findPort(all, portOf(ln), "127.0.0.1") == nil {
		t.Fatal("all=true lost our own port")
	}

	ln.Close()
	if findPort(listPorts(t, c, false), portOf(ln), "127.0.0.1") != nil {
		t.Fatal("closed listener still reported")
	}
}

func TestPortsChanged(t *testing.T) {
	if runtime.GOOS != "linux" && runtime.GOOS != "darwin" && runtime.GOOS != "windows" {
		t.Skip("port scanning is Linux, macOS and Windows only")
	}
	old := scanInterval
	scanInterval = 50 * time.Millisecond
	t.Cleanup(func() { scanInterval = old })
	_, bus, svc := start(t, nil, nil, Options{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := bus.Subscribe(ctx)
	go svc.Run(ctx)

	waitList := func(cond func([]*avenv1.ListeningPort) bool) {
		t.Helper()
		deadline := time.After(10 * time.Second)
		for {
			select {
			case e := <-evs:
				if pl := e.GetPortsChanged(); pl != nil && cond(pl.Ports) {
					return
				}
			case <-deadline:
				t.Fatal("no matching ports_changed event")
			}
		}
	}
	waitList(func([]*avenv1.ListeningPort) bool { return true }) // initial list

	ln := listen(t, "127.0.0.1:0")
	port := portOf(ln)
	waitList(func(ps []*avenv1.ListeningPort) bool { return findPort(ps, port, "") != nil })
	ln.Close()
	waitList(func(ps []*avenv1.ListeningPort) bool { return findPort(ps, port, "") == nil })
}

func TestWorktreeAndSessionMapping(t *testing.T) {
	// Paths in the OS's own form: worktreeFor cleans worktree paths, which
	// turns "/" into "\" on Windows.
	p := filepath.FromSlash
	wts := []*avenv1.Worktree{{Id: "a", Path: p("/w/app")}, {Id: "b", Path: p("/w/app/sub")}, {Id: "c", Path: p("/w/application")}}
	for cwd, want := range map[string]string{
		"/w/app":          "a",
		"/w/app/x":        "a",
		"/w/app/sub/deep": "b",
		"/w/application":  "c",
		"/w/ap":           "",
		"":                "",
	} {
		if got := worktreeFor(wts, p(cwd)); got != want {
			t.Errorf("worktreeFor(%q) = %q, want %q", cwd, got, want)
		}
	}
	pr := mapProcs{10: {ppid: 5}, 5: {ppid: 1}, 20: {ppid: 1}}
	sess := map[uint32]string{5: "ses_shell"}
	if got := sessionFor(pr, sess, 10); got != "ses_shell" {
		t.Errorf("child of shell: %q", got)
	}
	if got := sessionFor(pr, sess, 20); got != "" {
		t.Errorf("unrelated process: %q", got)
	}
}

type mapProcs map[uint32]*procInfo

func (m mapProcs) info(pid uint32) *procInfo { return m[pid] }

func TestParseLsof(t *testing.T) {
	out := "p123\ncnode\nu501\nf20\ntIPv4\nn127.0.0.1:3000\nf21\ntIPv6\nn*:3000\np456\ncpython3\nu0\nf3\ntIPv6\nn[::1]:8000\nf4\ntIPv4\nn*:9000\n"
	ls, names := parseLsof([]byte(out))
	want := []listener{
		{port: 3000, addr: "127.0.0.1", pid: 123, uid: 501},
		{port: 3000, addr: "::", pid: 123, uid: 501},
		{port: 8000, addr: "::1", pid: 456, uid: 0},
		{port: 9000, addr: "0.0.0.0", pid: 456, uid: 0},
	}
	if len(ls) != len(want) {
		t.Fatalf("got %v", ls)
	}
	for i := range want {
		if ls[i] != want[i] {
			t.Errorf("listener %d = %+v, want %+v", i, ls[i], want[i])
		}
	}
	if names[123] != "node" || names[456] != "python3" {
		t.Errorf("names = %v", names)
	}
}

func TestWorktreeInCommand(t *testing.T) {
	sep := string(filepath.Separator)
	root := filepath.Join(sep+"w", "app")
	wts := []*avenv1.Worktree{{Id: "a", Path: root}, {Id: "b", Path: filepath.Join(root, "web")}, {Id: "c", Path: root + "lication"}}
	for cmd, want := range map[string]string{
		"node " + filepath.Join(root, "server.js"):              "a",
		"node " + filepath.Join(root, "web", "vite.js") + " -p": "b",
		`python "` + root + `" serve`:                           "a",
		"node " + root + "lication" + sep + "x.js":              "c",
		"node " + root + "x" + sep + "y.js":                     "",
		"":                                                      "",
	} {
		if got := worktreeInCommand(wts, cmd); got != want {
			t.Errorf("worktreeInCommand(%q) = %q, want %q", cmd, got, want)
		}
	}
}

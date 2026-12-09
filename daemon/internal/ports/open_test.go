package ports

import (
	"bytes"
	"context"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func openReq(u string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_OpenUrl{OpenUrl: &avenv1.OpenUrlRequest{Url: u, SessionId: "ses_1"}}}
}

func TestOpenURLValidation(t *testing.T) {
	c, bus, _ := start(t, nil, nil, Options{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := bus.Subscribe(ctx)
	for _, u := range []string{"http://localhost:3000/cb?code=1", "https://github.com/login", "mailto:dev@example.com", "HTTP://EXAMPLE.COM"} {
		wantOK(t, c.Call(openReq(u)))
		e := (<-evs).GetUrlOpenRequested()
		if e.GetUrl() != u || e.GetSessionId() != "ses_1" || e.GetAtUnixMs() == 0 {
			t.Fatalf("event for %s = %v", u, e)
		}
	}
	// Schemes the app does not open: refused with the reason, and still
	// published so the app can say what a session tried to open.
	for _, u := range []string{"file:///tmp/report.html", "javascript:alert(1)", "ftp://host/file", "vscode://open"} {
		wantErr(t, c.Call(openReq(u)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "only http, https and mailto")
		if e := (<-evs).GetUrlOpenRequested(); e.GetUrl() != u {
			t.Fatalf("event for refused %s = %v", u, e)
		}
	}
	// Not URLs at all: refused, nothing published.
	for _, u := range []string{"", "http://", "/tmp/report.html"} {
		wantErr(t, c.Call(openReq(u)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "")
	}
	if len(evs) != 0 {
		t.Fatal("invalid URL published an event")
	}
}

// serveSocket serves a Service on a unix socket the shims can reach.
func serveSocket(t *testing.T) (string, *events.Bus) {
	t.Helper()
	dir, err := os.MkdirTemp("", "aven")
	if err != nil {
		t.Fatal(err)
	}
	sock := filepath.Join(dir, "d.sock")
	if runtime.GOOS == "windows" {
		sock = `\\.\pipe\aven-test-` + filepath.Base(dir)
	}
	bus := events.New()
	svc := New(bus, nil, nil, Options{})
	srv := rpc.NewTestServer(t)
	svc.Register(srv)
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.ServeLocal(ctx, sock) }()
	t.Cleanup(func() {
		cancel()
		<-done
		svc.Close()
		os.RemoveAll(dir)
	})
	for i := 0; ; i++ {
		if c, err := rpc.DialLocal(context.Background(), sock); err == nil {
			c.Close()
			break
		}
		if i == 200 {
			t.Fatal("server did not start")
		}
		time.Sleep(10 * time.Millisecond)
	}
	return sock, bus
}

func TestShims(t *testing.T) {
	sock, bus := serveSocket(t)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := bus.Subscribe(ctx)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	dir := filepath.Join(t.TempDir(), "shims dir") // spaces survive quoting
	if err := InstallShims(dir, self, sock); err != nil {
		t.Fatal(err)
	}
	// Installing again overwrites.
	if err := InstallShims(dir, self, sock); err != nil {
		t.Fatal(err)
	}

	exitCode := func(shim, url string) (int, string) {
		t.Helper()
		cmd := exec.Command(filepath.Join(dir, shimFile(shim)), url)
		// No AVEN_SOCKET here: the shim carries the socket itself.
		cmd.Env = append(os.Environ(), "AVEN_PORTS_TEST_HELPER=1", "AVEN_SESSION_ID=ses_shim", "AVEN_SOCKET=")
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		err := cmd.Run()
		var exit *exec.ExitError
		if err != nil && !errors.As(err, &exit) {
			t.Fatalf("%s %s: %v", shim, url, err)
		}
		return cmd.ProcessState.ExitCode(), stderr.String()
	}
	run := func(shim, url string) string {
		t.Helper()
		code, out := exitCode(shim, url)
		if code != 0 {
			t.Fatalf("%s %s: exit %d (%s)", shim, url, code, out)
		}
		return out
	}
	for _, shim := range shimNames {
		fi, err := os.Stat(filepath.Join(dir, shimFile(shim)))
		if err != nil || (runtime.GOOS != "windows" && fi.Mode().Perm()&0o111 == 0) {
			t.Fatalf("%s not executable: %v", shim, err)
		}
		u := "http://localhost:5173/?via=" + shim
		if out := run(shim, u); !strings.Contains(out, "Opening "+u+" in your browser") {
			t.Fatalf("%s stderr = %q", shim, out)
		}
		select {
		case e := <-evs:
			if r := e.GetUrlOpenRequested(); r.GetUrl() != u || r.GetSessionId() != "ses_shim" {
				t.Fatalf("event = %v", e)
			}
		case <-time.After(5 * time.Second):
			t.Fatalf("%s: no url_open_requested", shim)
		}
	}

	// A refused URL says why on stderr, never "Opening", and exits 1.
	code, out := exitCode("xdg-open", "file:///etc/passwd")
	if code != 1 || !strings.Contains(out, "not opening file:///etc/passwd: a session can open only http, https and mailto links") || strings.Contains(out, "Opening ") {
		t.Fatalf("refused URL: exit %d, stderr %q", code, out)
	}
	select {
	case e := <-evs:
		if e.GetUrlOpenRequested().GetUrl() != "file:///etc/passwd" {
			t.Fatalf("event = %v", e)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("refused URL: no event for the app's notice")
	}
}

func TestRunOpenWithoutDaemon(t *testing.T) {
	t.Setenv("AVEN_SOCKET", filepath.Join(t.TempDir(), "missing.sock"))
	began := time.Now()
	if err := RunOpen([]string{"http://localhost:1"}); err != nil {
		t.Fatal(err)
	}
	if err := RunOpen(nil); err != nil {
		t.Fatal(err)
	}
	if d := time.Since(began); d > 3*time.Second {
		t.Fatalf("took %v", d)
	}
}

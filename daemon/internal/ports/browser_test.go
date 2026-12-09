package ports

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func startBrowserReq(headed bool) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartBrowser{StartBrowser: &avenv1.StartBrowserRequest{WorktreeId: "wt_1", Headed: headed}}}
}

func stopBrowserReq(id string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopBrowser{StopBrowser: &avenv1.StopBrowserRequest{BrowserId: id}}}
}

// fakeChrome puts a "chromium" script on PATH (and only it) that records
// its arguments, prints a DevTools line and sleeps until killed.
func fakeChrome(t *testing.T, body string) (argsFile string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("sh script")
	}
	dir := t.TempDir()
	argsFile = filepath.Join(dir, "args")
	script := fmt.Sprintf("#!/bin/sh\nfor a in \"$@\"; do echo \"$a\"; done > %s\n%s\n", argsFile, body)
	if err := os.WriteFile(filepath.Join(dir, "chromium"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	return argsFile
}

// devToolsServer serves /json/version on a free port, as Chromium would.
func devToolsServer(t *testing.T) int {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte("{}"))
	}))
	t.Cleanup(srv.Close)
	return srv.Listener.Addr().(*net.TCPAddr).Port
}

func TestBrowserFake(t *testing.T) {
	port := devToolsServer(t)
	args := fakeChrome(t, fmt.Sprintf(`echo "[0101/000000.000:ERROR:x] noise" >&2
echo "DevTools listening on ws://127.0.0.1:%d/devtools/browser/abc-123" >&2
exec /bin/sleep 300`, port))
	c, bus, _ := start(t, nil, nil, Options{})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := bus.Subscribe(ctx)

	l := wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListBrowsers{ListBrowsers: &avenv1.ListBrowsersRequest{}}})).GetBrowserList()
	if filepath.Base(l.Executable) != "chromium" || len(l.Browsers) != 0 {
		t.Fatalf("list = %v", l)
	}
	b := wantOK(t, c.Call(startBrowserReq(false))).GetBrowser()
	if b.State != avenv1.BrowserState_BROWSER_STATE_RUNNING || b.CdpPort != uint32(port) || b.BrowserWsUrl != fmt.Sprintf("ws://127.0.0.1:%d/devtools/browser/abc-123", port) || b.WorktreeId != "wt_1" {
		t.Fatalf("browser = %v", b)
	}
	raw, _ := os.ReadFile(args)
	got := string(raw)
	for _, want := range []string{"--headless=new", "--remote-debugging-port=0", "--user-data-dir=", "--no-first-run", "--no-default-browser-check"} {
		if !strings.Contains(got, want) {
			t.Fatalf("args lack %s: %s", want, got)
		}
	}
	var profile string
	for _, a := range strings.Split(got, "\n") {
		if p, ok := strings.CutPrefix(a, "--user-data-dir="); ok {
			profile = p
		}
	}
	if _, err := os.Stat(profile); err != nil {
		t.Fatalf("profile dir: %v", err)
	}

	wantOK(t, c.Call(stopBrowserReq(b.Id)))
	if _, err := os.Stat(profile); !os.IsNotExist(err) {
		t.Fatalf("profile dir left behind: %v", err)
	}
	var states []avenv1.BrowserState
	for len(evs) > 0 {
		if u := (<-evs).GetBrowserUpserted(); u.GetId() == b.Id {
			states = append(states, u.State)
		}
	}
	if len(states) != 3 || states[0] != avenv1.BrowserState_BROWSER_STATE_STARTING || states[2] != avenv1.BrowserState_BROWSER_STATE_EXITED {
		t.Fatalf("states = %v", states)
	}
	wantErr(t, c.Call(stopBrowserReq(b.Id)), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")

	// Headed: no --headless.
	b = wantOK(t, c.Call(startBrowserReq(true))).GetBrowser()
	if raw, _ := os.ReadFile(args); strings.Contains(string(raw), "--headless") {
		t.Fatal("headed browser got --headless")
	}
	wantOK(t, c.Call(stopBrowserReq(b.Id)))
}

func TestBrowserDevToolsNeverReady(t *testing.T) {
	// A port that refuses connections: reported, but never serves.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := ln.Addr().(*net.TCPAddr).Port
	ln.Close()
	fakeChrome(t, fmt.Sprintf(`echo "DevTools listening on ws://127.0.0.1:%d/devtools/browser/x" >&2
exec /bin/sleep 300`, port))
	old := browserStartTimeout
	browserStartTimeout = time.Second
	t.Cleanup(func() { browserStartTimeout = old })
	c, _, svc := start(t, nil, nil, Options{})
	wantErr(t, c.Call(startBrowserReq(false)), avenv1.ErrorCode_ERROR_CODE_INTERNAL, "DevTools endpoint")
	if l := svc.listBrowsers(); len(l.Browsers) != 0 {
		t.Fatalf("browser left running: %v", l.Browsers)
	}
}

func TestBrowserCrashAndMissing(t *testing.T) {
	fakeChrome(t, `echo "cannot open display" >&2; exit 3`)
	c, _, _ := start(t, nil, nil, Options{})
	wantErr(t, c.Call(startBrowserReq(false)), avenv1.ErrorCode_ERROR_CODE_INTERNAL, "exited during startup")

	t.Setenv("PATH", t.TempDir())
	if runtime.GOOS != "darwin" {
		wantErr(t, c.Call(startBrowserReq(false)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "no Chrome")
		l := wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListBrowsers{ListBrowsers: &avenv1.ListBrowsersRequest{}}})).GetBrowserList()
		if l.Executable != "" {
			t.Fatalf("executable = %q", l.Executable)
		}
	}
}

// playwrightChrome finds a Chromium downloaded by Playwright, if any.
func playwrightChrome() string {
	home, _ := os.UserHomeDir()
	for _, pat := range []string{"chromium-*/chrome-linux*/chrome", "chromium-*/chrome-mac*/Chromium.app/Contents/MacOS/Chromium"} {
		if m, _ := filepath.Glob(filepath.Join(home, ".cache", "ms-playwright", pat)); len(m) > 0 {
			return m[len(m)-1]
		}
	}
	return ""
}

func TestBrowserReal(t *testing.T) {
	if testing.Short() {
		t.Skip("short")
	}
	if findChrome() == "" {
		p := playwrightChrome()
		if p == "" {
			t.Skip("no Chrome or Chromium installed")
		}
		// Playwright's binary is named "chrome": put its dir on PATH.
		t.Setenv("PATH", filepath.Dir(p)+string(os.PathListSeparator)+os.Getenv("PATH"))
	}
	c, _, svc := start(t, nil, nil, Options{})
	// A cold Chrome start on a CI runner can take longer than the test
	// client's 10s per-frame wait (the daemon itself allows
	// browserStartTimeout), so call the service with its own deadline.
	ctx, cancel := context.WithTimeout(context.Background(), browserStartTimeout+10*time.Second)
	defer cancel()
	b, err := svc.startBrowser(ctx, startBrowserReq(false).GetStartBrowser())
	if err != nil {
		t.Skipf("Chromium is installed but cannot start here: %v", err)
	}
	// startBrowser waited for this endpoint to answer; a slow runner still
	// gets a generous per-request timeout.
	resp, err := (&http.Client{Timeout: 15 * time.Second}).Get(fmt.Sprintf("http://127.0.0.1:%d/json/version", b.CdpPort))
	if err != nil {
		t.Fatalf("DevTools endpoint: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != 200 || !strings.HasPrefix(b.BrowserWsUrl, fmt.Sprintf("ws://127.0.0.1:%d/devtools/browser/", b.CdpPort)) {
		t.Fatalf("browser = %v, status %d", b, resp.StatusCode)
	}
	wantOK(t, c.Call(stopBrowserReq(b.Id)))
}

func TestWaitDevToolsPollsUntilReady(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/json/version" {
			http.NotFound(w, r)
			return
		}
		if calls.Add(1) < 3 {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		w.Write([]byte("{}"))
	}))
	defer srv.Close()
	port := srv.Listener.Addr().(*net.TCPAddr).Port
	if err := waitDevTools(context.Background(), port, time.Now().Add(10*time.Second), nil); err != nil {
		t.Fatal(err)
	}
	if n := calls.Load(); n != 3 {
		t.Fatalf("%d requests, want 3", n)
	}
}

func TestWaitDevToolsDeadlineAndExit(t *testing.T) {
	// A listener that accepts and never answers, like a busy Chromium.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	port := ln.Addr().(*net.TCPAddr).Port
	began := time.Now()
	err = waitDevTools(context.Background(), port, time.Now().Add(500*time.Millisecond), nil)
	if err == nil {
		t.Fatal("no error from a server that never answers")
	}
	if d := time.Since(began); d > 3*time.Second {
		t.Fatalf("waited %v past a 500ms deadline", d)
	}
	exited := make(chan struct{})
	close(exited)
	if err := waitDevTools(context.Background(), port, time.Now().Add(10*time.Second), exited); err == nil || time.Since(began) > 6*time.Second {
		t.Fatalf("exit not seen: %v after %v", err, time.Since(began))
	}
}

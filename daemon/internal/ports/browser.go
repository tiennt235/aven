package ports

import (
	"bufio"
	"context"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// chromeNames are looked up on PATH, in order.
var chromeNames = []string{"google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"}

// macBundles are tried on macOS, under / and the user's home.
var macBundles = []string{
	"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
	"/Applications/Chromium.app/Contents/MacOS/Chromium",
	"/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
}

// windowsInstalls are tried on Windows, under each of these env dirs.
var windowsInstalls = []struct{ env, rel string }{
	{"ProgramFiles", `Google\Chrome\Application\chrome.exe`},
	{"ProgramFiles(x86)", `Google\Chrome\Application\chrome.exe`},
	{"LOCALAPPDATA", `Google\Chrome\Application\chrome.exe`},
	{"LOCALAPPDATA", `Chromium\Application\chrome.exe`},
}

// browserStartTimeout bounds the wait for the DevTools port.
var browserStartTimeout = 30 * time.Second

var devtoolsLine = regexp.MustCompile(`DevTools listening on (ws://\S+)`)

type browser struct {
	cmd     *exec.Cmd
	dir     string // temp profile, removed on exit
	exited  chan struct{}
	stopped bool // guarded by Service.mu
	pb      *avenv1.BrowserInstance
}

// findChrome returns the Chrome or Chromium executable, or "".
func findChrome() string {
	for _, n := range chromeNames {
		if p, err := exec.LookPath(n); err == nil {
			return p
		}
	}
	if runtime.GOOS == "windows" {
		for _, w := range windowsInstalls {
			if base := os.Getenv(w.env); base != "" {
				p := filepath.Join(base, w.rel)
				if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
					return p
				}
			}
		}
	}
	if runtime.GOOS == "darwin" {
		home, _ := os.UserHomeDir()
		for _, b := range macBundles {
			for _, p := range []string{b, filepath.Join(home, b)} {
				if fi, err := os.Stat(p); err == nil && !fi.IsDir() {
					return p
				}
			}
		}
	}
	return ""
}

func (s *Service) publishBrowserLocked(b *browser) {
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_BrowserUpserted{BrowserUpserted: proto.Clone(b.pb).(*avenv1.BrowserInstance)}})
}

// startBrowser launches Chromium with a DevTools port on 127.0.0.1 and
// returns once the port is known.
func (s *Service) startBrowser(ctx context.Context, req *avenv1.StartBrowserRequest) (*avenv1.BrowserInstance, error) {
	exe := findChrome()
	if exe == "" {
		return nil, rpc.InvalidArgument("no Chrome or Chromium found on this machine (looked for %s)", strings.Join(chromeNames, ", "))
	}
	dir, err := os.MkdirTemp("", "aven-browser-")
	if err != nil {
		return nil, err
	}
	args := []string{
		"--remote-debugging-port=0",
		"--user-data-dir=" + dir,
		"--no-first-run",
		"--no-default-browser-check",
	}
	if !req.GetHeaded() {
		args = append([]string{"--headless=new"}, args...)
	}
	if runtime.GOOS == "linux" && os.Geteuid() == 0 {
		args = append(args, "--no-sandbox") // Chromium refuses to run as root otherwise
	}
	args = append(args, "about:blank")
	cmd := exec.Command(exe, args...)
	ownGroup(cmd)
	stderr, err := cmd.StderrPipe()
	if err != nil {
		os.RemoveAll(dir)
		return nil, err
	}
	if err := cmd.Start(); err != nil {
		os.RemoveAll(dir)
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "start %s: %v", exe, err)
	}
	b := &browser{cmd: cmd, dir: dir, exited: make(chan struct{}), pb: &avenv1.BrowserInstance{
		Id:         ids.New("brw"),
		State:      avenv1.BrowserState_BROWSER_STATE_STARTING,
		Executable: exe,
		WorktreeId: req.GetWorktreeId(),
	}}
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		killGroup(cmd)
		cmd.Wait()
		os.RemoveAll(dir)
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "daemon is shutting down")
	}
	s.browsers[b.pb.Id] = b
	s.publishBrowserLocked(b)
	s.mu.Unlock()

	// Read stderr for the DevTools URL, then keep draining it so Chromium
	// never blocks on a full pipe.
	wsURL := make(chan string, 1)
	go func() {
		sc := bufio.NewScanner(stderr)
		sc.Buffer(make([]byte, 64<<10), 1<<20)
		found := false
		for sc.Scan() {
			if m := devtoolsLine.FindStringSubmatch(sc.Text()); m != nil && !found {
				found = true
				wsURL <- m[1]
			}
		}
		io.Copy(io.Discard, stderr)
	}()
	go func() { s.browserExited(b, cmd.Wait()) }()

	timeout := time.NewTimer(browserStartTimeout)
	defer timeout.Stop()
	poll := time.NewTicker(100 * time.Millisecond)
	defer poll.Stop()
	var ws string
	for ws == "" {
		select {
		case ws = <-wsURL:
		case <-poll.C:
			ws = readActivePort(dir)
		case <-b.exited:
			s.mu.Lock()
			msg := b.pb.Error
			s.mu.Unlock()
			return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "browser exited during startup: %s", msg)
		case <-timeout.C:
			s.stopBrowser(b.pb.Id)
			return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "browser did not report a DevTools port within %v", browserStartTimeout)
		case <-ctx.Done():
			s.stopBrowser(b.pb.Id)
			return nil, ctx.Err()
		}
	}
	port := 0
	if u, err := url.Parse(ws); err == nil {
		port, _ = strconv.Atoi(u.Port())
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if b.pb.State == avenv1.BrowserState_BROWSER_STATE_STARTING {
		b.pb.State = avenv1.BrowserState_BROWSER_STATE_RUNNING
		b.pb.CdpPort = uint32(port)
		b.pb.BrowserWsUrl = ws
		s.publishBrowserLocked(b)
	}
	return proto.Clone(b.pb).(*avenv1.BrowserInstance), nil
}

// readActivePort reads <profile>/DevToolsActivePort ("port\n/devtools/browser/<id>").
func readActivePort(dir string) string {
	b, err := os.ReadFile(filepath.Join(dir, "DevToolsActivePort"))
	if err != nil {
		return ""
	}
	lines := strings.Split(strings.TrimSpace(string(b)), "\n")
	if len(lines) < 2 {
		return ""
	}
	return fmt.Sprintf("ws://127.0.0.1:%s%s", strings.TrimSpace(lines[0]), strings.TrimSpace(lines[1]))
}

// browserExited records the exit, removes the profile and publishes.
func (s *Service) browserExited(b *browser, err error) {
	os.RemoveAll(b.dir)
	s.mu.Lock()
	b.pb.State = avenv1.BrowserState_BROWSER_STATE_EXITED
	if err != nil && !b.stopped {
		b.pb.Error = err.Error()
	}
	s.publishBrowserLocked(b)
	s.mu.Unlock()
	close(b.exited)
}

// stopBrowser kills the browser and its helpers, waits for the exit and
// forgets it.
func (s *Service) stopBrowser(id string) error {
	s.mu.Lock()
	b := s.browsers[id]
	if b == nil {
		s.mu.Unlock()
		return rpc.NotFound("no browser %q", id)
	}
	b.stopped = true
	delete(s.browsers, id)
	s.mu.Unlock()
	killGroup(b.cmd)
	<-b.exited
	return nil
}

func (s *Service) listBrowsers() *avenv1.BrowserList {
	out := &avenv1.BrowserList{Executable: findChrome()}
	s.mu.Lock()
	for _, b := range s.browsers {
		out.Browsers = append(out.Browsers, proto.Clone(b.pb).(*avenv1.BrowserInstance))
	}
	s.mu.Unlock()
	sort.Slice(out.Browsers, func(i, j int) bool { return out.Browsers[i].Id < out.Browsers[j].Id })
	return out
}

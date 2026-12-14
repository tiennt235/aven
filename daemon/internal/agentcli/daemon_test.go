package agentcli_test

import (
	"archive/zip"
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agentcli"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// fakeDaemon serves get_info, list_sessions and (optionally)
// upgrade_daemon on a temp socket. A successful upgrade stops serving
// once the reply is out and serves again as the new build, same pid, as
// the hand-off does.
type fakeDaemon struct {
	t    *testing.T
	sock string
	data string

	mu sync.Mutex
	// upgradedTo: the binary path upgrade_daemon was called with.
	upgradedTo string
	stop       func()
	wg         sync.WaitGroup
}

type fakeOpts struct {
	info *avenv1.GetInfoResponse
	// upgrade serves upgrade_daemon; nil: a daemon from before it
	// (UNIMPLEMENTED).
	upgrade func(path string) (*avenv1.UpgradeDaemonResult, error)
	// comeBack: after a successful upgrade, serve again as this build
	// (nil: never answers again).
	comeBack *avenv1.GetInfoResponse
	sessions []*avenv1.Session
}

func baseInfo(ver string) *avenv1.GetInfoResponse {
	return &avenv1.GetInfoResponse{Version: ver, ProtocolVersion: 1, Hostname: "delulu", Os: runtime.GOOS, Arch: runtime.GOARCH,
		StartedAtUnixMs: time.Now().Add(-2 * time.Hour).UnixMilli(), Pid: 4242, BinaryPath: "/home/u/.aven/bin/avend-" + ver}
}

func startFakeDaemon(t *testing.T, o fakeOpts) *fakeDaemon {
	t.Helper()
	d := &fakeDaemon{t: t, sock: rpc.TestSocket(t), data: t.TempDir()}
	d.serve(o, o.info, true)
	t.Cleanup(func() {
		d.wg.Wait()
		d.mu.Lock()
		stop := d.stop
		d.mu.Unlock()
		if stop != nil {
			stop()
		}
	})
	return d
}

func (d *fakeDaemon) serve(o fakeOpts, info *avenv1.GetInfoResponse, first bool) {
	srv := rpc.NewServer(info, slog.New(slog.NewTextHandler(io.Discard, nil)))
	srv.Unary("list_sessions", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionList{SessionList: &avenv1.SessionList{Sessions: o.sessions}}}, nil
	})
	if first && o.upgrade != nil {
		srv.MarkLocalOnly("upgrade_daemon")
		srv.Unary("upgrade_daemon", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
			p := f.GetUpgradeDaemon().GetBinaryPath()
			d.mu.Lock()
			d.upgradedTo = p
			d.mu.Unlock()
			res, err := o.upgrade(p)
			if err != nil {
				return nil, err
			}
			// As the daemon's Stop: serving ends off the handler.
			rpc.AfterReply(ctx, func() {
				d.wg.Add(1)
				go func() {
					defer d.wg.Done()
					srv.DropOnStop()
					d.mu.Lock()
					stop := d.stop
					d.stop = nil
					d.mu.Unlock()
					stop()
					if o.comeBack != nil {
						d.serve(o, o.comeBack, false)
					}
				}()
			})
			return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_UpgradeDaemonResult{UpgradeDaemonResult: res}}, nil
		})
	}
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan error, 1)
	go func() { done <- srv.ServeLocal(ctx, d.sock) }()
	d.mu.Lock()
	d.stop = func() { cancel(); <-done }
	d.mu.Unlock()
	for i := 0; ; i++ {
		if c, err := rpc.DialLocal(context.Background(), d.sock); err == nil {
			c.Close()
			return
		}
		if i == 200 {
			d.t.Error("fake daemon did not start")
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func (d *fakeDaemon) aven(tty bool, stdin string, args ...string) (int, string, string) {
	return d.avenWith("", tty, stdin, args...)
}

func (d *fakeDaemon) avenWith(api string, tty bool, stdin string, args ...string) (int, string, string) {
	var out, errb bytes.Buffer
	code := agentcli.Run(context.Background(), args, agentcli.Env{
		Socket: d.sock, Stdout: &out, Stderr: &errb, DataDir: d.data, ReleaseAPI: api,
		Stdin: strings.NewReader(stdin), StdinTTY: func() bool { return tty },
	})
	return code, out.String(), errb.String()
}

func (d *fakeDaemon) upgraded() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	return d.upgradedTo
}

// fakeAvend writes an executable answering `version --json` like avend
// version ver for goos/goarch.
func fakeAvend(t *testing.T, dir, ver, goos, goarch string, protocol uint32, formats string) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("shell script binaries")
	}
	js := fmt.Sprintf(`{"version":%q,"protocol":%d,"os":%q,"arch":%q,"handoff":%s}`, ver, protocol, goos, goarch, formats)
	p := filepath.Join(dir, "avend")
	script := "#!/bin/sh\nif [ \"$1 $2\" = \"version --json\" ]; then echo '" + js + "'; exit 0; fi\nexit 3\n"
	if err := os.WriteFile(p, []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	return p
}

func okUpgrade(ver string, n uint32) func(string) (*avenv1.UpgradeDaemonResult, error) {
	return func(string) (*avenv1.UpgradeDaemonResult, error) {
		return &avenv1.UpgradeDaemonResult{Version: ver, ProtocolVersion: 1, Sessions: n}, nil
	}
}

func newBuild(ver string) *avenv1.GetInfoResponse {
	i := baseInfo(ver)
	i.StartedAtUnixMs = time.Now().UnixMilli()
	i.LastHandoff = &avenv1.DaemonHandoff{FromVersion: "v0.5.54", AtUnixMs: time.Now().UnixMilli()}
	return i
}

var liveSessions = []*avenv1.Session{
	{Id: "s1", State: avenv1.SessionState_SESSION_STATE_RUNNING},
	{Id: "s2", State: avenv1.SessionState_SESSION_STATE_RUNNING, AgentId: "ag_1"},
	{Id: "s3", State: avenv1.SessionState_SESSION_STATE_EXITED},
}

func TestDaemonStatus(t *testing.T) {
	info := baseInfo("v0.5.55")
	info.LastHandoff = &avenv1.DaemonHandoff{FromVersion: "v0.5.54", AtUnixMs: time.Now().Add(-time.Hour).UnixMilli(), Lost: []string{"port forward 3000: listener re-created"}}
	d := startFakeDaemon(t, fakeOpts{info: info, sessions: liveSessions})
	code, out, errs := d.aven(false, "", "daemon", "status")
	if code != 0 {
		t.Fatalf("status: %d %s", code, errs)
	}
	for _, want := range []string{"v0.5.55 (protocol 1, " + runtime.GOOS + "/" + runtime.GOARCH + ")", "PID:         4242, up 2 h 0 min",
		"Binary:      /home/u/.aven/bin/avend-v0.5.55", "2 live terminals (1 running an agent)", "from v0.5.54, 1 h ago; not carried over:", "  - port forward 3000"} {
		if !strings.Contains(out, want) {
			t.Errorf("status lacks %q:\n%s", want, out)
		}
	}
	code, out, _ = d.aven(false, "", "daemon", "status", "--json")
	var st struct {
		Info struct {
			Version     string `json:"version"`
			BinaryPath  string `json:"binaryPath"`
			LastHandoff struct {
				FromVersion string `json:"fromVersion"`
			} `json:"lastHandoff"`
		} `json:"info"`
		LiveSessions int `json:"liveSessions"`
	}
	if err := json.Unmarshal([]byte(out), &st); code != 0 || err != nil || st.Info.Version != "v0.5.55" || st.LiveSessions != 2 || st.Info.LastHandoff.FromVersion != "v0.5.54" || st.Info.BinaryPath == "" {
		t.Fatalf("status --json: %d %v %+v\n%s", code, err, st, out)
	}
}

func TestDaemonUpgradeRefusals(t *testing.T) {
	d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 0)})
	bins := t.TempDir()
	other := "arm64"
	if runtime.GOARCH == "arm64" {
		other = "amd64"
	}
	cases := []struct {
		name   string
		dir    func() string
		tty    bool
		stdin  string
		extra  []string
		expect string
	}{
		{"no terminal", func() string { return fakeAvend(t, mk(t, bins), "v0.5.56", runtime.GOOS, runtime.GOARCH, 1, "[1]") }, false, "y\n", []string{"--yes"}, "needs an interactive terminal"},
		{"older", func() string { return fakeAvend(t, mk(t, bins), "v0.5.54", runtime.GOOS, runtime.GOARCH, 1, "[1]") }, true, "", []string{"--yes"}, "older than the running v0.5.55"},
		{"other arch", func() string { return fakeAvend(t, mk(t, bins), "v0.5.56", runtime.GOOS, other, 1, "[1]") }, true, "", []string{"--yes"}, "/" + other + "; this daemon runs on"},
		{"older protocol", func() string { return fakeAvend(t, mk(t, bins), "v0.5.56", runtime.GOOS, runtime.GOARCH, 0, "[1]") }, true, "", []string{"--yes"}, "older protocol (0)"},
		{"no hand-off", func() string { return fakeAvend(t, mk(t, bins), "v0.5.56", runtime.GOOS, runtime.GOARCH, 1, "[]") }, true, "", []string{"--yes"}, "cannot take over a running daemon"},
		{"not avend", func() string {
			p := filepath.Join(mk(t, bins), "x")
			os.WriteFile(p, []byte("#!/bin/sh\nexit 1\n"), 0o755)
			return p
		}, true, "", []string{"--yes"}, "version --json"},
		{"declined", func() string { return fakeAvend(t, mk(t, bins), "v0.5.56", runtime.GOOS, runtime.GOARCH, 1, "[1]") }, true, "n\n", nil, "not upgraded"},
	}
	for _, c := range cases {
		args := append([]string{"daemon", "upgrade", "--binary", c.dir()}, c.extra...)
		code, out, errs := d.aven(c.tty, c.stdin, args...)
		if code != 1 || !strings.Contains(errs, c.expect) || out != "" {
			t.Errorf("%s: %d %q %q", c.name, code, out, errs)
		}
	}
	if p := d.upgraded(); p != "" {
		t.Fatalf("upgrade_daemon called: %s", p)
	}
	// A declined upgrade still leaves the checked binary installed.
	if _, err := os.Stat(filepath.Join(d.data, "bin", "avend-v0.5.56")); err != nil {
		t.Errorf("declined: %v", err)
	}
	if code, _, errs := d.aven(true, "", "daemon", "upgrade"); code != 1 || !strings.Contains(errs, "needs one of --binary") {
		t.Errorf("no source: %d %s", code, errs)
	}
	if code, _, errs := d.aven(true, "", "daemon", "upgrade", "--binary", "a", "--release", "latest"); code != 1 || !strings.Contains(errs, "needs one of --binary") {
		t.Errorf("both sources: %d %s", code, errs)
	}

	restore := agentcli.SetHostOS("windows")
	code, _, errs := d.aven(true, "", "daemon", "upgrade", "--binary", "x", "--yes")
	restore()
	if code != 1 || !strings.Contains(errs, "Linux and macOS only") {
		t.Errorf("windows: %d %s", code, errs)
	}
}

func mk(t *testing.T, root string) string {
	d, err := os.MkdirTemp(root, "b")
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestDaemonUpgradeUnimplemented(t *testing.T) {
	d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.40")})
	bin := fakeAvend(t, t.TempDir(), "v0.5.56", runtime.GOOS, runtime.GOARCH, 1, "[1]")
	code, _, errs := d.aven(true, "", "daemon", "upgrade", "--binary", bin, "--yes")
	if code != 1 || !strings.Contains(errs, "cannot upgrade in place") || !strings.Contains(errs, "predates in-place upgrades") {
		t.Fatalf("old daemon: %d %s", code, errs)
	}
}

func TestDaemonUpgradeRefusedByDaemon(t *testing.T) {
	d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: func(string) (*avenv1.UpgradeDaemonResult, error) {
		return nil, rpc.FailedPrecondition("cannot pause the terminals for the upgrade: timeout")
	}})
	bin := fakeAvend(t, t.TempDir(), "v0.5.56", runtime.GOOS, runtime.GOARCH, 1, "[1]")
	code, _, errs := d.aven(true, "", "daemon", "upgrade", "--binary", bin, "--yes")
	if code != 1 || !strings.Contains(errs, "refused the upgrade and keeps running v0.5.55: cannot pause") {
		t.Fatalf("refused: %d %s", code, errs)
	}
}

func TestDaemonUpgradeSuccess(t *testing.T) {
	d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 2), comeBack: newBuild("v0.5.56"), sessions: liveSessions})
	bin := fakeAvend(t, t.TempDir(), "v0.5.56", runtime.GOOS, runtime.GOARCH, 1, "[1]")
	code, out, errs := d.aven(true, "y\n", "daemon", "upgrade", "--binary", bin)
	if code != 0 {
		t.Fatalf("upgrade: %d %s %s", code, out, errs)
	}
	installed := filepath.Join(d.data, "bin", "avend-v0.5.56")
	if got := d.upgraded(); got != installed {
		t.Fatalf("upgrade_daemon got %q, want %q", got, installed)
	}
	for _, want := range []string{"Installed " + installed, "from v0.5.55 to v0.5.56", "terminals are kept", "Continue? [y/N]", "Handing off to v0.5.56 (2 live sessions carried over)"} {
		if !strings.Contains(errs, want) {
			t.Errorf("stderr lacks %q:\n%s", want, errs)
		}
	}
	if !strings.Contains(out, "Daemon v0.5.56 is up (pid 4242, same process).") {
		t.Errorf("stdout: %q", out)
	}
	// Installed once: the same bytes again are not rewritten.
	fi, _ := os.Stat(installed)
	if fi == nil || fi.Mode().Perm()&0o111 == 0 {
		t.Fatalf("installed: %v", fi)
	}
}

func TestDaemonUpgradeNoComeBack(t *testing.T) {
	defer agentcli.SetUpgradeWait(500 * time.Millisecond)()
	d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 0)})
	bin := fakeAvend(t, t.TempDir(), "v0.5.56", runtime.GOOS, runtime.GOARCH, 1, "[1]")
	code, _, errs := d.aven(true, "", "daemon", "upgrade", "--binary", bin, "--yes")
	if code != 1 || !strings.Contains(errs, "did not come back as v0.5.56") || !strings.Contains(errs, filepath.Join(d.data, "logs", "avend.log")) {
		t.Fatalf("no come back: %d %s", code, errs)
	}
}

func TestDaemonUpgradeHandoffFailed(t *testing.T) {
	back := newBuild("v0.5.55")
	back.LastHandoff = &avenv1.DaemonHandoff{FromVersion: "v0.5.55", Lost: []string{"the upgrade itself: exec format error"}}
	d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 0), comeBack: back})
	bin := fakeAvend(t, t.TempDir(), "v0.5.56", runtime.GOOS, runtime.GOARCH, 1, "[1]")
	code, _, errs := d.aven(true, "", "daemon", "upgrade", "--binary", bin, "--yes")
	if code != 1 || !strings.Contains(errs, "carries on as v0.5.55: the upgrade itself: exec format error") {
		t.Fatalf("failed hand-off: %d %s", code, errs)
	}
}

// fakeRelease serves a GitHub-like API for one release with assets.
func fakeRelease(t *testing.T, tag string, assets map[string][]byte, sums map[string][]byte) string {
	t.Helper()
	mux := http.NewServeMux()
	var hs *httptest.Server
	list := func() []map[string]any {
		var as []map[string]any
		for name, b := range assets {
			as = append(as, map[string]any{"name": name, "size": len(b), "browser_download_url": hs.URL + "/dl/" + name})
		}
		return as
	}
	rel := func() map[string]any { return map[string]any{"tag_name": tag, "draft": false, "assets": list()} }
	mux.HandleFunc("/repos/o/r/releases/tags/", func(w http.ResponseWriter, r *http.Request) {
		if strings.TrimPrefix(r.URL.Path, "/repos/o/r/releases/tags/") != tag {
			http.NotFound(w, r)
			return
		}
		json.NewEncoder(w).Encode(rel())
	})
	mux.HandleFunc("/repos/o/r/releases", func(w http.ResponseWriter, r *http.Request) {
		json.NewEncoder(w).Encode([]any{map[string]any{"tag_name": "v9.9.9", "draft": true}, rel()})
	})
	mux.HandleFunc("/dl/", func(w http.ResponseWriter, r *http.Request) {
		name := strings.TrimPrefix(r.URL.Path, "/dl/")
		if name == "SHA256SUMS.txt" {
			for n, b := range sums {
				h := sha256.Sum256(b)
				fmt.Fprintf(w, "%s  %s\n", hex.EncodeToString(h[:]), n)
			}
			return
		}
		w.Write(assets[name])
	})
	hs = httptest.NewServer(mux)
	t.Cleanup(hs.Close)
	assets["SHA256SUMS.txt"] = nil
	return hs.URL + "/repos/o/r"
}

// macZip is a release zip holding avend for goos/goarch inside Aven.app.
func macZip(t *testing.T, goos, goarch string, avend []byte) []byte {
	t.Helper()
	var b bytes.Buffer
	zw := zip.NewWriter(&b)
	add := func(name string, data []byte) {
		h := &zip.FileHeader{Name: name, Method: zip.Deflate}
		h.SetMode(0o755)
		w, err := zw.CreateHeader(h)
		if err != nil {
			t.Fatal(err)
		}
		w.Write(data)
	}
	add("Aven.app/Contents/MacOS/Aven", []byte("app"))
	add(fmt.Sprintf("Aven.app/Contents/Resources/bin/%s-%s/avend", goos, goarch), avend)
	add("Aven.app/Contents/Resources/bin/host/avend", []byte("host"))
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func TestDaemonUpgradeRelease(t *testing.T) {
	script, err := os.ReadFile(fakeAvend(t, t.TempDir(), "v0.5.56", runtime.GOOS, runtime.GOARCH, 1, "[1]"))
	if err != nil {
		t.Fatal(err)
	}
	zipped := macZip(t, runtime.GOOS, runtime.GOARCH, script)
	big := append(bytes.Clone(zipped), make([]byte, 1000)...)

	t.Run("mac zip", func(t *testing.T) {
		d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 0), comeBack: newBuild("v0.5.56")})
		assets := map[string][]byte{"Aven-0.5.56-mac-arm64.zip": zipped, "Aven-0.5.56-mac-x64.zip": big, "Aven-0.5.56-mac-arm64.zip.blockmap": []byte("x")}
		api := fakeRelease(t, "v0.5.56", assets, map[string][]byte{"Aven-0.5.56-mac-arm64.zip": zipped, "Aven-0.5.56-mac-x64.zip": big})
		code, out, errs := d.avenWith(api, true, "", "daemon", "upgrade", "--release", "0.5.56", "--yes")
		if code != 0 || !strings.Contains(errs, "Downloading Aven-0.5.56-mac-arm64.zip from v0.5.56") || !strings.Contains(out, "Daemon v0.5.56 is up") {
			t.Fatalf("release: %d %s %s", code, out, errs)
		}
		got, _ := os.ReadFile(filepath.Join(d.data, "bin", "avend-v0.5.56"))
		if !bytes.Equal(got, script) {
			t.Fatalf("installed %q", got)
		}
		// The download dir under <data>/tmp is gone.
		if left, _ := os.ReadDir(filepath.Join(d.data, "tmp")); len(left) != 0 {
			t.Fatalf("left in tmp: %v", left)
		}
	})
	t.Run("standalone preferred, latest", func(t *testing.T) {
		d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 0), comeBack: newBuild("v0.5.56")})
		name := fmt.Sprintf("avend-%s-%s", runtime.GOOS, runtime.GOARCH)
		assets := map[string][]byte{"Aven-0.5.56-mac-arm64.zip": zipped, name: script}
		api := fakeRelease(t, "v0.5.56", assets, map[string][]byte{"Aven-0.5.56-mac-arm64.zip": zipped, name: script})
		code, out, errs := d.avenWith(api, true, "", "daemon", "upgrade", "--release", "latest", "--yes")
		if code != 0 || !strings.Contains(errs, "Downloading "+name+" from v0.5.56") {
			t.Fatalf("standalone: %d %s %s", code, out, errs)
		}
	})
	t.Run("checksum mismatch", func(t *testing.T) {
		d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 0)})
		assets := map[string][]byte{"Aven-0.5.56-mac-arm64.zip": zipped}
		api := fakeRelease(t, "v0.5.56", assets, map[string][]byte{"Aven-0.5.56-mac-arm64.zip": big})
		code, _, errs := d.avenWith(api, true, "", "daemon", "upgrade", "--release", "v0.5.56", "--yes")
		if code != 1 || !strings.Contains(errs, "does not match SHA256SUMS.txt") || d.upgraded() != "" {
			t.Fatalf("mismatch: %d %s", code, errs)
		}
		if _, err := os.Stat(filepath.Join(d.data, "bin")); err == nil {
			t.Fatal("installed a binary that failed its checksum")
		}
	})
	t.Run("not listed in sums", func(t *testing.T) {
		d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 0)})
		api := fakeRelease(t, "v0.5.56", map[string][]byte{"Aven-0.5.56-mac-arm64.zip": zipped}, map[string][]byte{})
		code, _, errs := d.avenWith(api, true, "", "daemon", "upgrade", "--release", "v0.5.56", "--yes")
		if code != 1 || !strings.Contains(errs, "does not list Aven-0.5.56-mac-arm64.zip") {
			t.Fatalf("unlisted: %d %s", code, errs)
		}
	})
	t.Run("no such release", func(t *testing.T) {
		d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 0)})
		api := fakeRelease(t, "v0.5.56", map[string][]byte{}, map[string][]byte{})
		code, _, errs := d.avenWith(api, true, "", "daemon", "upgrade", "--release", "v0.6.0", "--yes")
		if code != 1 || !strings.Contains(errs, "no release v0.6.0") {
			t.Fatalf("missing: %d %s", code, errs)
		}
	})
	t.Run("zip without this arch", func(t *testing.T) {
		d := startFakeDaemon(t, fakeOpts{info: baseInfo("v0.5.55"), upgrade: okUpgrade("v0.5.56", 0)})
		other := macZip(t, "plan9", "mips", script)
		api := fakeRelease(t, "v0.5.56", map[string][]byte{"Aven-0.5.56-mac-arm64.zip": other}, map[string][]byte{"Aven-0.5.56-mac-arm64.zip": other})
		code, _, errs := d.avenWith(api, true, "", "daemon", "upgrade", "--release", "v0.5.56", "--yes")
		if code != 1 || !strings.Contains(errs, "has no Contents/Resources/bin/"+runtime.GOOS+"-"+runtime.GOARCH+"/avend") {
			t.Fatalf("no arch: %d %s", code, errs)
		}
	})
}

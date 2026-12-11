package agentcli_test

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/access"
	"github.com/tiennt235/aven/daemon/internal/agentcli"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// tsLoopback is a machine whose Tailscale address the test can listen
// on: loopback, named tailscale0 (a tailscale* interface counts).
var tsLoopback = access.FakeNetwork{Interfaces: []access.FakeInterface{{Name: "tailscale0", Loopback: true, Addrs: []string{"127.0.0.1"}}}}

type accessDaemon struct {
	sock   string
	local  *rpc.TestClient
	svc    *access.Service
	port   uint32
	t      *testing.T
	netCfg access.FakeNetwork
}

func startAccess(t *testing.T, n access.FakeNetwork, opts access.Options) *accessDaemon {
	t.Helper()
	sock := rpc.TestSocket(t)
	srv := rpc.NewTestServer(t)
	bus := events.New()
	bus.Register(srv)
	opts.AllowLoopback, opts.Fake = true, &n
	if opts.PollInterval == 0 {
		opts.PollInterval = 50 * time.Millisecond
	}
	svc, err := access.New(context.Background(), store.OpenTest(t), bus, srv, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Close)
	svc.Register(srv)
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := uint32(ln.Addr().(*net.TCPAddr).Port)
	ln.Close()
	return &accessDaemon{sock: sock, local: rpc.StartTestAt(t, srv, sock), svc: svc, port: port, t: t}
}

// syncBuf is an output the test reads while the command still writes.
type syncBuf struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuf) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuf) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// aven runs the CLI against d; tty says whether stdin is a terminal.
func (d *accessDaemon) aven(ctx context.Context, tty bool, stdin string, args ...string) (int, string, string) {
	var out, errb syncBuf
	code := d.avenTo(ctx, tty, stdin, &out, &errb, args...)
	return code, out.String(), errb.String()
}

func (d *accessDaemon) avenTo(ctx context.Context, tty bool, stdin string, out, errb io.Writer, args ...string) int {
	return agentcli.Run(ctx, args, agentcli.Env{
		Socket: d.sock, SessionID: "ses_1", Stdout: out, Stderr: errb,
		Stdin: strings.NewReader(stdin), StdinTTY: func() bool { return tty },
	})
}

func (d *accessDaemon) status() *avenv1.RemoteAccess {
	d.t.Helper()
	code, out, errs := d.aven(context.Background(), false, "", "access", "status", "--json")
	if code != 0 {
		d.t.Fatalf("status: %d %s", code, errs)
	}
	var st struct {
		RemoteAccess struct {
			Enabled     bool     `json:"enabled"`
			BindAddress string   `json:"bindAddress"`
			Port        uint32   `json:"port"`
			Urls        []string `json:"urls"`
		} `json:"remoteAccess"`
		Devices []json.RawMessage `json:"devices"`
	}
	if err := json.Unmarshal([]byte(out), &st); err != nil || st.Devices == nil {
		d.t.Fatalf("status json %q: %v", out, err)
	}
	r := st.RemoteAccess
	return &avenv1.RemoteAccess{Enabled: r.Enabled, BindAddress: r.BindAddress, Port: r.Port, Urls: r.Urls}
}

func (d *accessDaemon) enable() string {
	d.t.Helper()
	code, out, errs := d.aven(context.Background(), true, "", "access", "enable", "--port", fmt.Sprint(d.port))
	if code != 0 {
		d.t.Fatalf("enable: %d %s", code, errs)
	}
	return out
}

func TestAccessNeedsATerminal(t *testing.T) {
	d := startAccess(t, tsLoopback, access.Options{})
	ctx := context.Background()
	for _, args := range [][]string{
		{"access", "enable"},
		{"access", "pair"},
		{"access", "revoke", "dev_1", "--yes"},
	} {
		code, out, errs := d.aven(ctx, false, "y\n", args...)
		if code != 1 || out != "" || !strings.Contains(errs, "needs an interactive terminal") || !strings.Contains(errs, "run it yourself") {
			t.Errorf("%v without a TTY: %d %q %q", args, code, out, errs)
		}
	}
	if ra := d.status(); ra.Enabled {
		t.Fatalf("enabled without a TTY: %v", ra)
	}
	// Reads and disable need none.
	if code, _, errs := d.aven(ctx, false, "", "access", "devices"); code != 0 {
		t.Fatalf("devices: %s", errs)
	}
	if code, _, errs := d.aven(ctx, false, "", "access", "disable"); code != 0 {
		t.Fatalf("disable: %s", errs)
	}
}

func TestAccessWithoutTailscale(t *testing.T) {
	lan := access.FakeNetwork{Interfaces: []access.FakeInterface{{Name: "en0", Loopback: true, Addrs: []string{"127.0.0.1"}}}}
	d := startAccess(t, lan, access.Options{})
	ctx := context.Background()
	code, _, errs := d.aven(ctx, true, "", "access", "enable")
	if code != 1 || !strings.Contains(errs, "no Tailscale address") || !strings.Contains(errs, "tailscale.com/install.sh") || !strings.Contains(errs, "userspace-networking") {
		t.Fatalf("enable without Tailscale: %d %q", code, errs)
	}
	code, _, errs = d.aven(ctx, true, "", "access", "enable", "--address", "127.0.0.1")
	if code != 1 || !strings.Contains(errs, "not a Tailscale address") || !strings.Contains(errs, "--allow-non-tailscale") {
		t.Fatalf("enable on a LAN address: %d %q", code, errs)
	}
	if code, _, errs := d.aven(ctx, true, "", "access", "enable", "--allow-non-tailscale"); code != 1 || !strings.Contains(errs, "needs --address") {
		t.Fatalf("allow without address: %d %q", code, errs)
	}
	if d.status().Enabled {
		t.Fatal("enabled after refusals")
	}
	code, out, errs := d.aven(ctx, true, "", "access", "enable", "--address", "127.0.0.1", "--allow-non-tailscale", "--port", fmt.Sprint(d.port))
	if code != 0 || !strings.Contains(errs, "Warning: 127.0.0.1 is not a Tailscale address") || !strings.Contains(errs, "unencrypted") ||
		!strings.Contains(out, fmt.Sprintf("http://127.0.0.1:%d/", d.port)) {
		t.Fatalf("enable with the opt-in: %d %q %q", code, out, errs)
	}
	_, out, _ = d.aven(ctx, false, "", "access", "status")
	if !strings.Contains(out, "not Tailscale: unencrypted HTTP") || !strings.Contains(out, "Tailscale:      no address found") {
		t.Fatalf("status: %q", out)
	}
}

func TestAccessEnableStatusDisable(t *testing.T) {
	d := startAccess(t, tsLoopback, access.Options{})
	ctx := context.Background()
	_, out, _ := d.aven(ctx, false, "", "access", "status")
	if !strings.Contains(out, "Remote access:  off") || !strings.Contains(out, "127.0.0.1 (tailscale0)") || !strings.Contains(out, "Paired devices: none") {
		t.Fatalf("status before: %q", out)
	}
	url := fmt.Sprintf("http://127.0.0.1:%d/", d.port)
	if out := d.enable(); !strings.Contains(out, "Remote access on: "+url) || !strings.Contains(out, "aven access pair") {
		t.Fatalf("enable: %q", out)
	}
	// The fixture has no web client: enable and status say so.
	if code, _, errs := d.aven(ctx, true, "", "access", "enable", "--port", fmt.Sprint(d.port)); code != 0 || !strings.Contains(errs, "no web client") || !strings.Contains(errs, "connect to this machine from the") {
		t.Fatalf("enable without a web client: %d %q", code, errs)
	}
	if _, out, _ := d.aven(ctx, false, "", "access", "status"); !strings.Contains(out, "Web client:     missing") {
		t.Fatalf("status without a web client: %q", out)
	}
	if ra := d.status(); !ra.Enabled || ra.BindAddress != "127.0.0.1" || ra.Port != d.port || len(ra.Urls) != 1 || ra.Urls[0] != url {
		t.Fatalf("status after enable: %v", ra)
	}
	resp, err := http.Get(url + "api/nothing")
	if err != nil {
		t.Fatalf("not listening: %v", err)
	}
	resp.Body.Close()
	code, out, errs := d.aven(ctx, false, "", "access", "disable", "--json")
	var disabled struct{ BindAddress string }
	if code != 0 || json.Unmarshal([]byte(out), &disabled) != nil || disabled.BindAddress != "127.0.0.1" {
		t.Fatalf("disable: %d %q %q", code, out, errs)
	}
	if ra := d.status(); ra.Enabled || len(ra.Urls) != 0 {
		t.Fatalf("status after disable: %v", ra)
	}
}

var pairURL = regexp.MustCompile(`(http://\S+)/pair#(\S+)`)

// pairDevice pairs as a phone does with the link the command printed.
func pairDevice(t *testing.T, printed, name string) {
	t.Helper()
	m := pairURL.FindStringSubmatch(printed)
	if m == nil {
		t.Fatalf("no pairing link in %q", printed)
	}
	b, _ := json.Marshal(map[string]any{"secret": m[2], "name": name})
	r, _ := http.NewRequest(http.MethodPost, m[1]+"/api/pair", bytes.NewReader(b))
	r.Header.Set("Origin", m[1])
	resp, err := http.DefaultClient.Do(r)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("pair: %v %v", resp, err)
	}
	resp.Body.Close()
}

func waitOutput(t *testing.T, b *syncBuf, what string) string {
	t.Helper()
	deadline := time.Now().Add(10 * time.Second)
	for time.Now().Before(deadline) {
		if s := b.String(); strings.Contains(s, what) {
			return s
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("no %q in %q", what, b.String())
	return ""
}

func TestAccessPairWaitsForTheDevice(t *testing.T) {
	d := startAccess(t, tsLoopback, access.Options{})
	ctx := context.Background()
	if code, _, errs := d.aven(ctx, true, "", "access", "pair"); code != 1 || !strings.Contains(errs, "turn on remote access first") {
		t.Fatalf("pair while off: %d %q", code, errs)
	}
	d.enable()

	var out, errb syncBuf
	done := make(chan int, 1)
	go func() { done <- d.avenTo(ctx, true, "", &out, &errb, "access", "pair", "--name", "phone") }()
	printed := waitOutput(t, &out, "Waiting for a device")
	if !regexp.MustCompile(`enter the code: [0-9A-Z]{4}-[0-9A-Z]{4}\n`).MatchString(printed) || !strings.ContainsAny(printed, "█▀▄") ||
		!regexp.MustCompile(`The offer expires in [45]:\d\d\.`).MatchString(printed) {
		t.Fatalf("printed %q", printed)
	}
	select {
	case code := <-done:
		t.Fatalf("pair returned %d before a device paired: %q", code, errb.String())
	case <-time.After(100 * time.Millisecond):
	}
	pairDevice(t, printed, "Pixel")
	select {
	case code := <-done:
		if code != 0 || !regexp.MustCompile(`Paired Pixel \(dev_\S+\)\n$`).MatchString(out.String()) {
			t.Fatalf("pair: %d %q %q", code, out.String(), errb.String())
		}
	case <-time.After(10 * time.Second):
		t.Fatal("pair did not return after the device paired")
	}

	// --json: the offer on stderr, {pairing, device} on stdout.
	out, errb = syncBuf{}, syncBuf{}
	go func() { done <- d.avenTo(ctx, true, "", &out, &errb, "access", "pair", "--json") }()
	pairDevice(t, waitOutput(t, &errb, "Waiting for a device"), "Tablet")
	if code := <-done; code != 0 {
		t.Fatalf("pair --json: %d %q", code, errb.String())
	}
	var res struct {
		Pairing struct{ Code string } `json:"pairing"`
		Device  struct{ Name string } `json:"device"`
	}
	if err := json.Unmarshal([]byte(out.String()), &res); err != nil || res.Device.Name != "Tablet" || len(res.Pairing.Code) != 8 {
		t.Fatalf("pair --json stdout %q: %v", out.String(), err)
	}
}

func TestAccessPairCancelAndExpiry(t *testing.T) {
	d := startAccess(t, tsLoopback, access.Options{PairingTTL: 2 * time.Second})
	d.enable()

	// Ctrl+C withdraws the offer.
	ctx, cancel := context.WithCancel(context.Background())
	var out, errb syncBuf
	done := make(chan int, 1)
	go func() { done <- d.avenTo(ctx, true, "", &out, &errb, "access", "pair") }()
	printed := waitOutput(t, &out, "Waiting for a device")
	cancel()
	if code := <-done; code != 130 || !strings.Contains(errb.String(), "no longer works") {
		t.Fatalf("cancelled pair: %d %q", code, errb.String())
	}
	m := pairURL.FindStringSubmatch(printed)
	b, _ := json.Marshal(map[string]any{"secret": m[2]})
	r, _ := http.NewRequest(http.MethodPost, m[1]+"/api/pair", bytes.NewReader(b))
	r.Header.Set("Origin", m[1])
	resp, err := http.DefaultClient.Do(r)
	if err != nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("withdrawn offer still pairs: %v %v", resp, err)
	}
	resp.Body.Close()

	// Nobody pairs: exit status 2 when the offer expires.
	code, _, errs := d.aven(context.Background(), true, "", "access", "pair")
	if code != 2 || !strings.Contains(errs, "expired") {
		t.Fatalf("expired pair: %d %q", code, errs)
	}
}

func TestAccessRevoke(t *testing.T) {
	d := startAccess(t, tsLoopback, access.Options{})
	d.enable()
	ctx := context.Background()
	for _, name := range []string{"Pixel", "iPad"} {
		var out, errb syncBuf
		done := make(chan int, 1)
		go func() { done <- d.avenTo(ctx, true, "", &out, &errb, "access", "pair") }()
		pairDevice(t, waitOutput(t, &out, "Waiting for a device"), name)
		if code := <-done; code != 0 {
			t.Fatal(errb.String())
		}
	}
	_, out, _ := d.aven(ctx, false, "", "access", "devices")
	if !regexp.MustCompile(`(?m)^dev_\S+\tPixel\tlast seen just now\t127\.0\.0\.1:\d+$`).MatchString(out) || !strings.Contains(out, "\tiPad\t") {
		t.Fatalf("devices: %q", out)
	}

	if code, _, errs := d.aven(ctx, true, "n\n", "access", "revoke", "pixel"); code != 1 || !strings.Contains(errs, "Revoke Pixel (dev_") || !strings.Contains(errs, "not revoked") {
		t.Fatalf("revoke answered n: %d %q", code, errs)
	}
	if code, _, errs := d.aven(ctx, true, "", "access", "revoke", "Nope"); code != 1 || !strings.Contains(errs, `no paired device "Nope"`) {
		t.Fatalf("revoke unknown: %d %q", code, errs)
	}
	if code, out, errs := d.aven(ctx, true, "y\n", "access", "revoke", "pixel"); code != 0 || !strings.Contains(out, "Revoked Pixel") {
		t.Fatalf("revoke: %d %q %q", code, out, errs)
	}
	code, out, _ := d.aven(ctx, false, "", "access", "devices", "--json")
	var list struct {
		Devices []struct{ Id, Name string } `json:"devices"`
	}
	if code != 0 || json.Unmarshal([]byte(out), &list) != nil || len(list.Devices) != 1 || list.Devices[0].Name != "iPad" {
		t.Fatalf("devices after revoke: %q", out)
	}
	if code, out, errs := d.aven(ctx, true, "", "access", "revoke", list.Devices[0].Id, "--yes"); code != 0 || !strings.Contains(out, "Revoked iPad") {
		t.Fatalf("revoke --yes by id: %d %q %q", code, out, errs)
	}
	if _, out, _ := d.aven(ctx, false, "", "access", "devices"); out != "No paired devices.\n" {
		t.Fatalf("devices at the end: %q", out)
	}
}

func TestAccessNoDaemon(t *testing.T) {
	var out, errb bytes.Buffer
	code := agentcli.Run(context.Background(), []string{"access", "status"}, agentcli.Env{Socket: t.TempDir() + "/none.sock", Stdout: &out, Stderr: &errb})
	if code != 1 || !strings.Contains(errb.String(), "never starts one") {
		t.Fatalf("%d %q", code, errb.String())
	}
}

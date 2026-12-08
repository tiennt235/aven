package access

import (
	"bytes"
	"context"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/tailscale/tailcat"
	"tailscale.com/envknob"
	"tailscale.com/tailcfg"
	"tailscale.com/tstest/integration"
	"tailscale.com/types/key"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

func TestMain(m *testing.M) {
	// Keep tailcat's engines off the real network (no portmapper probes).
	envknob.Setenv("IN_TS_TEST", "true")
	os.Exit(m.Run())
}

// syncBuffer collects log output from many goroutines.
type syncBuffer struct {
	mu sync.Mutex
	b  bytes.Buffer
}

func (s *syncBuffer) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.Write(p)
}

func (s *syncBuffer) String() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.b.String()
}

// localDERP runs a DERP relay and STUN server on loopback.
func localDERP(t *testing.T) *tailcfg.DERPRegion {
	dm := integration.RunDERPAndSTUN(t, func(string, ...any) {}, "127.0.0.1")
	return dm.Regions[1]
}

// tcHTTP returns an HTTP client whose every connection is dialed through a
// tailcat client with key k to port 80 of addr.
func tcHTTP(t *testing.T, addr string, k key.NodePrivate, region *tailcfg.DERPRegion) (*http.Client, *tailcat.Client) {
	c := &tailcat.Client{Server: tailcat.Addr(addr), Key: k, Logf: func(string, ...any) {}}
	t.Cleanup(func() { c.Close() })
	tr := &http.Transport{DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
		return c.DialTCPPort(ctx, tailcatPort)
	}}
	t.Cleanup(tr.CloseIdleConnections)
	return &http.Client{Transport: tr, Timeout: 30 * time.Second}, c
}

func (f *fixture) tailcatAccess(enabled bool) *avenv1.TailcatAccess {
	f.t.Helper()
	return f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetTailcatAccess{SetTailcatAccess: &avenv1.SetTailcatAccessRequest{Enabled: enabled}}}).GetTailcatAccess()
}

// enableTailcat turns the link on and returns the stable address.
func (f *fixture) enableTailcat() string {
	f.t.Helper()
	if ta := f.tailcatAccess(true); ta == nil || !ta.Enabled {
		f.t.Fatalf("set_tailcat_access: %v", ta)
	}
	var addr string
	waitFor(f.t, "tailcat listening", func() bool {
		ta := f.svc.TailcatAccess()
		if ta.Error != "" {
			f.t.Fatalf("tailcat: %s", ta.Error)
		}
		addr = ta.Address
		return ta.Listening
	})
	return addr
}

// tailcatPair pairs a device with key k over a fresh tailcat pairing.
func (f *fixture) tailcatPair(k key.NodePrivate, region *tailcfg.DERPRegion) pairResponse {
	f.t.Helper()
	p := f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreatePairing{CreatePairing: &avenv1.CreatePairingRequest{DeviceNameHint: "phone", Tailcat: true}}}).GetPairing()
	if p.GetTailcatAddress() == "" || !strings.HasPrefix(p.GetUrl(), "/pair#") {
		f.t.Fatalf("tailcat pairing: %v", p)
	}
	hc, _ := tcHTTP(f.t, p.GetTailcatAddress(), k, region)
	// The one-time server serves the web client's pairing page too.
	if resp, err := hc.Get("http://127.0.0.1/pair"); err != nil {
		f.t.Fatal(err)
	} else {
		resp.Body.Close()
	}
	// No RPC on the pairing server.
	if ws, _, err := websocket.Dial(context.Background(), "ws://127.0.0.1"+rpc.Path, &websocket.DialOptions{HTTPClient: hc}); err == nil {
		ws.CloseNow()
		f.t.Fatal("pairing server served RPC")
	}
	code, resp := pair(f.t, hc, "http://127.0.0.1", pairRequest{Secret: strings.TrimPrefix(p.GetUrl(), "/pair#"), ReturnToken: true})
	if code != http.StatusOK || resp.Token == "" {
		f.t.Fatalf("pair: %d %+v", code, resp)
	}
	return resp
}

func dialTunnelRPC(hc *http.Client, token string) (*websocket.Conn, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()
	ws, _, err := websocket.Dial(ctx, "ws://127.0.0.1"+rpc.Path, &websocket.DialOptions{
		HTTPClient: hc, Subprotocols: []string{"aven.v1", tokenProtocolPrefix + token},
	})
	return ws, err
}

func TestTailcatLink(t *testing.T) {
	if testing.Short() {
		t.Skip("starts WireGuard engines")
	}
	region := localDERP(t)
	logs := &syncBuffer{}
	dir := t.TempDir()
	f := newFixture(t, Options{
		Log:     slog.New(slog.NewTextHandler(logs, &slog.HandlerOptions{Level: slog.LevelDebug})),
		Tailcat: TailcatOptions{Dir: dir, Region: region, Verbose: true},
	})

	if ta := f.svc.TailcatAccess(); ta.Enabled || ta.Listening {
		t.Fatalf("tailcat on by default: %v", ta)
	}
	addr := f.enableTailcat()
	if fi, err := os.Stat(filepath.Join(dir, "server.json")); err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("key file: %v %v", fi, err)
	}

	// A key that never paired gets no tunnel.
	stranger, _ := tcHTTP(t, addr, key.NewNode(), region)
	stranger.Timeout = 3 * time.Second
	if _, err := stranger.Get("http://127.0.0.1/"); err == nil {
		t.Fatal("unknown key reached the stable address")
	}

	k1, k2 := key.NewNode(), key.NewNode()
	d1 := f.tailcatPair(k1, region)
	if d1.TailcatAddress != addr {
		t.Fatal("pair response lacks the stable address")
	}
	d2 := f.tailcatPair(k2, region)

	hc1, _ := tcHTTP(t, addr, k1, region)
	ws, err := dialTunnelRPC(hc1, d1.Token)
	if err != nil {
		t.Fatalf("paired device over tailcat: %v", err)
	}
	if r := call(t, ws, getInfo(1)); r.GetGetInfo() == nil {
		t.Fatalf("get_info: %v", r)
	}

	// Token and key go together: device 1's token over device 2's tunnel fails.
	hc2, _ := tcHTTP(t, addr, k2, region)
	if ws, err := dialTunnelRPC(hc2, d1.Token); err == nil {
		ws.CloseNow()
		t.Fatal("token accepted from another device's tunnel")
	}
	if ws, err := dialTunnelRPC(hc2, d2.Token); err != nil {
		t.Fatalf("device 2: %v", err)
	} else {
		ws.CloseNow()
	}

	// Browser origins: only the loopback host:port the browser used.
	for origin, want := range map[string]int{
		"http://evil.example":   http.StatusForbidden,
		"http://127.0.0.1:9999": http.StatusForbidden, // Host is 127.0.0.1
		"http://127.0.0.1":      http.StatusUnauthorized,
	} {
		req, _ := http.NewRequest(http.MethodPost, "http://127.0.0.1/api/pair", strings.NewReader(`{}`))
		req.Header.Set("Origin", origin)
		resp, err := hc2.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		// The stable address never pairs: 403 either way, but a wrong
		// origin is refused before that.
		if origin != "http://127.0.0.1" && resp.StatusCode != want {
			t.Errorf("origin %s: %d, want %d", origin, resp.StatusCode, want)
		}
	}

	// Revoke: the key is dropped and cannot come back.
	if err := f.svc.RevokeDevice(context.Background(), d1.DeviceID); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	revoked := time.Now()
	if _, _, err := ws.Read(ctx); ctx.Err() != nil || err == nil {
		t.Fatalf("open connection survived revoke: %v", err)
	}
	t.Logf("open connection closed %v after revoke", time.Since(revoked).Round(time.Millisecond))
	// The token is gone at once; the tunnel is dropped 2s later.
	if ws, err := dialTunnelRPC(hc1, d1.Token); err == nil {
		ws.CloseNow()
		t.Fatal("revoked token accepted")
	}
	time.Sleep(3 * time.Second)
	again, _ := tcHTTP(t, addr, k1, region)
	again.Timeout = 3 * time.Second
	if _, err := again.Get("http://127.0.0.1/"); err == nil {
		t.Fatal("revoked key reached the stable address")
	}

	// Nothing secret in the logs.
	out := logs.String()
	k1Text, _ := k1.Public().MarshalText()
	for _, secret := range []string{addr, string(k1Text), d1.Token} {
		if strings.Contains(out, secret) {
			t.Errorf("log contains a secret")
		}
	}
	if strings.Contains(out, "nodekey:") {
		t.Error("log contains a node key")
	}

	// Off stops the listener.
	if ta := f.tailcatAccess(false); ta.Listening {
		t.Fatalf("still listening: %v", ta)
	}
}

// The saved key gives the same address after a restart, and the setting
// survives it.
func TestTailcatStableAddress(t *testing.T) {
	if testing.Short() {
		t.Skip("starts WireGuard engines")
	}
	region := localDERP(t)
	dir := t.TempDir()
	db := store.OpenTest(t)
	start := func(enable bool) string {
		svc, err := New(context.Background(), db, events.New(), rpc.NewTestServer(t), Options{Tailcat: TailcatOptions{Dir: dir, Region: region}})
		if err != nil {
			t.Fatal(err)
		}
		defer svc.Close()
		if enable {
			if _, err := svc.SetTailcatAccess(context.Background(), true); err != nil {
				t.Fatal(err)
			}
		}
		var addr string
		waitFor(t, "tailcat listening", func() bool {
			addr = svc.TailcatAccess().Address
			return addr != ""
		})
		return addr
	}
	first := start(true)
	if second := start(false); second != first {
		t.Fatal("address changed across restarts")
	}
}

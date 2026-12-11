package access

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/cookiejar"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

func addrs(ss ...string) []netip.Addr {
	var out []netip.Addr
	for _, s := range ss {
		out = append(out, netip.MustParseAddr(s))
	}
	return out
}

func TestFilterInterfaces(t *testing.T) {
	raw := []rawInterface{
		{name: "lo", up: true, loopback: true, addrs: addrs("127.0.0.1", "::1")},
		{name: "eth1", up: false, addrs: addrs("10.1.1.1")},
		{name: "tailscale0", up: true, addrs: addrs("100.101.102.103", "fd7a:115c:a1e0::1", "fe80::1")},
		{name: "en0", up: true, addrs: addrs("192.168.1.5", "fe80::2", "169.254.3.3")},
		{name: "utun3", up: true, addrs: addrs("100.88.1.2")},
		{name: "utun4", up: true, addrs: addrs("10.8.0.2")},
		{name: "weird", up: true, addrs: addrs("0.0.0.0", "::")},
	}
	got := filterInterfaces(raw, false, nil)
	want := map[string]struct {
		addrs string
		ts    bool
	}{
		"tailscale0": {"100.101.102.103 fd7a:115c:a1e0::1", true},
		"en0":        {"192.168.1.5", false},
		// 100.64.0.0/10 alone: WARP, carrier NAT or another VPN.
		"utun3": {"100.88.1.2", false},
		"utun4": {"10.8.0.2", false},
	}
	if len(got) != len(want) {
		t.Fatalf("interfaces = %v", got)
	}
	for _, ni := range got {
		w, ok := want[ni.GetName()]
		if !ok || strings.Join(ni.GetAddresses(), " ") != w.addrs || ni.GetIsTailscale() != w.ts {
			t.Errorf("%s: %v, want %+v", ni.GetName(), ni, w)
		}
	}
	if withLo := filterInterfaces(raw, true, nil); !hasAddress(withLo, "127.0.0.1") {
		t.Fatal("loopback missing when allowed")
	}
}

// fixture runs a Service on loopback (allowed for tests only). The
// loopback interface is named tailscale0, so 127.0.0.1 counts as a
// Tailscale address (a tailscale* interface with a custom range).
type fixture struct {
	t     *testing.T
	svc   *Service
	bus   *events.Bus
	local *rpc.TestClient
	port  uint32

	mu     sync.Mutex
	ifaces []rawInterface
}

func newFixture(t *testing.T, opts Options) *fixture {
	t.Helper()
	f := &fixture{t: t, ifaces: []rawInterface{{name: "tailscale0", up: true, loopback: true, addrs: addrs("127.0.0.1")}}}
	opts.AllowLoopback = true
	opts.interfaces = func() ([]rawInterface, error) {
		f.mu.Lock()
		defer f.mu.Unlock()
		return append([]rawInterface(nil), f.ifaces...), nil
	}
	if opts.PollInterval == 0 {
		opts.PollInterval = 20 * time.Millisecond
	}
	srv := rpc.NewTestServer(t)
	f.bus = events.New()
	f.bus.Register(srv)
	svc, err := New(context.Background(), store.OpenTest(t), f.bus, srv, opts)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Close)
	svc.Register(srv)
	f.svc = svc
	f.local = rpc.StartTest(t, srv)
	f.port = freePort(t)
	return f
}

func (f *fixture) setInterfaces(ifs []rawInterface) {
	f.mu.Lock()
	f.ifaces = ifs
	f.mu.Unlock()
}

func freePort(t *testing.T) uint32 {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	return uint32(ln.Addr().(*net.TCPAddr).Port)
}

func (f *fixture) setAccess(enabled bool, bind string) *avenv1.ServerFrame {
	return f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetRemoteAccess{SetRemoteAccess: &avenv1.SetRemoteAccessRequest{Enabled: enabled, BindAddress: bind, Port: f.port}}})
}

// enable turns remote access on at 127.0.0.1 and returns its origin.
func (f *fixture) enable() string {
	f.t.Helper()
	ra := f.setAccess(true, "127.0.0.1").GetRemoteAccess()
	if ra.GetError() != "" || len(ra.GetUrls()) != 1 {
		f.t.Fatalf("enable: %v", ra)
	}
	return strings.TrimSuffix(ra.GetUrls()[0], "/")
}

// setAccessAllow is setAccess with allow_non_tailscale.
func (f *fixture) setAccessAllow(enabled bool, bind string, allow bool) *avenv1.ServerFrame {
	return f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetRemoteAccess{SetRemoteAccess: &avenv1.SetRemoteAccessRequest{Enabled: enabled, BindAddress: bind, Port: f.port, AllowNonTailscale: allow}}})
}

// lan makes 127.0.0.1 an ordinary (non-Tailscale) interface's address.
var lan = []rawInterface{{name: "en0", up: true, loopback: true, addrs: addrs("127.0.0.1")}}

func (f *fixture) pairing() *avenv1.Pairing {
	f.t.Helper()
	p := f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreatePairing{CreatePairing: &avenv1.CreatePairingRequest{DeviceNameHint: "phone"}}}).GetPairing()
	if p == nil {
		f.t.Fatal("create_pairing failed")
	}
	return p
}

// pair POSTs /api/pair and returns the status and response.
func pair(t *testing.T, hc *http.Client, origin string, req pairRequest) (int, pairResponse) {
	t.Helper()
	b, _ := json.Marshal(req)
	r, _ := http.NewRequest(http.MethodPost, origin+"/api/pair", bytes.NewReader(b))
	r.Header.Set("Origin", origin)
	r.Header.Set("Content-Type", "application/json")
	resp, err := hc.Do(r)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	var out pairResponse
	json.NewDecoder(resp.Body).Decode(&out)
	return resp.StatusCode, out
}

// dialRPC opens the remote WebSocket; header may carry Cookie and Origin.
func dialRPC(origin string, header http.Header, protocols ...string) (*websocket.Conn, *http.Response, error) {
	return websocket.Dial(context.Background(), "ws"+strings.TrimPrefix(origin, "http")+rpc.Path,
		&websocket.DialOptions{HTTPHeader: header, Subprotocols: protocols})
}

func call(t *testing.T, ws *websocket.Conn, f *avenv1.ClientFrame) *avenv1.ServerFrame {
	t.Helper()
	b, _ := proto.Marshal(f)
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if err := ws.Write(ctx, websocket.MessageBinary, b); err != nil {
		t.Fatal(err)
	}
	for {
		_, data, err := ws.Read(ctx)
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		out := &avenv1.ServerFrame{}
		proto.Unmarshal(data, out)
		if out.Id == f.Id && out.End {
			return out
		}
	}
}

func getInfo(id uint64) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Id: id, Call: &avenv1.ClientFrame_GetInfo{GetInfo: &avenv1.GetInfoRequest{}}}
}

func TestSetRemoteAccessValidation(t *testing.T) {
	f := newFixture(t, Options{})
	for _, bind := range []string{"0.0.0.0", "::", "192.0.2.77", "not-an-ip", ""} {
		if r := f.setAccess(true, bind); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("bind %q accepted: %v", bind, r)
		}
	}
	// Production refuses loopback.
	prod, err := New(context.Background(), store.OpenTest(t), events.New(), rpc.NewTestServer(t), Options{})
	if err != nil {
		t.Fatal(err)
	}
	defer prod.Close()
	if _, err := prod.SetRemoteAccess(context.Background(), &avenv1.SetRemoteAccessRequest{Enabled: true, BindAddress: "127.0.0.1"}); err == nil {
		t.Fatal("loopback accepted without AllowLoopback")
	}

	origin := f.enable()
	ra := f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetRemoteAccess{GetRemoteAccess: &avenv1.GetRemoteAccessRequest{}}}).GetRemoteAccess()
	if !ra.GetEnabled() || ra.GetBindAddress() != "127.0.0.1" || ra.GetPort() != f.port || len(ra.GetUrls()) != 1 || ra.GetUrls()[0] != origin+"/" || len(ra.GetInterfaces()) != 1 {
		t.Fatalf("get_remote_access = %v", ra)
	}
	if ra := f.setAccess(false, "127.0.0.1").GetRemoteAccess(); ra.GetEnabled() || len(ra.GetUrls()) != 0 {
		t.Fatalf("disable = %v", ra)
	}
	if _, err := http.Get(origin + "/"); err == nil {
		t.Fatal("still listening after disable")
	}
}

func TestTailscaleOnlyByDefault(t *testing.T) {
	f := newFixture(t, Options{})
	f.setInterfaces(lan)

	// Refused without the opt-in, with what to do.
	r := f.setAccess(true, "127.0.0.1")
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT ||
		r.GetError().GetMessage() != "127.0.0.1 is not a Tailscale address; turn on 'Allow a non-Tailscale address' to use it" {
		t.Fatalf("non-Tailscale bind without opt-in: %v", r)
	}
	ra, _ := f.svc.RemoteAccess()
	if ra.GetEnabled() || ra.GetAllowNonTailscale() {
		t.Fatalf("refused call changed the settings: %v", ra)
	}
	// Storing a non-Tailscale address while off is fine: nothing listens.
	if ra := f.setAccess(false, "127.0.0.1").GetRemoteAccess(); ra == nil || ra.GetEnabled() {
		t.Fatalf("disabled save: %v", ra)
	}

	// With the opt-in it listens, and says so.
	ra = f.setAccessAllow(true, "127.0.0.1", true).GetRemoteAccess()
	if !ra.GetAllowNonTailscale() || len(ra.GetUrls()) != 1 || ra.GetError() != "" {
		t.Fatalf("with opt-in: %v", ra)
	}
	origin := strings.TrimSuffix(ra.GetUrls()[0], "/")

	// Turning the opt-in off under the live listener is refused, and the
	// devices on it stay connected.
	r = f.setAccessAllow(true, "127.0.0.1", false)
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT || !strings.Contains(r.GetError().GetMessage(), "pick a Tailscale address or turn remote access off first") {
		t.Fatalf("opt-in off while listening: %v", r)
	}
	if ra, _ := f.svc.RemoteAccess(); !ra.GetAllowNonTailscale() || len(ra.GetUrls()) != 1 {
		t.Fatalf("after refused turn-off: %v", ra)
	}
	if resp, err := http.Get(origin + "/rpc"); err != nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("listener gone after refused turn-off: %v %v", resp, err)
	}

	// Off first, then the opt-in off: accepted.
	if ra := f.setAccessAllow(false, "127.0.0.1", true).GetRemoteAccess(); ra == nil || len(ra.GetUrls()) != 0 {
		t.Fatalf("disable: %v", ra)
	}
	if ra := f.setAccessAllow(false, "127.0.0.1", false).GetRemoteAccess(); ra == nil || ra.GetAllowNonTailscale() {
		t.Fatalf("opt-in off while disabled: %v", ra)
	}

	// A Tailscale address needs no opt-in: one the interfaces mark (by
	// range with evidence, or a tailscale* name); never an unlisted one.
	f.setInterfaces(nil)
	if isTailscaleBind(nil, "100.101.102.103") || isTailscaleBind(nil, "fd7a:115c:a1e0::5") || isTailscaleBind(nil, "192.168.1.5") {
		t.Fatal("isTailscaleBind of an address no interface has")
	}
	named := filterInterfaces([]rawInterface{{name: "tailscale0", up: true, addrs: addrs("10.77.0.2")}}, false, nil)
	if !isTailscaleBind(named, "10.77.0.2") || isTailscaleBind(named, "10.77.0.3") {
		t.Fatal("isTailscaleBind by interface name")
	}
}

// A stored non-Tailscale address with the opt-in off (an older daemon's
// settings edited by hand, or a VPN interface that is not Tailscale
// replacing one that was) never listens; the status says why.
func TestStartRefusesNonTailscaleWithoutOptIn(t *testing.T) {
	db := store.OpenTest(t)
	ctx := context.Background()
	if err := db.Migrate(ctx, "access", schema); err != nil {
		t.Fatal(err)
	}
	port := freePort(t)
	if _, err := db.ExecContext(ctx, `INSERT INTO access_settings(id, enabled, bind_address, port, allow_non_tailscale) VALUES(1, 1, '127.0.0.1', ?, 0)`, port); err != nil {
		t.Fatal(err)
	}
	svc, err := New(ctx, db, events.New(), rpc.NewTestServer(t), Options{AllowLoopback: true, interfaces: func() ([]rawInterface, error) { return lan, nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	ra, _ := svc.RemoteAccess()
	if !ra.GetEnabled() || len(ra.GetUrls()) != 0 || ra.GetError() != notTailscaleError("127.0.0.1") {
		t.Fatalf("start: %v", ra)
	}
	if _, err := net.Dial("tcp", net.JoinHostPort("127.0.0.1", fmt.Sprint(port))); err == nil {
		t.Fatal("listening on a non-Tailscale address without the opt-in")
	}
}

// Settings from before allow_non_tailscale: on at a non-Tailscale address
// keeps working (opt-in set); anything else starts with it off.
func TestMigrateAllowNonTailscale(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name    string
		enabled bool
		bind    string
		ifaces  []rawInterface
		allow   bool
	}{
		{"on at a LAN address", true, "127.0.0.1", lan, true},
		{"on at a tailscale* interface", true, "127.0.0.1", []rawInterface{{name: "tailscale0", up: true, loopback: true, addrs: addrs("127.0.0.1")}}, false},
		{"on at a Tailscale range, interface down", true, "100.101.102.103", nil, false},
		{"off at a LAN address", false, "127.0.0.1", lan, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			db := store.OpenTest(t)
			if err := db.Migrate(ctx, "access", schema[:2]); err != nil {
				t.Fatal(err)
			}
			port := freePort(t)
			if _, err := db.ExecContext(ctx, `INSERT INTO access_settings(id, enabled, bind_address, port) VALUES(1, ?, ?, ?)`, tc.enabled, tc.bind, port); err != nil {
				t.Fatal(err)
			}
			ifaces := tc.ifaces
			svc, err := New(ctx, db, events.New(), rpc.NewTestServer(t), Options{AllowLoopback: true, interfaces: func() ([]rawInterface, error) { return ifaces, nil }})
			if err != nil {
				t.Fatal(err)
			}
			defer svc.Close()
			ra, _ := svc.RemoteAccess()
			if ra.GetAllowNonTailscale() != tc.allow {
				t.Fatalf("allow_non_tailscale = %v, want %v", ra.GetAllowNonTailscale(), tc.allow)
			}
			var stored int
			db.QueryRowContext(ctx, `SELECT allow_non_tailscale FROM access_settings`).Scan(&stored)
			if stored != map[bool]int{false: 0, true: 1}[tc.allow] {
				t.Fatalf("stored %d", stored)
			}
			if tc.name == "on at a LAN address" && (len(ra.GetUrls()) != 1 || ra.GetError() != "") {
				t.Fatalf("working setup broke on upgrade: %v", ra)
			}
		})
	}
	// A fresh install stores false.
	db := store.OpenTest(t)
	svc, err := New(ctx, db, events.New(), rpc.NewTestServer(t), Options{AllowLoopback: true, interfaces: func() ([]rawInterface, error) { return lan, nil }})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	if ra, _ := svc.RemoteAccess(); ra.GetAllowNonTailscale() {
		t.Fatal("fresh install allows non-Tailscale addresses")
	}
}

// The poll loop reconciles while set_remote_access does: a pass that read
// the settings before an enable must not drop the listener the enable
// opened (it used to store nil over it and leak it on the port).
func TestEnableSurvivesConcurrentPoll(t *testing.T) {
	f := newFixture(t, Options{PollInterval: time.Microsecond})
	for i := 0; i < 20; i++ {
		origin := f.enable()
		for j := 0; j < 20; j++ {
			ra, _ := f.svc.RemoteAccess()
			if len(ra.GetUrls()) != 1 || ra.GetError() != "" {
				t.Fatalf("round %d: listener dropped after enable: %v", i, ra)
			}
			time.Sleep(100 * time.Microsecond)
		}
		if ra := f.setAccess(false, "127.0.0.1").GetRemoteAccess(); len(ra.GetUrls()) != 0 {
			t.Fatalf("round %d: disable = %v", i, ra)
		}
		if _, err := http.Get(origin + "/"); err == nil {
			t.Fatalf("round %d: still listening after disable", i)
		}
	}
}

func TestRelistensWhenInterfaceReturns(t *testing.T) {
	f := newFixture(t, Options{})
	origin := f.enable()
	lo := f.ifaces
	f.setInterfaces(nil) // the VPN goes down
	waitFor(t, "listener to stop", func() bool {
		ra, _ := f.svc.RemoteAccess()
		return len(ra.GetUrls()) == 0 && strings.Contains(ra.GetError(), "is the VPN up")
	})
	f.setInterfaces(lo)
	waitFor(t, "listener to return", func() bool {
		ra, _ := f.svc.RemoteAccess()
		return len(ra.GetUrls()) == 1 && ra.GetError() == ""
	})
	if resp, err := http.Get(origin + "/rpc"); err != nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("after re-listen: %v %v", resp, err)
	}
}

func TestRemoteRPCAuth(t *testing.T) {
	f := newFixture(t, Options{})
	evctx, stopEvents := context.WithCancel(context.Background())
	defer stopEvents()
	events := f.bus.Subscribe(evctx)
	origin := f.enable()

	// No credentials.
	if _, resp, err := dialRPC(origin, http.Header{"Origin": {origin}}); err == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("no cookie: %v %v", resp, err)
	}

	// Pair with the URL's secret; the browser gets an HttpOnly cookie.
	p := f.pairing()
	secret := p.GetUrl()[strings.Index(p.GetUrl(), "#")+1:]
	if !strings.HasPrefix(p.GetUrl(), origin+"/pair#") || len(p.GetCode()) != 8 {
		t.Fatalf("pairing = %v", p)
	}
	jar, _ := cookiejar.New(nil)
	browser := &http.Client{Jar: jar}
	code, pr := pair(t, browser, origin, pairRequest{Secret: secret, Name: "  My   phone "})
	if code != http.StatusOK || pr.DeviceID == "" || pr.Token != "" {
		t.Fatalf("pair = %d %+v", code, pr)
	}
	u, _ := http.NewRequest(http.MethodGet, origin, nil)
	cookies := jar.Cookies(u.URL)
	if len(cookies) != 1 || cookies[0].Name != CookieName {
		t.Fatalf("cookies = %v", cookies)
	}
	select {
	case e := <-events:
		if e.GetDevicePaired().GetName() != "My phone" {
			t.Fatalf("event = %v", e)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("no device_paired event")
	}
	cookie := http.Header{"Origin": {origin}, "Cookie": {CookieName + "=" + cookies[0].Value}}

	// A cookie from the wrong origin is refused.
	if _, resp, err := dialRPC(origin, http.Header{"Origin": {"http://evil.example"}, "Cookie": cookie["Cookie"]}); err == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("bad origin: %v %v", resp, err)
	}

	ws, _, err := dialRPC(origin, cookie)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	if r := call(t, ws, getInfo(1)); r.GetGetInfo() == nil {
		t.Fatalf("get_info remotely = %v", r)
	}
	// Settings and pairing calls are local only.
	for i, c := range []*avenv1.ClientFrame{
		{Call: &avenv1.ClientFrame_GetRemoteAccess{GetRemoteAccess: &avenv1.GetRemoteAccessRequest{}}},
		{Call: &avenv1.ClientFrame_SetRemoteAccess{SetRemoteAccess: &avenv1.SetRemoteAccessRequest{}}},
		{Call: &avenv1.ClientFrame_CreatePairing{CreatePairing: &avenv1.CreatePairingRequest{}}},
		{Call: &avenv1.ClientFrame_ListDevices{ListDevices: &avenv1.ListDevicesRequest{}}},
		{Call: &avenv1.ClientFrame_RevokeDevice{RevokeDevice: &avenv1.RevokeDeviceRequest{DeviceId: pr.DeviceID}}},
	} {
		c.Id = uint64(10 + i)
		if r := call(t, ws, c); r.GetError().GetMessage() != "local only" {
			t.Errorf("%T remotely = %v", c.Call, r)
		}
	}

	// A native client: token in the subprotocol, no cookie, no Origin.
	p = f.pairing()
	code, native := pair(t, http.DefaultClient, origin, pairRequest{Code: strings.ToLower(p.GetCode()[:4]) + "-" + p.GetCode()[4:], ReturnToken: true})
	if code != http.StatusOK || native.Token == "" {
		t.Fatalf("pair by code = %d %+v", code, native)
	}
	ws2, resp, err := dialRPC(origin, nil, rpc.Subprotocol, tokenProtocolPrefix+native.Token)
	if err != nil {
		t.Fatal(err)
	}
	defer ws2.CloseNow()
	if resp.Header.Get("Sec-WebSocket-Protocol") != rpc.Subprotocol {
		t.Fatalf("subprotocol = %q", resp.Header.Get("Sec-WebSocket-Protocol"))
	}
	if r := call(t, ws2, getInfo(1)); r.GetGetInfo() == nil {
		t.Fatalf("native get_info = %v", r)
	}

	devs := f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListDevices{ListDevices: &avenv1.ListDevicesRequest{}}}).GetDeviceList().GetDevices()
	if len(devs) != 2 || devs[0].GetName() != "My phone" || devs[1].GetName() != "phone" || !strings.HasPrefix(devs[0].GetLastAddress(), "127.0.0.1:") || devs[0].GetLastSeenUnixMs() == 0 {
		t.Fatalf("list_devices = %v", devs)
	}

	// Revoking closes the device's connection and its token stops working.
	if r := f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RevokeDevice{RevokeDevice: &avenv1.RevokeDeviceRequest{DeviceId: pr.DeviceID}}}); r.GetOk() == nil {
		t.Fatalf("revoke = %v", r)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if _, _, err := ws.Read(ctx); err == nil || ctx.Err() != nil {
		t.Fatalf("revoked connection still open: %v", err)
	}
	if _, resp, err := dialRPC(origin, cookie); err == nil || resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("revoked token: %v %v", resp, err)
	}
	// The other device is unaffected.
	if r := call(t, ws2, getInfo(2)); r.GetGetInfo() == nil {
		t.Fatalf("other device after revoke = %v", r)
	}
}

func TestPairingRules(t *testing.T) {
	f := newFixture(t, Options{PairingTTL: 200 * time.Millisecond, PairAttemptsPerMinute: 1000})
	if r := f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreatePairing{CreatePairing: &avenv1.CreatePairingRequest{}}}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("pairing while disabled = %v", r)
	}
	origin := f.enable()

	p := f.pairing()
	for _, c := range p.GetCode() {
		if !strings.ContainsRune(crockford, c) {
			t.Fatalf("code %q is not Crockford base32", p.GetCode())
		}
	}
	if d := time.Until(time.UnixMilli(p.GetExpiresAtUnixMs())); d <= 0 || d > 200*time.Millisecond {
		t.Fatalf("expiry in %s", d)
	}
	if code, _ := pair(t, http.DefaultClient, origin, pairRequest{Code: "WRONG000"}); code != http.StatusUnauthorized {
		t.Fatalf("wrong code = %d", code)
	}
	if code, _ := pair(t, http.DefaultClient, origin, pairRequest{Code: p.GetCode()}); code != http.StatusOK {
		t.Fatalf("code = %d", code)
	}
	if code, _ := pair(t, http.DefaultClient, origin, pairRequest{Code: p.GetCode()}); code != http.StatusUnauthorized {
		t.Fatalf("code reused = %d", code)
	}

	// Expired offers are refused. Only a lower bound on time is needed.
	p = f.pairing()
	time.Sleep(250 * time.Millisecond)
	secret := p.GetUrl()[strings.Index(p.GetUrl(), "#")+1:]
	if code, _ := pair(t, http.DefaultClient, origin, pairRequest{Secret: secret}); code != http.StatusUnauthorized {
		t.Fatalf("expired secret = %d", code)
	}

	// Cross-origin pairing is refused.
	b, _ := json.Marshal(pairRequest{Code: f.pairing().GetCode()})
	r, _ := http.NewRequest(http.MethodPost, origin+"/api/pair", bytes.NewReader(b))
	r.Header.Set("Origin", "http://evil.example")
	if resp, err := http.DefaultClient.Do(r); err != nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("cross-origin pair: %v %v", resp, err)
	}
}

func TestPairingRateLimit(t *testing.T) {
	f := newFixture(t, Options{})
	origin := f.enable()
	for i := 0; i < 5; i++ {
		if code, _ := pair(t, http.DefaultClient, origin, pairRequest{Code: "AAAAAAAA"}); code != http.StatusUnauthorized {
			t.Fatalf("attempt %d = %d", i, code)
		}
	}
	// The sixth attempt in a minute is refused, even with a valid code.
	if code, _ := pair(t, http.DefaultClient, origin, pairRequest{Code: f.pairing().GetCode()}); code != http.StatusTooManyRequests {
		t.Fatalf("sixth attempt = %d", code)
	}
}

func TestStaticWebClient(t *testing.T) {
	web := t.TempDir()
	os.MkdirAll(filepath.Join(web, "assets"), 0o755)
	os.WriteFile(filepath.Join(web, "index.html"), []byte("<!doctype html><title>Aven</title>"), 0o644)
	os.WriteFile(filepath.Join(web, "assets", "index-abc123.js"), []byte("console.log(1)"), 0o644)
	os.WriteFile(filepath.Join(web, "manifest.webmanifest"), []byte("{}"), 0o644)
	os.WriteFile(filepath.Join(filepath.Dir(web), "secret.txt"), []byte("no"), 0o644)
	f := newFixture(t, Options{WebDir: web})
	origin := f.enable()

	get := func(p string) (*http.Response, string) {
		t.Helper()
		resp, err := http.Get(origin + p)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp, string(b)
	}
	for _, c := range []struct{ path, typ, cache, body string }{
		{"/", "text/html; charset=utf-8", "no-cache", "<!doctype html>"},
		{"/pair", "text/html; charset=utf-8", "no-cache", "<!doctype html>"},
		{"/machines/abc", "text/html; charset=utf-8", "no-cache", "<!doctype html>"},
		{"/assets/index-abc123.js", "text/javascript; charset=utf-8", "public, max-age=31536000, immutable", "console.log"},
		{"/manifest.webmanifest", "application/manifest+json", "no-cache", "{}"},
	} {
		resp, body := get(c.path)
		if resp.StatusCode != 200 || resp.Header.Get("Content-Type") != c.typ || resp.Header.Get("Cache-Control") != c.cache || !strings.HasPrefix(body, c.body) {
			t.Errorf("GET %s = %d %q %q %q", c.path, resp.StatusCode, resp.Header.Get("Content-Type"), resp.Header.Get("Cache-Control"), body)
		}
	}
	for _, p := range []string{"/assets/missing.js", "/../secret.txt", "/%2e%2e/secret.txt", "/api/nope"} {
		if resp, body := get(p); resp.StatusCode != http.StatusNotFound || body == "no" {
			t.Errorf("GET %s = %d %q", p, resp.StatusCode, body)
		}
	}
}

func waitFor(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(60 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// Turning remote access off, or moving it to another port, ends the
// paired devices' open connections, not only the listener.
func TestDisableClosesDeviceConnections(t *testing.T) {
	f := newFixture(t, Options{})
	connect := func(origin string) *websocket.Conn {
		t.Helper()
		p := f.pairing()
		code, pr := pair(t, http.DefaultClient, origin, pairRequest{Code: p.GetCode(), ReturnToken: true})
		if code != http.StatusOK || pr.Token == "" {
			t.Fatalf("pair = %d %+v", code, pr)
		}
		ws, _, err := dialRPC(origin, nil, rpc.Subprotocol, tokenProtocolPrefix+pr.Token)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { ws.CloseNow() })
		if r := call(t, ws, getInfo(1)); r.GetGetInfo() == nil {
			t.Fatalf("get_info = %v", r)
		}
		return ws
	}
	closed := func(ws *websocket.Conn, what string) {
		t.Helper()
		ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
		defer cancel()
		if _, _, err := ws.Read(ctx); err == nil || ctx.Err() != nil {
			t.Fatalf("%s: connection still open: %v", what, err)
		}
	}

	ws := connect(f.enable())
	if ra := f.setAccess(false, "127.0.0.1").GetRemoteAccess(); ra.GetEnabled() {
		t.Fatalf("disable = %v", ra)
	}
	closed(ws, "after disable")

	ws = connect(f.enable())
	f.port = freePort(t)
	connect(f.enable()) // the new listener's own device stays usable
	closed(ws, "after a port change")
}

// tailscaled with --tun=userspace-networking: `tailscale ip` reports an
// address no interface has; connections to it arrive on loopback.
func TestUserspaceTailscale(t *testing.T) {
	f := newFixture(t, Options{
		PairAttemptsPerMinute: 1000,
		tailscaleIP: func(context.Context) ([]byte, error) {
			return []byte("fd7a:115c:a1e0::9\n100.100.7.8\n"), nil
		},
	})
	f.setInterfaces([]rawInterface{{name: "eth0", up: true, addrs: addrs("10.0.0.5")}, {name: "lo", up: true, loopback: true, addrs: addrs("127.0.0.1")}})
	ifs, err := f.svc.Interfaces()
	if err != nil {
		t.Fatal(err)
	}
	var us []string
	for _, ni := range ifs {
		if ni.GetUserspace() {
			if !ni.GetIsTailscale() || ni.GetName() != userspaceName || len(ni.GetAddresses()) != 1 {
				t.Fatalf("userspace entry %v", ni)
			}
			us = append(us, ni.GetAddresses()[0])
		}
	}
	if strings.Join(us, " ") != "100.100.7.8 fd7a:115c:a1e0::9" {
		t.Fatalf("userspace addresses %v in %v", us, ifs)
	}

	ra := f.setAccess(true, "100.100.7.8").GetRemoteAccess()
	want := fmt.Sprintf("http://100.100.7.8:%d/", f.port)
	if ra.GetError() != "" || len(ra.GetUrls()) != 1 || ra.GetUrls()[0] != want {
		t.Fatalf("enable: %v", ra)
	}
	// What tailscaled does: dial loopback, the page's origin being the
	// Tailscale address.
	p := f.pairing()
	b, _ := json.Marshal(pairRequest{Code: p.GetCode()})
	r, _ := http.NewRequest(http.MethodPost, fmt.Sprintf("http://127.0.0.1:%d/api/pair", f.port), bytes.NewReader(b))
	r.Header.Set("Origin", strings.TrimSuffix(want, "/"))
	resp, err := http.DefaultClient.Do(r)
	if err != nil || resp.StatusCode != http.StatusOK {
		t.Fatalf("pair over loopback: %v %v", resp, err)
	}
	resp.Body.Close()
	// The listener stays across polls (it is not rebuilt every time).
	lis := func() *listener { f.svc.mu.Lock(); defer f.svc.mu.Unlock(); return f.svc.lis }
	l := lis()
	f.svc.reconcile()
	if lis() != l {
		t.Fatal("userspace listener rebuilt on an unchanged poll")
	}
}

func TestCancelPairing(t *testing.T) {
	f := newFixture(t, Options{PairAttemptsPerMinute: 1000})
	origin := f.enable()
	p := f.pairing()
	r := f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CancelPairing{CancelPairing: &avenv1.CancelPairingRequest{Code: strings.ToLower(p.GetCode()[:4]) + "-" + p.GetCode()[4:]}}})
	if r.GetOk() == nil {
		t.Fatalf("cancel_pairing = %v", r)
	}
	if code, _ := pair(t, http.DefaultClient, origin, pairRequest{Code: p.GetCode()}); code != http.StatusUnauthorized {
		t.Fatalf("cancelled code = %d", code)
	}
	// Cancelling again (or an unknown code) is fine.
	if r := f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CancelPairing{CancelPairing: &avenv1.CancelPairingRequest{Code: p.GetCode()}}}); r.GetOk() == nil {
		t.Fatalf("cancel again = %v", r)
	}
}

// syncBuffer is a log sink the service writes from its own goroutines.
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

func TestActionsAreLogged(t *testing.T) {
	var buf syncBuffer
	f := newFixture(t, Options{Log: slog.New(slog.NewTextHandler(&buf, nil))})
	actor := &avenv1.AccessActor{Via: "cli", SessionId: "ses_1", AgentId: "agt_1", Tty: true, Pid: 42}
	r := f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetRemoteAccess{SetRemoteAccess: &avenv1.SetRemoteAccessRequest{Enabled: true, BindAddress: "127.0.0.1", Port: f.port, Actor: actor}}})
	if r.GetRemoteAccess() == nil {
		t.Fatalf("enable: %v", r)
	}
	f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreatePairing{CreatePairing: &avenv1.CreatePairingRequest{DeviceNameHint: "phone", Actor: actor}}})
	f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RevokeDevice{RevokeDevice: &avenv1.RevokeDeviceRequest{DeviceId: "dev_nope"}}})
	out := buf.String()
	for _, want := range []string{
		`msg="remote access settings" enabled=true bind=127.0.0.1`,
		`via=cli session=ses_1 agent=agt_1 tty=true pid=42`,
		`msg="pairing offer created" name_hint=phone via=cli`,
		`msg="device revoked refused" device=dev_nope via=app`,
	} {
		if !strings.Contains(out, want) {
			t.Errorf("log lacks %q:\n%s", want, out)
		}
	}
}

// A remote serves ~/.aven/web/<version>, else ~/.aven/web, looking on
// every request: an upload after the daemon started needs no restart.
func TestWebFallback(t *testing.T) {
	root := t.TempDir()
	dir, fallback := filepath.Join(root, "web", "1.0.0"), filepath.Join(root, "web")
	f := newFixture(t, Options{WebDir: dir, WebFallback: fallback})
	origin := f.enable()
	get := func() (int, string) {
		resp, err := http.Get(origin + "/")
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, _ := io.ReadAll(resp.Body)
		return resp.StatusCode, string(b)
	}
	missing := func() bool { ra, _ := f.svc.RemoteAccess(); return ra.GetWebClientMissing() }
	if code, _ := get(); code != http.StatusNotFound || !missing() {
		t.Fatalf("no web client: %d, missing=%v", code, missing())
	}
	os.MkdirAll(fallback, 0o755)
	os.WriteFile(filepath.Join(fallback, "index.html"), []byte("by hand"), 0o644)
	if code, body := get(); code != 200 || body != "by hand" || missing() {
		t.Fatalf("fallback: %d %q", code, body)
	}
	os.MkdirAll(dir, 0o755)
	os.WriteFile(filepath.Join(dir, "index.html"), []byte("uploaded"), 0o644)
	if code, body := get(); code != 200 || body != "uploaded" {
		t.Fatalf("versioned: %d %q", code, body)
	}
}

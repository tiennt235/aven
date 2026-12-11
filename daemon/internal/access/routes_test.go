package access

import (
	"context"
	"fmt"
	"net/netip"
	"os/exec"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// `route -n get 100.101.2.3` on a Mac with WARP (utun0) and Tailscale
// (utun7) up: WARP's 100.96.0.0/12 takes the phone's address.
const routeDarwinWarp = `   route to: 100.101.2.3
destination: 100.96.0.0
       mask: 255.240.0.0
  interface: utun0
      flags: <UP,DONE,CLONING,STATIC>
 recvpipe  sendpipe  ssthresh  rtt,msec    rttvar  hopcount      mtu     expire
       0         0         0         0         0         0      1280         0
`

const routeDarwinTailscale = `   route to: 100.70.1.2
destination: 100.64.0.0
       mask: 255.192.0.0
  interface: utun7
      flags: <UP,DONE,STATIC,PRCLONING>
`

// `ip route get` on Linux: Tailscale's policy table 52, and a route
// another VPN installed.
const (
	routeLinuxTailscale = "100.70.1.2 dev tailscale0 table 52 src 100.66.254.69 uid 1000 \n    cache \n"
	routeLinuxWarp      = "100.101.2.3 dev CloudflareWARP src 100.96.0.39 uid 1000 \n    cache \n"
)

// `tailscale status --json`, trimmed: Self, then an iPhone in WARP's
// range, a laptop outside it, and an offline tablet in it.
const statusJSON = `{
  "Self": {"HostName": "mac", "DNSName": "mac.tail1234.ts.net.", "OS": "macOS", "Online": true, "TailscaleIPs": ["100.66.254.69", "fd7a:115c:a1e0::f501:febf"]},
  "Peer": {
    "nodekey:a": {"HostName": "iPhone", "DNSName": "iphone.tail1234.ts.net.", "OS": "iOS", "Online": true, "TailscaleIPs": ["100.101.2.3", "fd7a:115c:a1e0::1"]},
    "nodekey:b": {"HostName": "laptop", "DNSName": "", "OS": "linux", "Online": true, "TailscaleIPs": ["100.70.1.2"]},
    "nodekey:c": {"HostName": "localhost", "DNSName": "ipad.tail1234.ts.net.", "OS": "iOS", "Online": false, "TailscaleIPs": ["100.100.9.9"]}
  }
}`

func TestParseRouteGet(t *testing.T) {
	for _, tc := range []struct {
		goos, out, want string
	}{
		{"darwin", routeDarwinWarp, "utun0"},
		{"darwin", routeDarwinTailscale, "utun7"},
		{"darwin", "route: writing to routing socket: not in table\n", ""},
		{"linux", routeLinuxTailscale, "tailscale0"},
		{"linux", routeLinuxWarp, "CloudflareWARP"},
		{"linux", "100.70.1.2 via 192.168.1.1 dev wlan0 src 192.168.1.20 uid 1000\n", "wlan0"},
		{"linux", "", ""},
	} {
		if got := parseRouteGet(tc.goos, []byte(tc.out)); got != tc.want {
			t.Errorf("%s %q: %q, want %q", tc.goos, tc.out, got, tc.want)
		}
	}
}

func TestParseTailscaleStatus(t *testing.T) {
	got := parseTailscaleStatus([]byte(statusJSON))
	var s []string
	for _, p := range got {
		s = append(s, fmt.Sprintf("%s/%s/%v/%v", p.name, p.os, p.online, p.ips))
	}
	want := "iPhone/iOS/true/[100.101.2.3 fd7a:115c:a1e0::1] ipad/iOS/false/[100.100.9.9] laptop/linux/true/[100.70.1.2]"
	if strings.Join(s, " ") != want {
		t.Fatalf("peers = %s", strings.Join(s, " "))
	}
	if parseTailscaleStatus([]byte("not json")) != nil {
		t.Fatal("garbage parsed")
	}
}

// routeStub answers route lookups from a table of address -> output.
type routeStub struct {
	mu    sync.Mutex
	out   map[string]string
	calls []string
}

func (r *routeStub) get(_ context.Context, ip netip.Addr) ([]byte, error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls = append(r.calls, ip.String())
	o, ok := r.out[ip.String()]
	if !ok {
		return nil, fmt.Errorf("no route")
	}
	return []byte(o), nil
}

// The Mac from the bug report: interfaces as filterInterfaces gives them.
var macIfs = filterInterfaces([]rawInterface{warp, tsMac, wifi}, false, cliMac)

func TestRouteCheck(t *testing.T) {
	stub := &routeStub{out: map[string]string{"100.101.2.3": routeDarwinWarp, "100.70.1.2": routeDarwinTailscale, "100.100.9.9": routeDarwinWarp}}
	statusCalls := 0
	rc := newRouteCheck(func(context.Context) ([]byte, error) { statusCalls++; return []byte(statusJSON), nil }, stub.get)
	rc.goos = "darwin"
	now := time.Unix(1000, 0)
	rc.now = func() time.Time { return now }
	bind := netip.MustParseAddr("100.66.254.69")

	got := rc.get(false, bind, macIfs, nil)
	// Online IPv4 peers only: the offline iPad is not looked up.
	if len(got) != 1 || len(stub.calls) != 2 {
		t.Fatalf("misrouted = %v, lookups %v", got, stub.calls)
	}
	m := got[0]
	if m.GetName() != "iPhone" || m.GetAddress() != "100.101.2.3" || m.GetInterface() != "utun0" || m.GetVpn() != "Cloudflare WARP" || m.GetVpnRange() != "100.96.0.0/12" || m.GetOs() != "iOS" || m.GetPaired() {
		t.Fatalf("misrouted = %v", m)
	}

	// Cached for 30 s, unless rechecked.
	rc.get(false, bind, macIfs, nil)
	if statusCalls != 1 {
		t.Fatalf("status ran %d times", statusCalls)
	}
	rc.get(true, bind, macIfs, nil)
	if statusCalls != 2 {
		t.Fatalf("recheck: status ran %d times", statusCalls)
	}
	now = now.Add(31 * time.Second)
	rc.get(false, bind, macIfs, nil)
	if statusCalls != 3 {
		t.Fatalf("after 30 s: status ran %d times", statusCalls)
	}

	// A paired device's last address is checked while offline, and comes first.
	paired := map[netip.Addr]bool{netip.MustParseAddr("100.100.9.9"): true}
	got = rc.get(false, bind, macIfs, paired)
	if len(got) != 2 || got[0].GetName() != "ipad" || !got[0].GetPaired() || got[1].GetName() != "iPhone" {
		t.Fatalf("with a paired device: %v", got)
	}
}

// An interface with no known VPN range is named without a VPN.
func TestRouteCheckUnknownVPN(t *testing.T) {
	stub := &routeStub{out: map[string]string{"100.101.2.3": "100.101.2.3 dev wg0 src 10.8.0.2\n", "100.70.1.2": routeLinuxTailscale}}
	rc := newRouteCheck(func(context.Context) ([]byte, error) { return []byte(statusJSON), nil }, stub.get)
	rc.goos = "linux"
	ifs := filterInterfaces([]rawInterface{
		{name: "tailscale0", up: true, addrs: addrs("100.66.254.69")},
		{name: "wg0", up: true, addrs: addrs("10.8.0.2")},
	}, false, nil)
	got := rc.get(false, netip.MustParseAddr("100.66.254.69"), ifs, nil)
	if len(got) != 1 || got[0].GetInterface() != "wg0" || got[0].GetVpn() != "" || got[0].GetVpnRange() != "" {
		t.Fatalf("misrouted = %v", got)
	}
}

// An IPv6 listener checks the peers' IPv6 addresses.
func TestRouteCheckIPv6(t *testing.T) {
	stub := &routeStub{out: map[string]string{"fd7a:115c:a1e0::1": "interface: utun7\n"}}
	rc := newRouteCheck(func(context.Context) ([]byte, error) { return []byte(statusJSON), nil }, stub.get)
	rc.goos = "darwin"
	if got := rc.get(false, netip.MustParseAddr("fd7a:115c:a1e0::f501:febf"), macIfs, nil); len(got) != 0 || strings.Join(stub.calls, " ") != "fd7a:115c:a1e0::1" {
		t.Fatalf("misrouted = %v, lookups %v", got, stub.calls)
	}
}

// No tailscale CLI: nothing reported, no route lookups.
func TestRouteCheckNoCLI(t *testing.T) {
	stub := &routeStub{}
	rc := newRouteCheck(func(context.Context) ([]byte, error) { return nil, exec.ErrNotFound }, stub.get)
	if got := rc.get(true, netip.MustParseAddr("100.66.254.69"), macIfs, nil); got != nil || len(stub.calls) != 0 {
		t.Fatalf("misrouted = %v, lookups %v", got, stub.calls)
	}
	saved := tailscaleCLIPaths
	defer func() { tailscaleCLIPaths = saved }()
	tailscaleCLIPaths = nil
	t.Setenv("PATH", t.TempDir())
	if _, err := runTailscaleStatus(context.Background()); err != exec.ErrNotFound {
		t.Fatalf("runTailscaleStatus without a CLI: %v", err)
	}
}

// get_remote_access reports misrouted peers while listening on a
// Tailscale address, and nothing while off.
func TestGetRemoteAccessMisroutedPeers(t *testing.T) {
	stub := &routeStub{out: map[string]string{"100.101.2.3": routeLinuxWarp, "100.70.1.2": "100.70.1.2 dev tailscale0 table 52\n"}}
	status := 0
	f := newFixture(t, Options{
		tailscaleStatus: func(context.Context) ([]byte, error) { status++; return []byte(statusJSON), nil },
		routeGet:        stub.get,
		routeGOOS:       "linux",
	})
	f.setInterfaces(append(f.ifaces, rawInterface{name: "CloudflareWARP", up: true, addrs: addrs("100.96.0.39")}))
	get := func(recheck bool) *avenv1.RemoteAccess {
		return f.local.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetRemoteAccess{GetRemoteAccess: &avenv1.GetRemoteAccessRequest{RecheckRoutes: recheck}}}).GetRemoteAccess()
	}
	if ra := get(true); len(ra.GetMisroutedPeers()) != 0 || status != 0 {
		t.Fatalf("off: %v (status ran %d times)", ra.GetMisroutedPeers(), status)
	}
	f.enable()
	ra := get(true)
	mp := ra.GetMisroutedPeers()
	if len(mp) != 1 || mp[0].GetName() != "iPhone" || mp[0].GetInterface() != "CloudflareWARP" || mp[0].GetVpn() != "Cloudflare WARP" {
		t.Fatalf("misrouted = %v", mp)
	}
	before := status
	get(false)
	if status != before {
		t.Fatal("get without recheck ran the CLI again")
	}
	get(true)
	if status != before+1 {
		t.Fatal("recheck did not run the CLI")
	}
}

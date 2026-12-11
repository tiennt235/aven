package access

import (
	"context"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// A Mac with Cloudflare WARP and Tailscale up, as `ifconfig` shows it:
// both are utuns, both have a 100.64.0.0/10 address.
var (
	warp      = rawInterface{name: "utun0", up: true, addrs: addrs("2606:4700:cf1:1000::27", "100.96.0.39", "fe80::1")}
	tsMac     = rawInterface{name: "utun7", up: true, addrs: addrs("fd7a:115c:a1e0::f501:febf", "100.66.254.69", "fe80::2")}
	wifi      = rawInterface{name: "en0", up: true, addrs: addrs("192.168.1.20", "fe80::3")}
	noCLI     = map[netip.Addr]bool(nil)
	cliMac    = map[netip.Addr]bool{netip.MustParseAddr("100.66.254.69"): true, netip.MustParseAddr("fd7a:115c:a1e0::f501:febf"): true}
	tsAddrsOf = func(ifs []*avenv1.NetworkInterface) map[string]string {
		m := map[string]string{}
		for _, ni := range ifs {
			m[ni.GetName()] = strings.Join(ni.GetTailscaleAddresses(), " ")
		}
		return m
	}
)

func TestTailscaleDetection(t *testing.T) {
	for _, tc := range []struct {
		name  string
		raw   []rawInterface
		known map[netip.Addr]bool
		// interface -> its Tailscale addresses, IPv4 first
		want map[string]string
	}{
		{"WARP and Tailscale, no CLI", []rawInterface{warp, tsMac, wifi}, noCLI,
			map[string]string{"utun0": "", "utun7": "100.66.254.69 fd7a:115c:a1e0::f501:febf", "en0": ""}},
		{"WARP and Tailscale, CLI", []rawInterface{warp, tsMac, wifi}, cliMac,
			map[string]string{"utun0": "", "utun7": "100.66.254.69 fd7a:115c:a1e0::f501:febf", "en0": ""}},
		{"Tailscale only", []rawInterface{tsMac, wifi}, noCLI,
			map[string]string{"utun7": "100.66.254.69 fd7a:115c:a1e0::f501:febf", "en0": ""}},
		{"WARP only", []rawInterface{warp, wifi}, noCLI,
			map[string]string{"utun0": "", "en0": ""}},
		// IPv6 off in Tailscale: the 100.x address alone, which only the
		// CLI can vouch for.
		{"Tailscale IPv4 only, no CLI", []rawInterface{warp, {name: "utun7", up: true, addrs: addrs("100.66.254.69")}}, noCLI,
			map[string]string{"utun0": "", "utun7": ""}},
		{"Tailscale IPv4 only, CLI", []rawInterface{warp, {name: "utun7", up: true, addrs: addrs("100.66.254.69")}}, cliMac,
			map[string]string{"utun0": "", "utun7": "100.66.254.69"}},
		// Headscale with a custom range: the CLI knows it.
		{"custom range, CLI", []rawInterface{{name: "utun5", up: true, addrs: addrs("10.77.0.2")}}, map[netip.Addr]bool{netip.MustParseAddr("10.77.0.2"): true},
			map[string]string{"utun5": "10.77.0.2"}},
		{"Linux tailscale0", []rawInterface{{name: "tailscale0", up: true, addrs: addrs("fd7a:115c:a1e0::1", "100.101.102.103")}}, noCLI,
			map[string]string{"tailscale0": "100.101.102.103 fd7a:115c:a1e0::1"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ifs := filterInterfaces(tc.raw, false, tc.known)
			if got := tsAddrsOf(ifs); !mapsEqual(got, tc.want) {
				t.Fatalf("tailscale addresses = %v, want %v", got, tc.want)
			}
			for _, ni := range ifs {
				if ni.GetIsTailscale() != (len(ni.GetTailscaleAddresses()) > 0) {
					t.Errorf("%s: is_tailscale %v", ni.GetName(), ni.GetIsTailscale())
				}
				// IPv4 first.
				seen6 := false
				for _, a := range ni.GetAddresses() {
					is6 := strings.Contains(a, ":")
					if seen6 && !is6 {
						t.Errorf("%s: IPv4 after IPv6 in %v", ni.GetName(), ni.GetAddresses())
					}
					seen6 = seen6 || is6
				}
			}
			// The bind check agrees with the marks.
			for _, ni := range ifs {
				marked := map[string]bool{}
				for _, a := range ni.GetTailscaleAddresses() {
					marked[a] = true
				}
				for _, a := range ni.GetAddresses() {
					if isTailscaleBind(ifs, a) != marked[a] {
						t.Errorf("isTailscaleBind(%s) = %v", a, !marked[a])
					}
				}
			}
		})
	}
}

func mapsEqual(a, b map[string]string) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if w, ok := b[k]; !ok || w != v {
			return false
		}
	}
	return true
}

func TestTailscaleIPsCache(t *testing.T) {
	calls := 0
	out, err := []byte("100.66.254.69\nfd7a:115c:a1e0::f501:febf\n"), error(nil)
	ts := newTailscaleIPs(func(context.Context) ([]byte, error) { calls++; return out, err })
	now := time.Unix(1000, 0)
	ts.now = func() time.Time { return now }
	if got := ts.get(); !got[netip.MustParseAddr("100.66.254.69")] || !got[netip.MustParseAddr("fd7a:115c:a1e0::f501:febf")] || len(got) != 2 {
		t.Fatalf("ips = %v", got)
	}
	ts.get()
	if calls != 1 {
		t.Fatalf("ran the CLI %d times within the cache window", calls)
	}
	// Logged out: the CLI fails; nothing is known, and that is cached too.
	out, err = nil, errors.New("exit status 1")
	now = now.Add(tailscaleCacheTTL)
	if got := ts.get(); got != nil {
		t.Fatalf("ips after failure = %v", got)
	}
	ts.get()
	if calls != 2 {
		t.Fatalf("calls = %d", calls)
	}
}

// The CLI is found on PATH, or at the Mac app's bundle path, and run.
func TestTailscaleCLIFound(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script stub")
	}
	dir := t.TempDir()
	script := "#!/bin/sh\n[ \"$1\" = ip ] || exit 2\necho 100.66.254.69\necho fd7a:115c:a1e0::f501:febf\n"
	if err := os.WriteFile(filepath.Join(dir, "tailscale"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
	got := newTailscaleIPs(nil).get()
	if !got[netip.MustParseAddr("100.66.254.69")] || len(got) != 2 {
		t.Fatalf("ips = %v", got)
	}

	// Not on PATH: the bundle path.
	t.Setenv("PATH", t.TempDir())
	bundle := filepath.Join(dir, "Tailscale")
	if err := os.Rename(filepath.Join(dir, "tailscale"), bundle); err != nil {
		t.Fatal(err)
	}
	saved := tailscaleCLIPaths
	tailscaleCLIPaths = []string{filepath.Join(dir, "missing"), bundle}
	defer func() { tailscaleCLIPaths = saved }()
	if got := newTailscaleIPs(nil).get(); len(got) != 2 {
		t.Fatalf("ips from the bundle path = %v", got)
	}

	// No CLI anywhere: nothing known, no error.
	tailscaleCLIPaths = nil
	if got := newTailscaleIPs(nil).get(); got != nil {
		t.Fatalf("ips without a CLI = %v", got)
	}
}

// The Service asks the CLI (stubbed here) and marks only what it vouches
// for; a WARP address is refused without the opt-in.
func TestServiceTailscaleCLI(t *testing.T) {
	ctx := context.Background()
	db := store.OpenTest(t)
	raw := []rawInterface{warp, {name: "utun7", up: true, addrs: addrs("100.66.254.69")}}
	svc, err := New(ctx, db, events.New(), rpc.NewTestServer(t), Options{
		interfaces:  func() ([]rawInterface, error) { return raw, nil },
		tailscaleIP: func(context.Context) ([]byte, error) { return []byte("100.66.254.69\n"), nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	ra, err := svc.RemoteAccess()
	if err != nil {
		t.Fatal(err)
	}
	if got := tsAddrsOf(ra.GetInterfaces()); got["utun7"] != "100.66.254.69" || got["utun0"] != "" {
		t.Fatalf("tailscale addresses = %v", got)
	}
	_, err = svc.SetRemoteAccess(ctx, &avenv1.SetRemoteAccessRequest{Enabled: true, BindAddress: "100.96.0.39", Port: 7420})
	if err == nil || !strings.Contains(err.Error(), "not a Tailscale address") {
		t.Fatalf("WARP bind without opt-in: %v", err)
	}
}

// Settings saved while WARP's address counted as Tailscale's: the daemon
// does not listen there and says why; the old daemon's migration does
// not opt in to it either.
func TestSavedWarpBindNotListened(t *testing.T) {
	ctx := context.Background()
	raw := []rawInterface{warp, tsMac}
	for _, allow := range []string{"0", "-1"} {
		t.Run("allow="+allow, func(t *testing.T) {
			db := store.OpenTest(t)
			if err := db.Migrate(ctx, "access", schema); err != nil {
				t.Fatal(err)
			}
			if _, err := db.ExecContext(ctx, `INSERT INTO access_settings(id, enabled, bind_address, port, allow_non_tailscale) VALUES(1, 1, '100.96.0.39', 7420, `+allow+`)`); err != nil {
				t.Fatal(err)
			}
			svc, err := New(ctx, db, events.New(), rpc.NewTestServer(t), Options{interfaces: func() ([]rawInterface, error) { return raw, nil }})
			if err != nil {
				t.Fatal(err)
			}
			defer svc.Close()
			ra, _ := svc.RemoteAccess()
			if len(ra.GetUrls()) > 0 || ra.GetAllowNonTailscale() || ra.GetError() != notTailscaleError("100.96.0.39") {
				t.Fatalf("saved WARP bind: %v", ra)
			}
		})
	}
}

package access

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"net/netip"
	"os"
	"os/exec"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// The route check: a peer can reach the listener over Tailscale while
// this computer sends its replies somewhere else. Cloudflare WARP routes
// 100.96.0.0/12, inside Tailscale's 100.64.0.0/10, so a phone whose
// Tailscale address falls there connects, and its replies go into WARP
// and the phone times out. The check asks Tailscale for the peers and
// the OS which interface the route to each one uses.

// knownVPNRanges are other VPNs' ranges inside or beside Tailscale's: an
// interface with an address in one is that VPN's.
var knownVPNRanges = []struct {
	name   string
	prefix netip.Prefix
}{
	{"Cloudflare WARP", netip.MustParsePrefix("100.96.0.0/12")},
}

const (
	// routeGetTimeout bounds one `route get` / `ip route get`.
	routeGetTimeout = time.Second
	// routeCheckBudget bounds a whole check, whatever the tailnet's size.
	routeCheckBudget = 4 * time.Second
	// routeCheckMaxPeers: route lookups per check at most.
	routeCheckMaxPeers = 64
)

// tsPeer is one peer from `tailscale status --json`.
type tsPeer struct {
	name   string
	os     string
	online bool
	ips    []netip.Addr
}

// parseTailscaleStatus reads the peers from `tailscale status --json`.
// The name is the host name the device gives ("iPhone"), else its
// machine name (the DNS name's first label; older iOS says "localhost").
func parseTailscaleStatus(out []byte) []tsPeer {
	var st struct {
		Peer map[string]struct {
			HostName     string
			DNSName      string
			OS           string
			Online       bool
			TailscaleIPs []string
		}
	}
	if json.Unmarshal(out, &st) != nil {
		return nil
	}
	var peers []tsPeer
	for _, p := range st.Peer {
		name := p.HostName
		if name == "" || name == "localhost" {
			name, _, _ = strings.Cut(p.DNSName, ".")
		}
		tp := tsPeer{name: name, os: p.OS, online: p.Online}
		for _, s := range p.TailscaleIPs {
			if a, err := netip.ParseAddr(s); err == nil {
				tp.ips = append(tp.ips, a.Unmap())
			}
		}
		if len(tp.ips) > 0 {
			peers = append(peers, tp)
		}
	}
	sort.Slice(peers, func(i, j int) bool { return peers[i].name < peers[j].name })
	return peers
}

// parseRouteGet returns the interface a route lookup names: macOS `route
// -n get <ip>` ("interface: utun0"), Linux `ip route get <ip>` ("... dev
// tailscale0 table 52 src ..."). Empty when it names none.
func parseRouteGet(goos string, out []byte) string {
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		line := strings.TrimSpace(sc.Text())
		if goos == "darwin" {
			if v, ok := strings.CutPrefix(line, "interface:"); ok {
				return strings.TrimSpace(v)
			}
			continue
		}
		f := strings.Fields(line)
		for i := 0; i+1 < len(f); i++ {
			if f[i] == "dev" {
				return f[i+1]
			}
		}
	}
	return ""
}

func runTailscaleStatus(ctx context.Context) ([]byte, error) {
	cli := findTailscaleCLI()
	if cli == "" {
		return nil, exec.ErrNotFound
	}
	cmd := exec.CommandContext(ctx, cli, "status", "--json")
	cmd.WaitDelay = time.Second
	return cmd.Output()
}

// findTool finds a system tool when the daemon's PATH is short.
func findTool(name string, dirs ...string) string {
	if p, err := exec.LookPath(name); err == nil {
		return p
	}
	for _, d := range dirs {
		p := d + "/" + name
		if st, err := os.Stat(p); err == nil && !st.IsDir() {
			return p
		}
	}
	return ""
}

func runRouteGet(ctx context.Context, ip netip.Addr) ([]byte, error) {
	var cmd *exec.Cmd
	switch runtime.GOOS {
	case "darwin":
		route := findTool("route", "/sbin", "/usr/sbin")
		if route == "" {
			return nil, exec.ErrNotFound
		}
		cmd = exec.CommandContext(ctx, route, "-n", "get", ip.String())
	case "linux":
		ipTool := findTool("ip", "/usr/sbin", "/sbin", "/usr/bin", "/bin")
		if ipTool == "" {
			return nil, exec.ErrNotFound
		}
		cmd = exec.CommandContext(ctx, ipTool, "route", "get", ip.String())
	default:
		return nil, exec.ErrNotFound
	}
	cmd.WaitDelay = time.Second
	return cmd.Output()
}

// routeCheck finds misrouted peers, cached for tailscaleCacheTTL.
type routeCheck struct {
	// status returns `tailscale status --json`; route returns the OS's
	// route lookup for one address. Tests replace them.
	status func(ctx context.Context) ([]byte, error)
	route  func(ctx context.Context, ip netip.Addr) ([]byte, error)
	goos   string
	now    func() time.Time

	mu    sync.Mutex
	key   string // what the cached result was checked for
	at    time.Time
	peers []*avenv1.MisroutedPeer
}

func newRouteCheck(status func(context.Context) ([]byte, error), route func(context.Context, netip.Addr) ([]byte, error)) *routeCheck {
	if status == nil {
		status = runTailscaleStatus
	}
	if route == nil {
		route = runRouteGet
	}
	return &routeCheck{status: status, route: route, goos: runtime.GOOS, now: time.Now}
}

// get returns the peers whose route from this computer does not use the
// interface that holds bind (the listener's Tailscale address). Online
// peers and paired devices' last addresses are checked, in bind's
// address family. recheck skips the cache.
func (r *routeCheck) get(recheck bool, bind netip.Addr, ifs []*avenv1.NetworkInterface, paired map[netip.Addr]bool) []*avenv1.MisroutedPeer {
	tsIf := ""
	for _, ni := range ifs {
		for _, a := range ni.GetAddresses() {
			if got, err := netip.ParseAddr(a); err == nil && got == bind {
				tsIf = ni.GetName()
			}
		}
	}
	if tsIf == "" {
		return nil
	}
	keys := []string{tsIf, bind.String()}
	for a := range paired {
		keys = append(keys, a.String())
	}
	sort.Strings(keys[2:])
	key := strings.Join(keys, " ")

	r.mu.Lock()
	defer r.mu.Unlock()
	if !recheck && r.key == key && r.now().Sub(r.at) < tailscaleCacheTTL {
		return r.peers
	}
	r.peers = r.check(bind, tsIf, ifs, paired)
	r.key, r.at = key, r.now()
	return r.peers
}

func (r *routeCheck) check(bind netip.Addr, tsIf string, ifs []*avenv1.NetworkInterface, paired map[netip.Addr]bool) []*avenv1.MisroutedPeer {
	ctx, cancel := context.WithTimeout(context.Background(), routeCheckBudget)
	defer cancel()
	sctx, scancel := context.WithTimeout(ctx, tailscaleCLITimeout)
	out, err := r.status(sctx)
	scancel()
	if err != nil {
		return nil // no CLI, Tailscale stopped: nothing to say
	}
	var out2 []*avenv1.MisroutedPeer
	n := 0
	for _, p := range parseTailscaleStatus(out) {
		for _, ip := range p.ips {
			if ip.Is4() != bind.Is4() || !(p.online || paired[ip]) {
				continue
			}
			if n++; n > routeCheckMaxPeers || ctx.Err() != nil {
				break
			}
			rctx, rcancel := context.WithTimeout(ctx, routeGetTimeout)
			res, err := r.route(rctx, ip)
			rcancel()
			if err != nil {
				continue
			}
			via := parseRouteGet(r.goos, res)
			if via == "" || via == tsIf {
				continue
			}
			mp := &avenv1.MisroutedPeer{Name: p.name, Address: ip.String(), Interface: via, Os: p.os, Paired: paired[ip]}
			mp.Vpn, mp.VpnRange = vpnOf(via, ifs)
			out2 = append(out2, mp)
		}
	}
	// Paired devices first, then phones and tablets, then by name.
	rank := func(m *avenv1.MisroutedPeer) int {
		switch {
		case m.Paired:
			return 0
		case m.Os == "iOS" || m.Os == "android":
			return 1
		}
		return 2
	}
	sort.SliceStable(out2, func(i, j int) bool { return rank(out2[i]) < rank(out2[j]) })
	return out2
}

// vpnOf names the known VPN an interface belongs to: one of its
// addresses is in that VPN's range.
func vpnOf(name string, ifs []*avenv1.NetworkInterface) (vpn, prefix string) {
	for _, ni := range ifs {
		if ni.GetName() != name {
			continue
		}
		for _, s := range ni.GetAddresses() {
			a, err := netip.ParseAddr(s)
			if err != nil {
				continue
			}
			for _, k := range knownVPNRanges {
				if k.prefix.Contains(a) {
					return k.name, k.prefix.String()
				}
			}
		}
	}
	return "", ""
}

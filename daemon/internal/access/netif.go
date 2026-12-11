package access

import (
	"net"
	"net/netip"
	"sort"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Address ranges. Tailscale's IPv6 prefix is its own; 100.64.0.0/10 is
// CGNAT, which Cloudflare WARP, carrier NAT and other VPNs use too.
var (
	cgnat4     = netip.MustParsePrefix("100.64.0.0/10")
	tailscale6 = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
)

// rawInterface is what systemInterfaces reads, so filtering is testable.
type rawInterface struct {
	name     string
	up       bool
	loopback bool
	addrs    []netip.Addr
}

func systemInterfaces() ([]rawInterface, error) {
	ifs, err := net.Interfaces()
	if err != nil {
		return nil, err
	}
	var out []rawInterface
	for _, ifc := range ifs {
		ri := rawInterface{name: ifc.Name, up: ifc.Flags&net.FlagUp != 0, loopback: ifc.Flags&net.FlagLoopback != 0}
		addrs, err := ifc.Addrs()
		if err != nil {
			continue
		}
		for _, a := range addrs {
			if p, err := netip.ParsePrefix(a.String()); err == nil {
				ri.addrs = append(ri.addrs, p.Addr())
			}
		}
		out = append(out, ri)
	}
	return out, nil
}

// filterInterfaces keeps addresses a device could reach the daemon on:
// up interfaces, no loopback (unless allowed, for tests), no link-local,
// never unspecified; IPv4 before IPv6 (phones and typed URLs handle it
// better). It marks each address that is Tailscale's (see
// tailscaleAddrs); known holds the addresses the local Tailscale reports.
func filterInterfaces(raw []rawInterface, allowLoopback bool, known map[netip.Addr]bool) []*avenv1.NetworkInterface {
	var out []*avenv1.NetworkInterface
	for _, ri := range raw {
		if !ri.up || (ri.loopback && !allowLoopback) {
			continue
		}
		var kept []netip.Addr
		for _, a := range ri.addrs {
			a = a.Unmap()
			switch {
			case a.IsUnspecified(), a.IsLinkLocalUnicast(), a.IsMulticast():
				continue
			case a.IsLoopback() && !allowLoopback:
				continue
			}
			kept = append(kept, a)
		}
		if len(kept) == 0 {
			continue
		}
		sort.SliceStable(kept, func(i, j int) bool { return kept[i].Is4() && !kept[j].Is4() })
		ts := tailscaleAddrs(ri.name, kept, known)
		ni := &avenv1.NetworkInterface{Name: ri.name}
		for _, a := range kept {
			ni.Addresses = append(ni.Addresses, a.String())
			if ts[a] {
				ni.TailscaleAddresses = append(ni.TailscaleAddresses, a.String())
			}
		}
		ni.IsTailscale = len(ni.TailscaleAddresses) > 0
		out = append(out, ni)
	}
	return out
}

// tailscaleAddrs picks the Tailscale addresses among one interface's: an
// address the local Tailscale reports; else one in fd7a:115c:a1e0::/48;
// a 100.64.0.0/10 address only with evidence on the same interface (a
// Tailscale address from the first two rules, or a tailscale* name),
// since WARP and carrier NAT use that range too; and every address of a
// tailscale* interface (Linux names it so; a custom range, as with
// Headscale, then still counts). macOS gives Tailscale a utun, so there
// the name says nothing.
func tailscaleAddrs(name string, addrs []netip.Addr, known map[netip.Addr]bool) map[netip.Addr]bool {
	named := strings.HasPrefix(strings.ToLower(name), "tailscale")
	ts := map[netip.Addr]bool{}
	evidence := named
	for _, a := range addrs {
		if named || known[a] || tailscale6.Contains(a) {
			ts[a] = true
			evidence = true
		}
	}
	if evidence {
		for _, a := range addrs {
			if cgnat4.Contains(a) {
				ts[a] = true
			}
		}
	}
	return ts
}

// userspaceName names the entry for a Tailscale address no interface has.
const userspaceName = "tailscaled (userspace networking)"

// userspaceInterfaces lists the addresses the local Tailscale reports that
// no interface holds, up or down: tailscaled runs with
// --tun=userspace-networking and delivers their connections to loopback.
// IPv4 first.
func userspaceInterfaces(raw []rawInterface, known map[netip.Addr]bool) []*avenv1.NetworkInterface {
	held := map[netip.Addr]bool{}
	for _, ri := range raw {
		for _, a := range ri.addrs {
			held[a.Unmap()] = true
		}
	}
	var addrs []netip.Addr
	for a := range known {
		if !held[a] && !a.IsLoopback() && !a.IsUnspecified() {
			addrs = append(addrs, a)
		}
	}
	sort.Slice(addrs, func(i, j int) bool {
		if addrs[i].Is4() != addrs[j].Is4() {
			return addrs[i].Is4()
		}
		return addrs[i].Less(addrs[j])
	})
	var out []*avenv1.NetworkInterface
	for _, a := range addrs {
		out = append(out, &avenv1.NetworkInterface{
			Name: userspaceName, Addresses: []string{a.String()}, TailscaleAddresses: []string{a.String()},
			IsTailscale: true, Userspace: true,
		})
	}
	return out
}

// isUserspaceBind reports whether addr is a userspace-networking Tailscale
// address (see userspaceInterfaces).
func isUserspaceBind(ifs []*avenv1.NetworkInterface, addr string) bool {
	want, err := netip.ParseAddr(addr)
	if err != nil {
		return false
	}
	for _, ni := range ifs {
		if !ni.GetUserspace() {
			continue
		}
		for _, a := range ni.GetAddresses() {
			if got, err := netip.ParseAddr(a); err == nil && got == want.Unmap() {
				return true
			}
		}
	}
	return false
}

// loopbackFor is where tailscaled's userspace networking delivers
// connections for addr.
func loopbackFor(addr string) string {
	if a, err := netip.ParseAddr(addr); err == nil && a.Unmap().Is6() {
		return "::1"
	}
	return "127.0.0.1"
}

// isTailscaleBind reports whether addr is one of the interfaces'
// Tailscale addresses. An address that is not listed is not: the
// listener never opens off Tailscale without the opt-in.
func isTailscaleBind(ifs []*avenv1.NetworkInterface, addr string) bool {
	want, err := netip.ParseAddr(addr)
	if err != nil {
		return false
	}
	want = want.Unmap()
	for _, ni := range ifs {
		for _, a := range ni.GetTailscaleAddresses() {
			if got, err := netip.ParseAddr(a); err == nil && got == want {
				return true
			}
		}
	}
	return false
}

// inTailscaleRanges reports whether addr is in the ranges an older daemon
// took for Tailscale's (100.64.0.0/10, fd7a:115c:a1e0::/48).
func inTailscaleRanges(addr string) bool {
	a, err := netip.ParseAddr(addr)
	if err != nil {
		return false
	}
	a = a.Unmap()
	return cgnat4.Contains(a) || tailscale6.Contains(a)
}

// hasAddress reports whether addr is one of the interfaces' addresses.
func hasAddress(ifs []*avenv1.NetworkInterface, addr string) bool {
	want, err := netip.ParseAddr(addr)
	if err != nil {
		return false
	}
	for _, ni := range ifs {
		for _, a := range ni.Addresses {
			if got, err := netip.ParseAddr(a); err == nil && got == want.Unmap() {
				return true
			}
		}
	}
	return false
}

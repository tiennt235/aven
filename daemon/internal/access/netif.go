package access

import (
	"net"
	"net/netip"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Tailscale's address ranges: CGNAT for IPv4, its ULA prefix for IPv6.
var (
	tailscale4 = netip.MustParsePrefix("100.64.0.0/10")
	tailscale6 = netip.MustParsePrefix("fd7a:115c:a1e0::/48")
)

func isTailscaleAddr(a netip.Addr) bool {
	a = a.Unmap()
	return tailscale4.Contains(a) || tailscale6.Contains(a)
}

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
// never unspecified. Tailscale is detected by address range, or by name
// (tailscale*).
func filterInterfaces(raw []rawInterface, allowLoopback bool) []*avenv1.NetworkInterface {
	var out []*avenv1.NetworkInterface
	for _, ri := range raw {
		if !ri.up || (ri.loopback && !allowLoopback) {
			continue
		}
		ni := &avenv1.NetworkInterface{Name: ri.name}
		tsAddr := false
		for _, a := range ri.addrs {
			a = a.Unmap()
			switch {
			case a.IsUnspecified(), a.IsLinkLocalUnicast(), a.IsMulticast():
				continue
			case a.IsLoopback() && !allowLoopback:
				continue
			}
			if isTailscaleAddr(a) {
				tsAddr = true
			}
			ni.Addresses = append(ni.Addresses, a.String())
		}
		if len(ni.Addresses) == 0 {
			continue
		}
		// A tailscale* interface counts even with a custom address range;
		// on macOS Tailscale is a utun with a Tailscale address.
		ni.IsTailscale = tsAddr || strings.HasPrefix(strings.ToLower(ri.name), "tailscale")
		out = append(out, ni)
	}
	return out
}

// isTailscaleBind reports whether addr is a Tailscale address: in
// Tailscale's ranges, or an address of an interface counted as Tailscale
// (a tailscale* interface with a custom range).
func isTailscaleBind(ifs []*avenv1.NetworkInterface, addr string) bool {
	want, err := netip.ParseAddr(addr)
	if err != nil {
		return false
	}
	want = want.Unmap()
	if isTailscaleAddr(want) {
		return true
	}
	for _, ni := range ifs {
		if !ni.GetIsTailscale() {
			continue
		}
		for _, a := range ni.Addresses {
			if got, err := netip.ParseAddr(a); err == nil && got == want {
				return true
			}
		}
	}
	return false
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

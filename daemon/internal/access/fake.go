package access

import (
	"context"
	"net/netip"
	"strings"
)

// FakeNetwork is a machine's network as tests in other packages describe
// it (Options.Fake).
type FakeNetwork struct {
	Interfaces []FakeInterface
	// TailscaleIPs is what `tailscale ip` prints; empty: no Tailscale CLI.
	TailscaleIPs []string
}

// FakeInterface is one interface of a FakeNetwork.
type FakeInterface struct {
	Name     string
	Loopback bool
	Addrs    []string
}

func (n *FakeNetwork) funcs() (func() ([]rawInterface, error), func(context.Context) ([]byte, error)) {
	var raw []rawInterface
	for _, fi := range n.Interfaces {
		ri := rawInterface{name: fi.Name, up: true, loopback: fi.Loopback}
		for _, a := range fi.Addrs {
			ri.addrs = append(ri.addrs, netip.MustParseAddr(a))
		}
		raw = append(raw, ri)
	}
	ips := strings.Join(n.TailscaleIPs, "\n")
	return func() ([]rawInterface, error) { return raw, nil },
		func(context.Context) ([]byte, error) { return []byte(ips), nil }
}

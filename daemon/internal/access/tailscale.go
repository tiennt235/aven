package access

import (
	"bufio"
	"bytes"
	"context"
	"net/netip"
	"os"
	"os/exec"
	"sync"
	"time"
)

// tailscaleCLIPaths are where the tailscale CLI lives when it is not on
// PATH: the daemon runs under launchd or systemd with a short PATH, and
// the Mac app (App Store or standalone) puts its CLI inside the bundle.
var tailscaleCLIPaths = []string{
	"/Applications/Tailscale.app/Contents/MacOS/Tailscale",
	"/usr/local/bin/tailscale",
	"/opt/homebrew/bin/tailscale",
	"/usr/bin/tailscale",
	"/usr/sbin/tailscale",
}

const (
	tailscaleCLITimeout = 2 * time.Second
	// tailscaleCacheTTL: the interface poll runs every 10s and every
	// get_remote_access reads the interfaces; the CLI runs at most this often.
	tailscaleCacheTTL = 30 * time.Second
)

// tailscaleIPs asks the local Tailscale for its own addresses, cached
// briefly. Nil when there is no CLI, Tailscale is stopped or logged out,
// or the CLI is slow: the address rules in tailscaleAddrs decide then.
type tailscaleIPs struct {
	// run returns `tailscale ip` output; tests replace it.
	run func(ctx context.Context) ([]byte, error)
	now func() time.Time

	mu  sync.Mutex
	at  time.Time
	ips map[netip.Addr]bool
	ok  bool // at is set
}

func newTailscaleIPs(run func(ctx context.Context) ([]byte, error)) *tailscaleIPs {
	if run == nil {
		run = runTailscaleIP
	}
	return &tailscaleIPs{run: run, now: time.Now}
}

func (t *tailscaleIPs) get() map[netip.Addr]bool {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.ok && t.now().Sub(t.at) < tailscaleCacheTTL {
		return t.ips
	}
	ctx, cancel := context.WithTimeout(context.Background(), tailscaleCLITimeout)
	defer cancel()
	out, err := t.run(ctx)
	t.ips = nil
	if err == nil {
		t.ips = parseTailscaleIP(out)
	}
	t.at, t.ok = t.now(), true
	return t.ips
}

// parseTailscaleIP reads `tailscale ip`: one address per line.
func parseTailscaleIP(out []byte) map[netip.Addr]bool {
	ips := map[netip.Addr]bool{}
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		if a, err := netip.ParseAddr(string(bytes.TrimSpace(sc.Bytes()))); err == nil {
			ips[a.Unmap()] = true
		}
	}
	if len(ips) == 0 {
		return nil
	}
	return ips
}

func findTailscaleCLI() string {
	if p, err := exec.LookPath("tailscale"); err == nil {
		return p
	}
	for _, p := range tailscaleCLIPaths {
		if st, err := os.Stat(p); err == nil && !st.IsDir() && st.Mode()&0o111 != 0 {
			return p
		}
	}
	return ""
}

func runTailscaleIP(ctx context.Context) ([]byte, error) {
	cli := findTailscaleCLI()
	if cli == "" {
		return nil, exec.ErrNotFound
	}
	cmd := exec.CommandContext(ctx, cli, "ip")
	cmd.WaitDelay = time.Second
	return cmd.Output()
}

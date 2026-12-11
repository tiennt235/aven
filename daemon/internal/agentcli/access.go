package agentcli

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/netip"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"google.golang.org/protobuf/encoding/protojson"
	"rsc.io/qr"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Remote access from a shell on the machine (docs/remote-access.md): the
// same local-only calls as Settings › Remote access, for a machine without
// an Aven window (a remote reached over SSH). The daemon accepts them on
// its local socket only, so a paired device can never run them. enable,
// pair and revoke also want a terminal on stdin, so an agent's tool call
// cannot run them unnoticed; the daemon logs who ran each.

// exitInterrupted is pair's exit status after Ctrl+C.
const exitInterrupted = 130

const webClientHint = `This daemon has no web client to serve, so a phone opening the URL gets an
error page. Copy the app's web client to ~/.aven/web on this machine (see
docs/remote-access.md), e.g. from a Mac with Aven:
  rsync -a /Applications/Aven.app/Contents/Resources/web/ <this host>:.aven/web/`

const tailscaleHint = `Install Tailscale on this machine and join your tailnet:
  curl -fsSL https://tailscale.com/install.sh | sh
  sudo tailscale up
In a container without /dev/net/tun (a Coder workspace, say), run tailscaled
with --tun=userspace-networking and its default socket; see docs/remote-access.md.`

// actor labels a changing call for the daemon log.
func (r *runner) actor() *avenv1.AccessActor {
	return &avenv1.AccessActor{Via: "cli", SessionId: r.env.SessionID, AgentId: r.env.AgentID, Tty: r.stdinTTY(), Pid: int32(os.Getpid())}
}

func (r *runner) stdinTTY() bool { return r.env.StdinTTY != nil && r.env.StdinTTY() }

// requireTTY refuses enable, pair and revoke without a terminal on stdin:
// an agent's tool call has none.
func (r *runner) requireTTY(cmd string) error {
	if r.stdinTTY() {
		return nil
	}
	return fmt.Errorf("aven access %s needs an interactive terminal (stdin is not a TTY): run it yourself in a terminal on this machine; agents cannot turn on remote access, pair or revoke devices", cmd)
}

func (r *runner) access(ctx context.Context, sub string, args []string) (int, error) {
	code, err := r.accessCmd(ctx, sub, args)
	var de *dialError
	if errors.As(err, &de) {
		err = fmt.Errorf("%w\nNo Aven daemon runs on this machine for this user, and aven access never starts one: connect to this machine from the Aven app once (that starts avend in the background), then run this again", err)
	}
	return code, err
}

func (r *runner) accessCmd(ctx context.Context, sub string, args []string) (int, error) {
	fs := flag.NewFlagSet("access "+sub, flag.ContinueOnError)
	switch sub {
	case "status":
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		return 0, r.accessStatus(ctx)
	case "enable":
		address := fs.String("address", "", "")
		port := fs.Uint("port", 0, "")
		allow := fs.Bool("allow-non-tailscale", false, "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		if err := r.requireTTY("enable"); err != nil {
			return 1, err
		}
		return 0, r.accessEnable(ctx, *address, *port, *allow)
	case "disable":
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		return 0, r.accessDisable(ctx)
	case "pair":
		name := fs.String("name", "", "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		if err := r.requireTTY("pair"); err != nil {
			return 1, err
		}
		return r.accessPair(ctx, *name)
	case "devices":
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		ds, err := r.devices(ctx)
		if err != nil {
			return 1, err
		}
		now := time.Now()
		return 0, r.print(&avenv1.DeviceList{Devices: ds}, func(w io.Writer) {
			if len(ds) == 0 {
				fmt.Fprintln(w, "No paired devices.")
				return
			}
			printDevices(w, ds, now)
		})
	case "revoke":
		yes := fs.Bool("yes", false, "")
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		sel, err := one(pos, "device (id or name)")
		if err != nil {
			return 1, err
		}
		if err := r.requireTTY("revoke"); err != nil {
			return 1, err
		}
		return 0, r.accessRevoke(ctx, sel, *yes)
	}
	return 1, &usageError{fmt.Sprintf("unknown command access %q", sub)}
}

func (r *runner) remoteAccess(ctx context.Context) (*avenv1.RemoteAccess, error) {
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetRemoteAccess{GetRemoteAccess: &avenv1.GetRemoteAccessRequest{}}})
	if err != nil {
		return nil, err
	}
	return f.GetRemoteAccess(), nil
}

func (r *runner) devices(ctx context.Context) ([]*avenv1.Device, error) {
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListDevices{ListDevices: &avenv1.ListDevicesRequest{}}})
	if err != nil {
		return nil, err
	}
	return f.GetDeviceList().GetDevices(), nil
}

// tsAddr is one Tailscale address and the interface holding it.
type tsAddr struct {
	addr, iface string
	userspace   bool
}

// tailscaleAddrs lists the Tailscale addresses in the daemon's order.
func tailscaleAddrs(ra *avenv1.RemoteAccess) []tsAddr {
	var out []tsAddr
	for _, ni := range ra.GetInterfaces() {
		for _, a := range ni.GetTailscaleAddresses() {
			out = append(out, tsAddr{a, ni.GetName(), ni.GetUserspace()})
		}
	}
	return out
}

// pickTailscale is enable's default: the first Tailscale IPv4 address,
// else the first IPv6 one.
func pickTailscale(ra *avenv1.RemoteAccess) (tsAddr, bool) {
	all := tailscaleAddrs(ra)
	for _, a := range all {
		if p, err := netip.ParseAddr(a.addr); err == nil && p.Is4() {
			return a, true
		}
	}
	if len(all) > 0 {
		return all[0], true
	}
	return tsAddr{}, false
}

func findTailscale(ra *avenv1.RemoteAccess, addr string) (tsAddr, bool) {
	want, err := netip.ParseAddr(addr)
	if err != nil {
		return tsAddr{}, false
	}
	for _, a := range tailscaleAddrs(ra) {
		if p, err := netip.ParseAddr(a.addr); err == nil && p == want.Unmap() {
			return a, true
		}
	}
	return tsAddr{}, false
}

// statusJSON is status's --json answer.
type statusJSON struct {
	RemoteAccess json.RawMessage `json:"remoteAccess"`
	Devices      json.RawMessage `json:"devices"`
}

func (r *runner) accessStatus(ctx context.Context) error {
	ra, err := r.remoteAccess(ctx)
	if err != nil {
		return err
	}
	ds, err := r.devices(ctx)
	if err != nil {
		return err
	}
	if r.json {
		raJSON, err := protojson.Marshal(ra)
		if err != nil {
			return err
		}
		dsJSON, err := protojson.Marshal(&avenv1.DeviceList{Devices: ds})
		if err != nil {
			return err
		}
		var dl struct {
			Devices json.RawMessage `json:"devices"`
		}
		_ = json.Unmarshal(dsJSON, &dl)
		if dl.Devices == nil {
			dl.Devices = json.RawMessage("[]")
		}
		b, err := jsonStd(statusJSON{RemoteAccess: raJSON, Devices: dl.Devices})
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(r.env.Stdout, string(b))
		return err
	}
	return r.print(nil, func(w io.Writer) {
		printRemoteAccess(w, ra)
		fmt.Fprintln(w)
		if len(ds) == 0 {
			fmt.Fprintln(w, "Paired devices: none")
			return
		}
		fmt.Fprintf(w, "Paired devices: %d\n", len(ds))
		printDevices(w, ds, time.Now())
	})
}

func printRemoteAccess(w io.Writer, ra *avenv1.RemoteAccess) {
	state := "off"
	if ra.GetEnabled() {
		state = "on"
	}
	fmt.Fprintf(w, "Remote access:  %s\n", state)
	if ra.GetBindAddress() != "" {
		kind := "Tailscale"
		if a, ok := findTailscale(ra, ra.GetBindAddress()); !ok {
			kind = "not Tailscale: unencrypted HTTP"
		} else if a.userspace {
			kind = "Tailscale, userspace networking: listening on loopback"
		}
		fmt.Fprintf(w, "Address:        %s port %d (%s)\n", ra.GetBindAddress(), ra.GetPort(), kind)
	}
	for _, u := range ra.GetUrls() {
		fmt.Fprintf(w, "URL:            %s\n", u)
	}
	if e := ra.GetError(); e != "" {
		fmt.Fprintf(w, "Not listening:  %s\n", e)
	}
	if ra.GetWebClientMissing() {
		fmt.Fprintln(w, "Web client:     missing (see docs/remote-access.md: copy it to ~/.aven/web)")
	}
	ts := tailscaleAddrs(ra)
	if len(ts) == 0 {
		fmt.Fprintln(w, "Tailscale:      no address found")
		return
	}
	var parts []string
	for _, a := range ts {
		parts = append(parts, fmt.Sprintf("%s (%s)", a.addr, a.iface))
	}
	fmt.Fprintf(w, "Tailscale:      %s\n", strings.Join(parts, ", "))
}

func printDevices(w io.Writer, ds []*avenv1.Device, now time.Time) {
	for _, d := range ds {
		fmt.Fprintf(w, "%s\t%s\tlast seen %s\t%s\n", d.GetId(), oneLine(d.GetName()), ago(d.GetLastSeenUnixMs(), now), orDash(oneLine(d.GetLastAddress())))
	}
}

// ago is the app's wording: "just now", "5 min ago", "3 h ago", "2 d ago",
// or "never".
func ago(ms int64, now time.Time) string {
	if ms == 0 {
		return "never"
	}
	s := max(0, int64(now.Sub(time.UnixMilli(ms)).Round(time.Second)/time.Second))
	switch {
	case s < 60:
		return "just now"
	case s < 3600:
		return fmt.Sprintf("%d min ago", s/60)
	case s < 86400:
		return fmt.Sprintf("%d h ago", s/3600)
	}
	return fmt.Sprintf("%d d ago", s/86400)
}

func (r *runner) accessEnable(ctx context.Context, address string, port uint, allow bool) error {
	if port > 65535 {
		return &usageError{fmt.Sprintf("bad port %d", port)}
	}
	ra, err := r.remoteAccess(ctx)
	if err != nil {
		return err
	}
	var picked tsAddr
	isTS := false
	if address == "" {
		if allow {
			return &usageError{"--allow-non-tailscale needs --address"}
		}
		a, ok := pickTailscale(ra)
		if !ok {
			return errors.New("no Tailscale address on this machine, so remote access stays off.\n" + tailscaleHint +
				"\nFor another VPN you trust: aven access enable --address <its address> --allow-non-tailscale")
		}
		picked, isTS, address = a, true, a.addr
	} else {
		picked, isTS = findTailscale(ra, address)
		if !isTS && !allow {
			return fmt.Errorf("%s is not a Tailscale address. Remote access serves plain HTTP, which only Tailscale encrypts here; pass --allow-non-tailscale to use it anyway (another VPN you trust)", address)
		}
	}
	if !isTS {
		fmt.Fprintf(r.env.Stderr, "Warning: %s is not a Tailscale address. Remote access serves plain HTTP: pages, pairing codes and device tokens cross that network unencrypted.\n", address)
	}
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetRemoteAccess{SetRemoteAccess: &avenv1.SetRemoteAccessRequest{
		Enabled: true, BindAddress: address, Port: uint32(port), AllowNonTailscale: allow && !isTS, Actor: r.actor(),
	}}})
	if err != nil {
		return err
	}
	ra = f.GetRemoteAccess()
	err = r.print(ra, func(w io.Writer) {
		if e := ra.GetError(); e != "" {
			fmt.Fprintf(w, "Remote access is on at %s port %d but not listening: %s\n", ra.GetBindAddress(), ra.GetPort(), e)
			return
		}
		fmt.Fprintf(w, "Remote access on: %s\n", strings.Join(ra.GetUrls(), " "))
		if picked.userspace {
			fmt.Fprintf(w, "tailscaled runs in userspace-networking mode: Aven listens on loopback port %d, where tailscaled delivers connections to %s.\n", ra.GetPort(), address)
		}
		fmt.Fprintln(w, "Pair a phone: aven access pair")
	})
	if err == nil && ra.GetWebClientMissing() {
		fmt.Fprintln(r.env.Stderr, webClientHint)
	}
	return err
}

func (r *runner) accessDisable(ctx context.Context) error {
	ra, err := r.remoteAccess(ctx)
	if err != nil {
		return err
	}
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetRemoteAccess{SetRemoteAccess: &avenv1.SetRemoteAccessRequest{
		Enabled: false, BindAddress: ra.GetBindAddress(), Port: ra.GetPort(), AllowNonTailscale: ra.GetAllowNonTailscale(), Actor: r.actor(),
	}}})
	if err != nil {
		return err
	}
	ra = f.GetRemoteAccess()
	return r.print(ra, func(w io.Writer) {
		fmt.Fprintln(w, "Remote access off. Paired devices stay paired; `aven access enable` lets them back in.")
	})
}

// formatCode is the app's "ABCD-EFGH" for an 8-character code.
func formatCode(code string) string {
	if len(code) == 8 {
		return code[:4] + "-" + code[4:]
	}
	return code
}

// pairJSON is pair's --json answer.
type pairJSON struct {
	Pairing json.RawMessage `json:"pairing"`
	Device  json.RawMessage `json:"device"`
}

// accessPair makes an offer, shows it and waits for a device to pair
// (a device_paired event), for the offer to expire (exit 2) or Ctrl+C
// (the offer is withdrawn; exit 130). With --json the offer goes to
// stderr, and stdout gets {pairing, device} once a device paired.
func (r *runner) accessPair(ctx context.Context, name string) (int, error) {
	ctx, stop := signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)
	defer stop()
	// Watch first, on a connection of its own, so the event cannot be
	// missed.
	ev, err := dial(ctx, r.env.Socket)
	if err != nil {
		return 1, err
	}
	defer ev.close()
	wid, err := ev.send(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchEvents{WatchEvents: &avenv1.WatchEventsRequest{}}})
	if err != nil {
		return 1, err
	}
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreatePairing{CreatePairing: &avenv1.CreatePairingRequest{DeviceNameHint: name, Actor: r.actor()}}})
	if err != nil {
		return 1, err
	}
	p := f.GetPairing()
	out := r.env.Stdout
	if r.json {
		out = r.env.Stderr
	}
	if ra, err := r.remoteAccess(ctx); err == nil && ra.GetWebClientMissing() {
		fmt.Fprintf(r.env.Stderr, "%s\n\n", webClientHint)
	}
	expires := time.UnixMilli(p.GetExpiresAtUnixMs())
	fmt.Fprintf(out, "Open on your phone (it must be on your tailnet):\n  %s\n", p.GetUrl())
	page, _, _ := strings.Cut(p.GetUrl(), "#")
	fmt.Fprintf(out, "Or open %s and enter the code: %s\n\n", page, formatCode(p.GetCode()))
	if q, err := renderQR(p.GetUrl(), r.env.StdoutTTY && os.Getenv("NO_COLOR") == ""); err == nil {
		fmt.Fprint(out, q)
		fmt.Fprintln(out)
	}

	type event struct {
		d   *avenv1.Device
		err error
	}
	events := make(chan event, 1)
	go func() {
		for {
			f, err := ev.next(ctx, wid)
			if err != nil {
				events <- event{err: err}
				return
			}
			if d := f.GetEvent().GetDevicePaired(); d != nil {
				events <- event{d: d}
				return
			}
		}
	}()
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	expiry := time.NewTimer(time.Until(expires))
	defer expiry.Stop()
	live := r.env.StdoutTTY && !r.json
	countdown := func() {
		left := max(0, time.Until(expires).Round(time.Second))
		line := fmt.Sprintf("Waiting for a device to pair. The offer expires in %d:%02d. Ctrl+C cancels.", int(left.Minutes()), int(left.Seconds())%60)
		if live {
			fmt.Fprint(out, "\r\x1b[K"+line)
		} else {
			fmt.Fprintln(out, line)
		}
	}
	countdown()
	endLine := func() {
		if live {
			fmt.Fprint(out, "\r\x1b[K")
		}
	}
	for {
		select {
		case <-tick.C:
			if live {
				countdown()
			}
		case <-expiry.C:
			endLine()
			return exitTimeout, errors.New("the pairing offer expired; run `aven access pair` again")
		case e := <-events:
			endLine()
			if e.err != nil {
				if ctx.Err() != nil {
					return r.cancelPairing(p.GetCode())
				}
				return 1, fmt.Errorf("lost the daemon while waiting: %w", e.err)
			}
			d := e.d
			if r.json {
				pj, _ := protojson.Marshal(p)
				dj, _ := protojson.Marshal(d)
				b, err := jsonStd(pairJSON{Pairing: pj, Device: dj})
				if err != nil {
					return 1, err
				}
				fmt.Fprintln(r.env.Stdout, string(b))
				return 0, nil
			}
			fmt.Fprintf(out, "Paired %s (%s)\n", oneLine(d.GetName()), d.GetId())
			return 0, nil
		case <-ctx.Done():
			endLine()
			return r.cancelPairing(p.GetCode())
		}
	}
}

// cancelPairing withdraws the offer after Ctrl+C.
func (r *runner) cancelPairing(code string) (int, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	c, err := dial(ctx, r.env.Socket)
	if err == nil {
		defer c.close()
		_, err = c.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CancelPairing{CancelPairing: &avenv1.CancelPairingRequest{Code: code}}})
	}
	if err != nil {
		return exitInterrupted, fmt.Errorf("cancelled, but could not withdraw the offer (it expires by itself): %w", err)
	}
	fmt.Fprintln(r.env.Stderr, "Cancelled: the pairing code no longer works.")
	return exitInterrupted, nil
}

// matchDevice finds a device by id, else by name (case ignored), which
// must be unique.
func matchDevice(ds []*avenv1.Device, sel string) (*avenv1.Device, error) {
	for _, d := range ds {
		if d.GetId() == sel {
			return d, nil
		}
	}
	var found []*avenv1.Device
	for _, d := range ds {
		if strings.EqualFold(strings.TrimSpace(d.GetName()), strings.TrimSpace(sel)) {
			found = append(found, d)
		}
	}
	switch len(found) {
	case 1:
		return found[0], nil
	case 0:
		return nil, fmt.Errorf("no paired device %q (see `aven access devices`)", sel)
	}
	return nil, fmt.Errorf("%d devices are named %q; name one by its id (see `aven access devices`)", len(found), sel)
}

func (r *runner) accessRevoke(ctx context.Context, sel string, yes bool) error {
	ds, err := r.devices(ctx)
	if err != nil {
		return err
	}
	d, err := matchDevice(ds, sel)
	if err != nil {
		return err
	}
	if !yes {
		fmt.Fprintf(r.env.Stderr, "Revoke %s (%s)? It is disconnected at once and must pair again. [y/N] ", oneLine(d.GetName()), d.GetId())
		in := r.env.Stdin
		if in == nil {
			in = strings.NewReader("")
		}
		line, _ := bufio.NewReader(in).ReadString('\n')
		if a := strings.ToLower(strings.TrimSpace(line)); a != "y" && a != "yes" {
			return errors.New("not revoked")
		}
	}
	if _, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_RevokeDevice{RevokeDevice: &avenv1.RevokeDeviceRequest{DeviceId: d.GetId(), Actor: r.actor()}}}); err != nil {
		return err
	}
	return r.print(d, func(w io.Writer) { fmt.Fprintf(w, "Revoked %s (%s)\n", oneLine(d.GetName()), d.GetId()) })
}

// renderQR draws text as a QR code with half blocks, two modules a line
// and a two-module quiet zone. color: black on white with ANSI colors,
// which scans on dark and light terminal themes alike; else dark modules
// are drawn as blocks (for a light background).
func renderQR(text string, color bool) (string, error) {
	code, err := qr.Encode(text, qr.M)
	if err != nil {
		return "", err
	}
	const quiet = 2
	var b strings.Builder
	lo, hi := -quiet, code.Size+quiet
	for y := lo; y < hi; y += 2 {
		for x := lo; x < hi; x++ {
			top, bottom := code.Black(x, y), y+1 < hi && code.Black(x, y+1)
			if color {
				// ▀: foreground is the top module, background the bottom.
				fg, bg := 97, 107
				if top {
					fg = 30
				}
				if bottom {
					bg = 40
				}
				fmt.Fprintf(&b, "\x1b[%d;%dm▀", fg, bg)
				continue
			}
			switch {
			case top && bottom:
				b.WriteString("█")
			case top:
				b.WriteString("▀")
			case bottom:
				b.WriteString("▄")
			default:
				b.WriteString(" ")
			}
		}
		if color {
			b.WriteString("\x1b[0m")
		}
		b.WriteString("\n")
	}
	return b.String(), nil
}

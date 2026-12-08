package access

// Spike: a tailcat link. When enabled, avend also serves the access
// handler (pairing, RPC WebSocket, web client) on port 80 of a tailcat
// address: a WireGuard peer reached over Tailscale's DERP relays and
// direct UDP, without a Tailscale account, root or system network
// changes. The VPN listener is unaffected.
//
// Security model:
//   - The stable address (server key + pre-shared key) is saved under
//     $AVEN_HOME/tailcat/server.json (0600) and handed out only on the
//     local socket and to a device that has just paired.
//   - The tunnel admits only allowlisted client keys: the keys of paired
//     devices (access_devices.tailcat_key). Unknown keys get no answer.
//   - A new device pairs over a one-time tailcat address made for that
//     pairing offer (fresh key, fresh pre-shared key) that serves the web
//     client and /api/pair only. Its key is read from the tunnel, not from
//     the request, and joins the allowlist when pairing succeeds.
//   - On the stable address, RPC needs the device token AND the tunnel key
//     the device paired with. Revoke removes the key and disconnects it.
//   - Addresses and keys are never logged.

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"time"

	"github.com/tailscale/tailcat"
	"tailscale.com/tailcfg"
	"tailscale.com/types/key"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// tailcatPort is the port the access handler listens on inside the tunnel.
const tailcatPort = 80

// TailcatOptions configures the tailcat link.
type TailcatOptions struct {
	// Dir keeps the server key (server.json). Required to enable it.
	Dir string
	// Region, if set, is the DERP region to use (tests, self-hosted
	// derper). Otherwise DERPMapURL's (or tailcat.dev's) nearest region
	// is picked on first start and saved.
	Region *tailcfg.DERPRegion
	// DERPMapURL overrides tailcat.DefaultDERPMapURL.
	DERPMapURL string
	// Verbose passes tailcat's own log lines (redacted) to Log at debug.
	Verbose bool
}

// tcState is the tailcat link's live state; guarded by Service.mu.
type tcState struct {
	enabled bool
	srv     *tailcat.Server
	hs      *http.Server
	addr    tailcat.Addr
	err     string
	allow   tailcat.KeySet
	// pairing servers by pairing code
	pairSrvs map[string]*tailcat.Server
	starting bool
}

// savedKey is server.json.
type savedKey struct {
	NodePrivate  key.NodePrivate      `json:"node_private"`
	PresharedKey tailcat.PresharedKey `json:"preshared_key"`
	// RegionID is the DERP region picked on first start, so the address
	// stays the same across restarts. 0 with a custom Region.
	RegionID int `json:"region_id,omitempty"`
}

func (s *Service) tcKeyPath() string { return filepath.Join(s.opts.Tailcat.Dir, "server.json") }

// loadOrCreateKey reads server.json or writes a new one (0600).
func (s *Service) loadOrCreateKey() (*savedKey, error) {
	p := s.tcKeyPath()
	b, err := os.ReadFile(p)
	if err == nil {
		var k savedKey
		if err := json.Unmarshal(b, &k); err != nil {
			return nil, fmt.Errorf("read tailcat key: %w", err)
		}
		if k.NodePrivate.IsZero() || k.PresharedKey.IsZero() {
			return nil, errors.New("read tailcat key: incomplete key file")
		}
		return &k, nil
	}
	if !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	k := &savedKey{NodePrivate: key.NewNode(), PresharedKey: tailcat.NewPresharedKey()}
	return k, s.saveKey(k)
}

func (s *Service) saveKey(k *savedKey) error {
	if err := os.MkdirAll(s.opts.Tailcat.Dir, 0o700); err != nil {
		return err
	}
	b, err := json.Marshal(k)
	if err != nil {
		return err
	}
	tmp := s.tcKeyPath() + ".tmp"
	if err := os.WriteFile(tmp, b, 0o600); err != nil {
		return err
	}
	return os.Rename(tmp, s.tcKeyPath())
}

// redact hides tailcat addresses and keys in tailcat's log lines.
var redact = regexp.MustCompile(`\btc[A-Za-z0-9_-]{40,}|(node|disco|priv|privkey|nlpub|mkey)key:[0-9a-f]{16,}|\b[dn]:[0-9a-f]{16}\b|\[[A-Za-z0-9+/]{5}\]`)

func (s *Service) tcLogf(prefix string) func(string, ...any) {
	if !s.opts.Tailcat.Verbose {
		return func(string, ...any) {}
	}
	return func(format string, args ...any) {
		s.log.Debug(prefix + redact.ReplaceAllString(fmt.Sprintf(format, args...), "[redacted]"))
	}
}

// newTailcatServer configures a server with Aven's relay settings.
func (s *Service) newTailcatServer(name string) *tailcat.Server {
	return &tailcat.Server{
		Logf:       s.tcLogf(name + ": "),
		Region:     s.opts.Tailcat.Region,
		DERPMapURL: s.opts.Tailcat.DERPMapURL,
		// Only the access port; nothing else answers inside the tunnel.
		OnTCP: func(uint16) func(net.Conn) { return nil },
	}
}

// loadTailcatSettings reads the setting and the paired devices' keys.
func (s *Service) loadTailcatSettings(ctx context.Context) error {
	err := s.db.QueryRowContext(ctx, `SELECT enabled FROM access_tailcat WHERE id = 1`).Scan(&s.tc.enabled)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT tailcat_key FROM access_devices WHERE tailcat_key != ''`)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var text string
		if err := rows.Scan(&text); err != nil {
			return err
		}
		var k key.NodePublic
		if err := k.UnmarshalText([]byte(text)); err != nil {
			s.log.Warn("skipping a device's unreadable tailcat key")
			continue
		}
		s.tc.allow.Add(k)
	}
	return rows.Err()
}

// startTailcat brings the stable listener up; it does network work
// (DERP map, region pick) so callers run it off the request path.
func (s *Service) startTailcat() {
	s.mu.Lock()
	if !s.tc.enabled || s.tc.srv != nil || s.tc.starting || s.closed {
		s.mu.Unlock()
		return
	}
	s.tc.starting = true
	s.mu.Unlock()

	srv, hs, addr, err := s.listenTailcat()

	s.mu.Lock()
	s.tc.starting = false
	if err == nil && (!s.tc.enabled || s.closed) {
		// Turned off (or closing) while starting.
		s.mu.Unlock()
		hs.Close()
		srv.Close()
		return
	}
	if err != nil {
		s.tc.err = err.Error()
		s.mu.Unlock()
		s.log.Warn("tailcat link not listening", "err", err)
		return
	}
	s.tc.srv, s.tc.hs, s.tc.addr, s.tc.err = srv, hs, addr, ""
	s.mu.Unlock()
	s.log.Info("tailcat link listening")
}

func (s *Service) listenTailcat() (*tailcat.Server, *http.Server, tailcat.Addr, error) {
	if s.opts.Tailcat.Dir == "" {
		return nil, nil, "", errors.New("no directory for the tailcat key")
	}
	k, err := s.loadOrCreateKey()
	if err != nil {
		return nil, nil, "", err
	}
	srv := s.newTailcatServer("tailcat")
	srv.Key = k.NodePrivate
	srv.PresharedKey = k.PresharedKey
	srv.AllowClient = s.tc.allow.Contains
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if srv.Region == nil {
		if k.RegionID == 0 {
			// Pick the nearest region once and keep it, so the address
			// survives restarts (like `tailcat genkey --fixed-region`).
			var opts []any
			if s.opts.Tailcat.DERPMapURL != "" {
				opts = append(opts, tailcat.DERPMapURL(s.opts.Tailcat.DERPMapURL))
			}
			dm, err := tailcat.FetchDERPMap(ctx, opts...)
			if err != nil {
				return nil, nil, "", fmt.Errorf("fetch DERP map: %w", err)
			}
			id, err := tailcat.PickBestRegion(ctx, dm)
			if err != nil {
				return nil, nil, "", fmt.Errorf("pick DERP region: %w", err)
			}
			k.RegionID = int(id)
			if err := s.saveKey(k); err != nil {
				return nil, nil, "", err
			}
		}
		srv.RegionID = tailcfg.DERPRegionID(k.RegionID)
	}
	ln, err := srv.Listen(ctx, "tcp", fmt.Sprintf(":%d", tailcatPort))
	if err != nil {
		srv.Close()
		return nil, nil, "", fmt.Errorf("start tailcat: %w", err)
	}
	addr := srv.TailcatAddr()
	ep := &endpoint{
		sameOrigin: tunnelSameOrigin,
		peerKey:    func(r *http.Request) (key.NodePublic, bool) { return srv.PeerKey(remoteAddr(r)) },
	}
	hs := &http.Server{Handler: s.handlerFor(ep), ReadHeaderTimeout: 10 * time.Second}
	go hs.Serve(ln)
	return srv, hs, addr, nil
}

func (s *Service) stopTailcatLocked() []func() {
	var closers []func()
	if s.tc.hs != nil {
		hs, srv := s.tc.hs, s.tc.srv
		closers = append(closers, func() { hs.Close(); srv.Close() })
	}
	for code, ps := range s.tc.pairSrvs {
		closers = append(closers, func() { ps.Close() })
		delete(s.tc.pairSrvs, code)
		delete(s.pairings, code)
	}
	s.tc.srv, s.tc.hs, s.tc.addr = nil, nil, ""
	return closers
}

// TailcatAccess reports the setting and live state. The address is
// included: callers are local-socket only.
func (s *Service) TailcatAccess() *avenv1.TailcatAccess {
	s.mu.Lock()
	defer s.mu.Unlock()
	return &avenv1.TailcatAccess{Enabled: s.tc.enabled, Listening: s.tc.srv != nil, Address: string(s.tc.addr), Error: s.tc.err}
}

// SetTailcatAccess stores the setting and starts or stops the link.
// Starting is asynchronous; poll TailcatAccess for the address.
func (s *Service) SetTailcatAccess(ctx context.Context, enabled bool) (*avenv1.TailcatAccess, error) {
	if enabled && s.opts.Tailcat.Dir == "" {
		return nil, rpc.InvalidArgument("tailcat link is not available in this build")
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO access_tailcat(id, enabled) VALUES(1, ?)
		ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled`, enabled)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.tc.enabled = enabled
	s.tc.err = ""
	var closers []func()
	if !enabled {
		closers = s.stopTailcatLocked()
	}
	s.mu.Unlock()
	for _, c := range closers {
		c()
	}
	if enabled {
		go s.startTailcat()
	}
	return s.TailcatAccess(), nil
}

// createTailcatPairing starts a one-time pairing server for p and
// returns its address. s.mu must not be held.
func (s *Service) createTailcatPairing(p *pairing) (tailcat.Addr, error) {
	s.mu.Lock()
	running := s.tc.srv != nil
	s.mu.Unlock()
	if !running {
		return "", rpc.InvalidArgument("the tailcat link is not listening")
	}
	ps := s.newTailcatServer("tailcat-pair")
	// Fresh key and pre-shared key (the zero values): the address is dead
	// once this server closes. It admits any key, but serves pairing only,
	// and only until the offer is used or expires.
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	ln, err := ps.Listen(ctx, "tcp", fmt.Sprintf(":%d", tailcatPort))
	if err != nil {
		ps.Close()
		return "", fmt.Errorf("start tailcat pairing: %w", err)
	}
	ep := &endpoint{
		sameOrigin: tunnelSameOrigin,
		peerKey:    func(r *http.Request) (key.NodePublic, bool) { return ps.PeerKey(remoteAddr(r)) },
		pairOnly:   true,
		pairing:    p,
	}
	hs := &http.Server{Handler: s.handlerFor(ep), ReadHeaderTimeout: 10 * time.Second}
	go hs.Serve(ln)
	s.mu.Lock()
	if s.tc.pairSrvs == nil {
		s.tc.pairSrvs = map[string]*tailcat.Server{}
	}
	s.tc.pairSrvs[p.code] = ps
	s.mu.Unlock()
	time.AfterFunc(time.Until(p.expires), func() { s.endTailcatPairing(p.code) })
	return ps.TailcatAddr(), nil
}

// endTailcatPairing closes the pairing server for code, if still open.
func (s *Service) endTailcatPairing(code string) {
	s.mu.Lock()
	ps := s.tc.pairSrvs[code]
	delete(s.tc.pairSrvs, code)
	s.mu.Unlock()
	if ps != nil {
		ps.Close()
	}
}

// bindTailcatKey ties a newly paired device to its tunnel key and admits
// that key on the stable address.
func (s *Service) bindTailcatKey(ctx context.Context, deviceID string, k key.NodePublic) error {
	text, err := k.MarshalText()
	if err != nil {
		return err
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE access_devices SET tailcat_key = ? WHERE id = ?`, string(text), deviceID); err != nil {
		return err
	}
	s.tc.allow.Add(k)
	return nil
}

// forgetTailcatKey removes a revoked device's key and drops its tunnel.
func (s *Service) forgetTailcatKey(text string) {
	if text == "" {
		return
	}
	var k key.NodePublic
	if k.UnmarshalText([]byte(text)) != nil {
		return
	}
	// Reject first, then disconnect, so it cannot reconnect in between.
	// The device's RPC connections are already closed (and its token is
	// gone); the delay lets their close frames reach the device, which
	// otherwise sees a stalled connection instead of a closed one.
	s.tc.allow.Remove(k)
	s.mu.Lock()
	srv := s.tc.srv
	s.mu.Unlock()
	if srv != nil {
		time.AfterFunc(2*time.Second, func() { srv.DisconnectClient(k) })
	}
}

// deviceTailcatKey returns the device's bound tunnel key ("" if none).
func (s *Service) deviceTailcatKey(ctx context.Context, id string) (string, error) {
	var text string
	err := s.db.QueryRowContext(ctx, `SELECT tailcat_key FROM access_devices WHERE id = ?`, id).Scan(&text)
	return text, err
}

// tunnelSameOrigin: through a tunnel the browser talks to a local
// forwarder (tailcat forward, http://127.0.0.1:<any port>), so there is
// no fixed origin. A browser's Origin must then name the very host:port
// it connected to, and that must be loopback: this refuses other sites
// (Origin differs) and DNS rebinding (Host is not loopback). Requests
// without Origin (native apps) pass; they still need token and key.
func tunnelSameOrigin(r *http.Request) bool {
	o := r.Header.Get("Origin")
	if o == "" {
		return true
	}
	if o != "http://"+r.Host {
		return false
	}
	host, _, err := net.SplitHostPort(r.Host)
	if err != nil {
		host = r.Host
	}
	if host == "localhost" {
		return true
	}
	ip := net.ParseIP(host)
	return ip != nil && ip.IsLoopback()
}

func remoteAddr(r *http.Request) net.Addr {
	a, err := net.ResolveTCPAddr("tcp", r.RemoteAddr)
	if err != nil {
		return nil
	}
	return a
}

// Package access lets the web and mobile companions reach the host
// daemon over Tailscale. When enabled it listens on one chosen interface
// address (never 0.0.0.0), serves the web client there, and serves the RPC
// WebSocket to paired devices only.
//
// The listener speaks plain HTTP: Tailscale encrypts the traffic, any
// other network does not. So the address must be a Tailscale one unless
// the user turns on allow_non_tailscale (for another VPN they trust).
//
// Devices pair with a one-time code or URL made by create_pairing; each
// gets a random token, of which only a sha256 is stored. The settings and
// pairing calls are accepted on the local socket only.
package access

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"net/netip"
	"os/exec"
	"strconv"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// DefaultPort is used when set_remote_access leaves port 0.
const DefaultPort = 7420

// Options configures the service.
type Options struct {
	// WebDir holds the built web client (apps/web). Empty or missing:
	// the listener serves RPC and pairing only.
	WebDir string
	// WebFallback is served when WebDir has no index.html (each request
	// looks): ~/.aven/web, where a web client can be put by hand.
	WebFallback string
	// AllowLoopback offers loopback addresses as bind addresses. For
	// tests only; production never binds loopback.
	AllowLoopback bool
	// PollInterval: how often to re-check interfaces. Default 10s.
	PollInterval time.Duration
	// PairingTTL: how long a pairing offer is valid. Default 5 minutes.
	PairingTTL time.Duration
	// PairAttemptsPerMinute per client address. Default 5.
	PairAttemptsPerMinute int
	// Preview serves rendered HTML files to the devices that opened them
	// (files.Service.ServePreview), at /preview/<token>/. The token is the
	// credential: a page's own requests carry no cookie.
	Preview func(w http.ResponseWriter, r *http.Request, paired func(deviceID string) bool)
	Log     *slog.Logger

	// Fake replaces the system's interfaces and `tailscale ip`, for
	// tests in other packages. Production leaves it nil.
	Fake *FakeNetwork

	// interfaces replaces the system's interface list in tests.
	interfaces func() ([]rawInterface, error)
	// tailscaleIP replaces running `tailscale ip` in tests. With
	// interfaces set and this nil, there is no Tailscale CLI.
	tailscaleIP func(ctx context.Context) ([]byte, error)
	// tailscaleStatus and routeGet replace `tailscale status --json` and
	// the OS's route lookup in tests. With interfaces set and
	// tailscaleStatus nil, there is no Tailscale CLI.
	tailscaleStatus func(ctx context.Context) ([]byte, error)
	routeGet        func(ctx context.Context, ip netip.Addr) ([]byte, error)
	// routeGOOS: whose route output routeGet gives; default runtime.GOOS.
	routeGOOS string
}

var schema = []string{
	`CREATE TABLE access_settings (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		enabled INTEGER NOT NULL,
		bind_address TEXT NOT NULL,
		port INTEGER NOT NULL
	)`,
	// token_sha256: hex sha256 of the device token; the token itself is
	// never stored.
	`CREATE TABLE access_devices (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		token_sha256 TEXT NOT NULL UNIQUE,
		paired_at INTEGER NOT NULL,
		last_seen INTEGER NOT NULL DEFAULT 0,
		last_address TEXT NOT NULL DEFAULT ''
	)`,
	// -1: not decided yet, for settings stored before the column existed;
	// New decides from the stored address (see migrateAllow).
	`ALTER TABLE access_settings ADD COLUMN allow_non_tailscale INTEGER NOT NULL DEFAULT -1`,
}

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	bus  *events.Bus
	srv  *rpc.Server
	opts Options
	log  *slog.Logger

	gzips gzipCache // web client files compressed on the fly

	// interfaces lists candidate interfaces; tests replace it.
	interfaces func() ([]rawInterface, error)
	// tailscale: the addresses the local Tailscale reports.
	tailscale *tailscaleIPs
	// routes finds tailnet peers whose replies go through another VPN.
	routes *routeCheck

	stop     context.CancelFunc
	loopDone chan struct{}
	kick     chan struct{} // cap 1: reconcile now

	// reconcileMu serializes reconcile: the poll loop and SetRemoteAccess
	// both call it, and each pass acts on a snapshot of the settings. Two
	// passes at once let one taken before an enable store nil over the
	// listener the other just opened, leaking it on the port.
	reconcileMu sync.Mutex
	closed      bool // under reconcileMu: Close ran, never listen again

	mu       sync.Mutex
	settings settings
	lis      *listener // nil when not listening
	lisErr   string
	pairings map[string]*pairing        // by code
	conns    map[string]map[*int]func() // device id -> open connections' closers
	attempts map[string][]time.Time     // pairing attempts by client IP
}

type settings struct {
	enabled bool
	bind    string
	port    int
	// allowNonTS lets bind be an address that is not Tailscale's.
	allowNonTS bool
}

// New loads the settings, starts listening if enabled, and keeps
// re-checking the interfaces. srv serves paired devices' connections.
func New(ctx context.Context, db *store.DB, bus *events.Bus, srv *rpc.Server, opts Options) (*Service, error) {
	if err := db.Migrate(ctx, "access", schema); err != nil {
		return nil, err
	}
	if opts.PollInterval <= 0 {
		opts.PollInterval = 10 * time.Second
	}
	if opts.PairingTTL <= 0 {
		opts.PairingTTL = 5 * time.Minute
	}
	if opts.PairAttemptsPerMinute <= 0 {
		opts.PairAttemptsPerMinute = 5
	}
	log := opts.Log
	if log == nil {
		log = slog.New(slog.DiscardHandler)
	}
	if opts.Fake != nil && opts.interfaces == nil {
		opts.interfaces, opts.tailscaleIP = opts.Fake.funcs()
	}
	ifaces := opts.interfaces
	tsIP, tsStatus := opts.tailscaleIP, opts.tailscaleStatus
	noCLI := func(context.Context) ([]byte, error) { return nil, exec.ErrNotFound }
	if ifaces == nil {
		ifaces = systemInterfaces
	} else {
		if tsIP == nil {
			tsIP = noCLI
		}
		if tsStatus == nil {
			tsStatus = noCLI
		}
	}
	routes := newRouteCheck(tsStatus, opts.routeGet)
	if opts.routeGOOS != "" {
		routes.goos = opts.routeGOOS
	}
	s := &Service{
		db: db, bus: bus, srv: srv, opts: opts, log: log,
		interfaces: ifaces,
		tailscale:  newTailscaleIPs(tsIP),
		routes:     routes,
		loopDone:   make(chan struct{}),
		kick:       make(chan struct{}, 1),
		pairings:   map[string]*pairing{},
		conns:      map[string]map[*int]func(){},
		attempts:   map[string][]time.Time{},
	}
	var allow int
	err := db.QueryRowContext(ctx, `SELECT enabled, bind_address, port, allow_non_tailscale FROM access_settings WHERE id = 1`).
		Scan(&s.settings.enabled, &s.settings.bind, &s.settings.port, &allow)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	s.settings.allowNonTS = allow == 1
	if err == nil && allow < 0 {
		if err := s.migrateAllow(ctx); err != nil {
			return nil, err
		}
	}
	loopCtx, stop := context.WithCancel(context.Background())
	s.stop = stop
	s.reconcile()
	go s.loop(loopCtx)
	return s, nil
}

// migrateAllow decides allow_non_tailscale for settings stored before it
// existed: remote access already on at a non-Tailscale address keeps
// working (allowed); everything else starts with it off. An address in the
// ranges that daemon took for Tailscale's was picked as a Tailscale one,
// so it gets no opt-in: if it is WARP's or a carrier's 100.64.0.0/10
// address, the listener stays shut and the status says why.
func (s *Service) migrateAllow(ctx context.Context) error {
	st := s.settings
	if st.enabled && st.bind != "" {
		ifs, err := s.Interfaces()
		if err != nil {
			ifs = nil // decide by address range alone
		}
		s.settings.allowNonTS = !inTailscaleRanges(st.bind) && !isTailscaleBind(ifs, st.bind)
	}
	_, err := s.db.ExecContext(ctx, `UPDATE access_settings SET allow_non_tailscale = ? WHERE id = 1`, s.settings.allowNonTS)
	if err == nil && s.settings.allowNonTS {
		s.log.Warn("remote access: kept a non-Tailscale address from before; traffic there is unencrypted", "bind", st.bind)
	}
	return err
}

// notTailscaleError is what set_remote_access and the status say about a
// non-Tailscale address while allow_non_tailscale is off.
func notTailscaleError(bind string) string {
	return fmt.Sprintf("%s is not a Tailscale address; turn on 'Allow a non-Tailscale address' to use it", bind)
}

// Close stops listening and ends every device connection.
func (s *Service) Close() {
	s.stop()
	<-s.loopDone
	s.reconcileMu.Lock()
	defer s.reconcileMu.Unlock()
	s.closed = true
	s.mu.Lock()
	l := s.lis
	s.lis = nil
	for _, cs := range s.conns {
		for _, closeConn := range cs {
			closeConn()
		}
	}
	s.mu.Unlock()
	if l != nil {
		l.close()
	}
}

// loop re-checks interfaces so a VPN that comes up later is picked up.
func (s *Service) loop(ctx context.Context) {
	defer close(s.loopDone)
	t := time.NewTicker(s.opts.PollInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		case <-s.kick:
		}
		s.reconcile()
	}
}

// Interfaces lists the addresses a listener may bind.
func (s *Service) Interfaces() ([]*avenv1.NetworkInterface, error) {
	raw, err := s.interfaces()
	if err != nil {
		return nil, err
	}
	known := s.tailscale.get()
	ifs := filterInterfaces(raw, s.opts.AllowLoopback, known)
	return append(ifs, userspaceInterfaces(raw, known)...), nil
}

// reconcile makes the listener match the settings and the interfaces.
func (s *Service) reconcile() {
	s.reconcileMu.Lock()
	defer s.reconcileMu.Unlock()
	if s.closed {
		return
	}
	s.mu.Lock()
	want := s.settings
	cur := s.lis
	s.mu.Unlock()

	addr := ""
	if want.enabled {
		addr = net.JoinHostPort(want.bind, strconv.Itoa(want.port))
	}
	if cur != nil && cur.key == addr {
		if ifs, err := s.Interfaces(); err == nil && hasAddress(ifs, want.bind) && (want.allowNonTS || isTailscaleBind(ifs, want.bind)) &&
			cur.userspace == isUserspaceBind(ifs, want.bind) {
			return // still fine
		}
	}
	if cur != nil {
		cur.close()
		// Shutdown leaves hijacked WebSockets open, so end every device
		// connection here: they were all accepted on cur, the only
		// listener, and each registers before its upgrade.
		s.mu.Lock()
		if s.lis == cur {
			s.lis = nil
		}
		var closers []func()
		for _, cs := range s.conns {
			for _, closeConn := range cs {
				closers = append(closers, closeConn)
			}
		}
		s.mu.Unlock()
		for _, closeConn := range closers {
			closeConn()
		}
	}
	errText := ""
	var next *listener
	if want.enabled {
		ifs, err := s.Interfaces()
		switch {
		case err != nil:
			errText = err.Error()
		case !hasAddress(ifs, want.bind):
			errText = fmt.Sprintf("%s is not an address of this machine right now (is the VPN up?); retrying every %s", want.bind, s.opts.PollInterval)
		case !want.allowNonTS && !isTailscaleBind(ifs, want.bind):
			// Plain HTTP off Tailscale: not without the user's opt-in.
			errText = notTailscaleError(want.bind)
		case isUserspaceBind(ifs, want.bind):
			// tailscaled (userspace networking) delivers connections for
			// its address to loopback: listen there, serve as the address.
			next, err = s.listen(net.JoinHostPort(loopbackFor(want.bind), strconv.Itoa(want.port)), addr)
			if next != nil {
				next.userspace = true
			}
			if err != nil {
				errText = err.Error()
			}
		default:
			next, err = s.listen(addr, addr)
			if err != nil {
				errText = err.Error()
			}
		}
	}
	s.mu.Lock()
	s.lis, s.lisErr = next, errText
	s.mu.Unlock()
	if errText != "" {
		s.log.Warn("remote access not listening", "err", errText)
	}
}

// listener is the HTTP server on one bind address.
type listener struct {
	key    string // the wanted bind host:port
	addr   string // host:port listened on (loopback when userspace)
	origin string // http://key
	hs     *http.Server
	// userspace: listening on loopback for tailscaled's userspace
	// networking, which delivers the Tailscale address's connections there.
	userspace bool
}

func (l *listener) close() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if l.hs.Shutdown(ctx) != nil {
		l.hs.Close()
	}
}

// listen listens on addr and serves as key (the bind address and port the
// settings ask for, which differs from addr for userspace networking).
func (s *Service) listen(addr, key string) (*listener, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("listen on %s: %w", addr, err)
	}
	origin := ln.Addr().String()
	if addr != key {
		origin = key
	}
	l := &listener{key: key, addr: ln.Addr().String(), origin: "http://" + origin}
	l.hs = &http.Server{Handler: s.handler(l.origin), ReadHeaderTimeout: 10 * time.Second}
	go l.hs.Serve(ln)
	return l, nil
}

// Register serves the remote access calls (local socket only) on srv.
func (s *Service) Register(srv *rpc.Server) {
	srv.MarkLocalOnly("get_remote_access", "set_remote_access", "create_pairing", "cancel_pairing", "list_devices", "revoke_device")
	local := func(h rpc.UnaryFunc) rpc.UnaryFunc {
		return func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
			if !rpc.IsLocal(ctx) {
				return nil, rpc.InvalidArgument("local only")
			}
			return h(ctx, f)
		}
	}
	srv.Unary("get_remote_access", local(func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		ra, err := s.remoteAccess(ctx, f.GetGetRemoteAccess().GetRecheckRoutes())
		return remoteAccessFrame(ra), err
	}))
	srv.Unary("set_remote_access", local(func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetSetRemoteAccess()
		ra, err := s.SetRemoteAccess(ctx, req)
		s.logAction("remote access settings", req.GetActor(), err,
			"enabled", req.GetEnabled(), "bind", req.GetBindAddress(), "port", req.GetPort(), "allow_non_tailscale", req.GetAllowNonTailscale())
		return remoteAccessFrame(ra), err
	}))
	srv.Unary("create_pairing", local(func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetCreatePairing()
		p, err := s.CreatePairing(req.GetDeviceNameHint())
		s.logAction("pairing offer created", req.GetActor(), err, "name_hint", req.GetDeviceNameHint())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Pairing{Pairing: p}}, nil
	}))
	srv.Unary("cancel_pairing", local(func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		s.CancelPairing(f.GetCancelPairing().GetCode())
		return nil, nil
	}))
	srv.Unary("list_devices", local(func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		ds, err := s.Devices(ctx)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_DeviceList{DeviceList: &avenv1.DeviceList{Devices: ds}}}, nil
	}))
	srv.Unary("revoke_device", local(func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetRevokeDevice()
		err := s.RevokeDevice(ctx, req.GetDeviceId())
		s.logAction("device revoked", req.GetActor(), err, "device", req.GetDeviceId())
		return nil, err
	}))
}

// logAction records who changed remote access: the desktop app (no
// actor) or `aven access` with the terminal it ran in.
func (s *Service) logAction(what string, a *avenv1.AccessActor, err error, attrs ...any) {
	via := a.GetVia()
	if via == "" {
		via = "app"
	}
	attrs = append(attrs, "via", via)
	if a != nil {
		attrs = append(attrs, "session", a.GetSessionId(), "agent", a.GetAgentId(), "tty", a.GetTty(), "pid", a.GetPid())
	}
	if err != nil {
		s.log.Warn(what+" refused", append(attrs, "err", err)...)
		return
	}
	s.log.Info(what, attrs...)
}

func remoteAccessFrame(ra *avenv1.RemoteAccess) *avenv1.ServerFrame {
	if ra == nil {
		return nil
	}
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_RemoteAccess{RemoteAccess: ra}}
}

// URL is the address paired devices open while the listener is up, else "".
func (s *Service) URL() string {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lis == nil {
		return ""
	}
	return s.lis.origin + "/"
}

// RemoteAccess returns the settings, live state and candidate interfaces.
func (s *Service) RemoteAccess() (*avenv1.RemoteAccess, error) {
	return s.remoteAccess(context.Background(), false)
}

// remoteAccess is RemoteAccess; recheck looks the peers' routes up again.
func (s *Service) remoteAccess(ctx context.Context, recheck bool) (*avenv1.RemoteAccess, error) {
	ifs, err := s.Interfaces()
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	ra := &avenv1.RemoteAccess{
		Enabled: s.settings.enabled, BindAddress: s.settings.bind, Port: uint32(s.settings.port),
		Interfaces: ifs, Error: s.lisErr, AllowNonTailscale: s.settings.allowNonTS,
		WebClientMissing: !s.hasWebClient(),
	}
	if s.lis != nil {
		ra.Urls = []string{s.lis.origin + "/"}
	}
	s.mu.Unlock()
	if len(ra.Urls) > 0 && isTailscaleBind(ifs, ra.BindAddress) {
		ra.MisroutedPeers = s.misroutedPeers(ctx, recheck, ra.BindAddress, ifs)
	}
	return ra, nil
}

// misroutedPeers runs the route check for a listener on bind, a
// Tailscale address; paired devices' last addresses are checked too.
func (s *Service) misroutedPeers(ctx context.Context, recheck bool, bind string, ifs []*avenv1.NetworkInterface) []*avenv1.MisroutedPeer {
	b, err := netip.ParseAddr(bind)
	if err != nil {
		return nil
	}
	paired := map[netip.Addr]bool{}
	if ds, err := s.Devices(ctx); err == nil {
		for _, d := range ds {
			if ap, err := netip.ParseAddrPort(d.GetLastAddress()); err == nil {
				paired[ap.Addr().Unmap()] = true
			} else if a, err := netip.ParseAddr(d.GetLastAddress()); err == nil {
				paired[a.Unmap()] = true
			}
		}
	}
	return s.routes.get(recheck, b.Unmap(), ifs, paired)
}

// SetRemoteAccess validates and stores the settings and applies them now.
func (s *Service) SetRemoteAccess(ctx context.Context, req *avenv1.SetRemoteAccessRequest) (*avenv1.RemoteAccess, error) {
	next := settings{enabled: req.GetEnabled(), port: int(req.GetPort()), allowNonTS: req.GetAllowNonTailscale()}
	if next.port == 0 {
		next.port = DefaultPort
	}
	if next.port > 65535 {
		return nil, rpc.InvalidArgument("bad port %d", next.port)
	}
	if bind := req.GetBindAddress(); bind != "" {
		a, err := netip.ParseAddr(bind)
		if err != nil {
			return nil, rpc.InvalidArgument("bind_address must be an IP address, got %q", bind)
		}
		if a.IsUnspecified() {
			return nil, rpc.InvalidArgument("refusing to listen on every interface (%s); pick your VPN interface's address", bind)
		}
		if a.IsLoopback() && !s.opts.AllowLoopback {
			return nil, rpc.InvalidArgument("%s is a loopback address; pick your VPN interface's address", bind)
		}
		next.bind = a.Unmap().String()
	}
	if next.enabled {
		if next.bind == "" {
			return nil, rpc.InvalidArgument("bind_address is required")
		}
		ifs, err := s.Interfaces()
		if err != nil {
			return nil, err
		}
		if !hasAddress(ifs, next.bind) {
			return nil, rpc.InvalidArgument("%s is not an address of this machine's interfaces", next.bind)
		}
		if !next.allowNonTS && !isTailscaleBind(ifs, next.bind) {
			s.mu.Lock()
			cur := s.settings
			s.mu.Unlock()
			if cur.enabled && cur.allowNonTS && cur.bind == next.bind {
				// Turning the opt-in off under a live listener: refuse
				// rather than cut off the devices using it.
				return nil, rpc.InvalidArgument("remote access is on at %s, which is not a Tailscale address; pick a Tailscale address or turn remote access off first", next.bind)
			}
			return nil, rpc.InvalidArgument("%s", notTailscaleError(next.bind))
		}
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO access_settings(id, enabled, bind_address, port, allow_non_tailscale) VALUES(1, ?, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, bind_address = excluded.bind_address, port = excluded.port,
			allow_non_tailscale = excluded.allow_non_tailscale`,
		next.enabled, next.bind, next.port, next.allowNonTS)
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	s.settings = next
	s.mu.Unlock()
	s.reconcile()
	return s.RemoteAccess()
}

// Devices lists paired devices.
func (s *Service) Devices(ctx context.Context) ([]*avenv1.Device, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, paired_at, last_seen, last_address FROM access_devices ORDER BY paired_at, rowid`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*avenv1.Device
	for rows.Next() {
		d := &avenv1.Device{}
		if err := rows.Scan(&d.Id, &d.Name, &d.PairedAtUnixMs, &d.LastSeenUnixMs, &d.LastAddress); err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

// RevokeDevice forgets the device and closes its open connections.
func (s *Service) RevokeDevice(ctx context.Context, id string) error {
	res, err := s.db.ExecContext(ctx, `DELETE FROM access_devices WHERE id = ?`, id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return rpc.NotFound("unknown device %q", id)
	}
	s.mu.Lock()
	cs := s.conns[id]
	delete(s.conns, id)
	s.mu.Unlock()
	for _, closeConn := range cs {
		closeConn()
	}
	return nil
}

// deviceForToken returns the device id for token, or "".
func (s *Service) deviceForToken(ctx context.Context, token string) (string, error) {
	if token == "" {
		return "", nil
	}
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT id FROM access_devices WHERE token_sha256 = ?`, hashToken(token)).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	return id, err
}

// paired reports whether the device is still paired.
func (s *Service) paired(ctx context.Context, id string) bool {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM access_devices WHERE id = ?`, id).Scan(&n)
	return err == nil && n > 0
}

func (s *Service) touchDevice(ctx context.Context, id, addr string) {
	_, err := s.db.ExecContext(ctx, `UPDATE access_devices SET last_seen = ?, last_address = ? WHERE id = ?`, time.Now().UnixMilli(), addr, id)
	if err != nil {
		s.log.Warn("update device last seen", "err", err)
	}
}

func hashToken(token string) string {
	sum := sha256.Sum256([]byte(token))
	return hex.EncodeToString(sum[:])
}

// trackConn registers a device connection's closer; the returned func
// unregisters it.
func (s *Service) trackConn(deviceID string, closeConn func()) func() {
	key := new(int)
	s.mu.Lock()
	if s.conns[deviceID] == nil {
		s.conns[deviceID] = map[*int]func(){}
	}
	s.conns[deviceID][key] = closeConn
	s.mu.Unlock()
	return func() {
		s.mu.Lock()
		delete(s.conns[deviceID], key)
		if len(s.conns[deviceID]) == 0 {
			delete(s.conns, deviceID)
		}
		s.mu.Unlock()
	}
}

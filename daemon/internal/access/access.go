// Package access lets the web and mobile companions reach the host
// daemon over the user's VPN (Tailscale or any other). When enabled it
// listens on one chosen interface address (never 0.0.0.0), serves the web
// client there, and serves the RPC WebSocket to paired devices only.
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
	// AllowLoopback offers loopback addresses as bind addresses. For
	// tests only; production never binds loopback.
	AllowLoopback bool
	// PollInterval: how often to re-check interfaces. Default 10s.
	PollInterval time.Duration
	// PairingTTL: how long a pairing offer is valid. Default 5 minutes.
	PairingTTL time.Duration
	// PairAttemptsPerMinute per client address. Default 5.
	PairAttemptsPerMinute int
	Log                   *slog.Logger
	// Tailcat configures the optional tailcat link (spike); it stays off
	// until set_tailcat_access turns it on.
	Tailcat TailcatOptions

	// interfaces replaces the system's interface list in tests.
	interfaces func() ([]rawInterface, error)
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
	// Spike: tailcat link. tailcat_key: the device's tunnel public key
	// (nodekey:...), set when it paired over tailcat.
	`ALTER TABLE access_devices ADD COLUMN tailcat_key TEXT NOT NULL DEFAULT ''`,
	`CREATE TABLE access_tailcat (
		id INTEGER PRIMARY KEY CHECK (id = 1),
		enabled INTEGER NOT NULL
	)`,
}

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	bus  *events.Bus
	srv  *rpc.Server
	opts Options
	log  *slog.Logger

	// interfaces lists candidate interfaces; tests replace it.
	interfaces func() ([]rawInterface, error)

	stop     context.CancelFunc
	loopDone chan struct{}
	kick     chan struct{} // cap 1: reconcile now

	mu       sync.Mutex
	settings settings
	lis      *listener // nil when not listening
	lisErr   string
	pairings map[string]*pairing        // by code
	conns    map[string]map[*int]func() // device id -> open connections' closers
	attempts map[string][]time.Time     // pairing attempts by client IP
	tc       tcState
	closed   bool
}

type settings struct {
	enabled bool
	bind    string
	port    int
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
	ifaces := opts.interfaces
	if ifaces == nil {
		ifaces = systemInterfaces
	}
	s := &Service{
		db: db, bus: bus, srv: srv, opts: opts, log: log,
		interfaces: ifaces,
		loopDone:   make(chan struct{}),
		kick:       make(chan struct{}, 1),
		pairings:   map[string]*pairing{},
		conns:      map[string]map[*int]func(){},
		attempts:   map[string][]time.Time{},
	}
	err := db.QueryRowContext(ctx, `SELECT enabled, bind_address, port FROM access_settings WHERE id = 1`).
		Scan(&s.settings.enabled, &s.settings.bind, &s.settings.port)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if err := s.loadTailcatSettings(ctx); err != nil {
		return nil, err
	}
	loopCtx, stop := context.WithCancel(context.Background())
	s.stop = stop
	s.reconcile()
	go s.loop(loopCtx)
	go s.startTailcat()
	return s, nil
}

// Close stops listening and ends every device connection.
func (s *Service) Close() {
	s.stop()
	<-s.loopDone
	s.mu.Lock()
	l := s.lis
	s.lis = nil
	s.closed = true
	for _, cs := range s.conns {
		for _, closeConn := range cs {
			closeConn()
		}
	}
	tcClosers := s.stopTailcatLocked()
	s.mu.Unlock()
	if l != nil {
		l.close()
	}
	for _, c := range tcClosers {
		c()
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
	return filterInterfaces(raw, s.opts.AllowLoopback), nil
}

// reconcile makes the listener match the settings and the interfaces.
func (s *Service) reconcile() {
	s.mu.Lock()
	want := s.settings
	cur := s.lis
	s.mu.Unlock()

	addr := ""
	if want.enabled {
		addr = net.JoinHostPort(want.bind, strconv.Itoa(want.port))
	}
	if cur != nil && cur.addr == addr {
		if ifs, err := s.Interfaces(); err == nil && hasAddress(ifs, want.bind) {
			return // still fine
		}
	}
	if cur != nil {
		cur.close()
		s.mu.Lock()
		if s.lis == cur {
			s.lis = nil
		}
		s.mu.Unlock()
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
		default:
			next, err = s.listen(addr)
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
	addr   string // host:port
	origin string // http://host:port
	hs     *http.Server
}

func (l *listener) close() {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	if l.hs.Shutdown(ctx) != nil {
		l.hs.Close()
	}
}

func (s *Service) listen(addr string) (*listener, error) {
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, fmt.Errorf("listen on %s: %w", addr, err)
	}
	l := &listener{addr: ln.Addr().String(), origin: "http://" + ln.Addr().String()}
	l.hs = &http.Server{Handler: s.handlerFor(&endpoint{origin: l.origin}), ReadHeaderTimeout: 10 * time.Second}
	go l.hs.Serve(ln)
	return l, nil
}

// Register serves the remote access calls (local socket only) on srv.
func (s *Service) Register(srv *rpc.Server) {
	local := func(h rpc.UnaryFunc) rpc.UnaryFunc {
		return func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
			if !rpc.IsLocal(ctx) {
				return nil, rpc.InvalidArgument("local only")
			}
			return h(ctx, f)
		}
	}
	srv.Unary("get_remote_access", local(func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		ra, err := s.RemoteAccess()
		return remoteAccessFrame(ra), err
	}))
	srv.Unary("set_remote_access", local(func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		ra, err := s.SetRemoteAccess(ctx, f.GetSetRemoteAccess())
		return remoteAccessFrame(ra), err
	}))
	srv.Unary("create_pairing", local(func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetCreatePairing()
		create := s.CreatePairing
		if req.GetTailcat() {
			create = s.CreateTailcatPairing
		}
		p, err := create(req.GetDeviceNameHint())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Pairing{Pairing: p}}, nil
	}))
	srv.Unary("get_tailcat_access", local(func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_TailcatAccess{TailcatAccess: s.TailcatAccess()}}, nil
	}))
	srv.Unary("set_tailcat_access", local(func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		ta, err := s.SetTailcatAccess(ctx, f.GetSetTailcatAccess().GetEnabled())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_TailcatAccess{TailcatAccess: ta}}, nil
	}))
	srv.Unary("list_devices", local(func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		ds, err := s.Devices(ctx)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_DeviceList{DeviceList: &avenv1.DeviceList{Devices: ds}}}, nil
	}))
	srv.Unary("revoke_device", local(func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.RevokeDevice(ctx, f.GetRevokeDevice().GetDeviceId())
	}))
}

func remoteAccessFrame(ra *avenv1.RemoteAccess) *avenv1.ServerFrame {
	if ra == nil {
		return nil
	}
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_RemoteAccess{RemoteAccess: ra}}
}

// RemoteAccess returns the settings, live state and candidate interfaces.
func (s *Service) RemoteAccess() (*avenv1.RemoteAccess, error) {
	ifs, err := s.Interfaces()
	if err != nil {
		return nil, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	ra := &avenv1.RemoteAccess{
		Enabled: s.settings.enabled, BindAddress: s.settings.bind, Port: uint32(s.settings.port),
		Interfaces: ifs, Error: s.lisErr,
	}
	if s.lis != nil {
		ra.Urls = []string{s.lis.origin + "/"}
	}
	return ra, nil
}

// SetRemoteAccess validates and stores the settings and applies them now.
func (s *Service) SetRemoteAccess(ctx context.Context, req *avenv1.SetRemoteAccessRequest) (*avenv1.RemoteAccess, error) {
	next := settings{enabled: req.GetEnabled(), port: int(req.GetPort())}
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
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO access_settings(id, enabled, bind_address, port) VALUES(1, ?, ?, ?)
		ON CONFLICT(id) DO UPDATE SET enabled = excluded.enabled, bind_address = excluded.bind_address, port = excluded.port`,
		next.enabled, next.bind, next.port)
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
	tcKey, err := s.deviceTailcatKey(ctx, id)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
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
	s.forgetTailcatKey(tcKey)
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

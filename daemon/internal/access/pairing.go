package access

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"tailscale.com/types/key"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

// pairing is one offer; used at most once.
type pairing struct {
	code     string
	secret   string
	nameHint string
	expires  time.Time
	// tailcat: taken only on its own one-time tailcat pairing server.
	tailcat bool
}

func randomString(n int) string {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	return base64.RawURLEncoding.EncodeToString(b)
}

func newCode() string {
	b := make([]byte, 8)
	if _, err := rand.Read(b); err != nil {
		panic(err)
	}
	for i := range b {
		b[i] = crockford[b[i]&31]
	}
	return string(b)
}

// normalizeCode accepts what people type: lower case, spaces and dashes,
// and the Crockford look-alikes I, L (1) and O (0).
func normalizeCode(s string) string {
	var sb strings.Builder
	for _, r := range strings.ToUpper(s) {
		switch r {
		case ' ', '-':
			continue
		case 'I', 'L':
			r = '1'
		case 'O':
			r = '0'
		}
		sb.WriteRune(r)
	}
	return sb.String()
}

// CreatePairing makes a one-time offer for the current listener.
func (s *Service) CreatePairing(nameHint string) (*avenv1.Pairing, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.lis == nil {
		if !s.settings.enabled {
			return nil, rpc.InvalidArgument("turn on remote access first")
		}
		return nil, rpc.InvalidArgument("remote access is not listening: %s", s.lisErr)
	}
	s.prunePairingsLocked(time.Now())
	p := &pairing{code: newCode(), secret: randomString(32), nameHint: cleanName(nameHint), expires: time.Now().Add(s.opts.PairingTTL)}
	for s.pairings[p.code] != nil {
		p.code = newCode()
	}
	s.pairings[p.code] = p
	return &avenv1.Pairing{Code: p.code, Url: s.lis.origin + "/pair#" + p.secret, ExpiresAtUnixMs: p.expires.UnixMilli()}, nil
}

// CreateTailcatPairing makes a one-time offer served on its own one-time
// tailcat address (Pairing.tailcat_address); Url is the path to open
// through it.
func (s *Service) CreateTailcatPairing(nameHint string) (*avenv1.Pairing, error) {
	p := &pairing{code: newCode(), secret: randomString(32), nameHint: cleanName(nameHint), expires: time.Now().Add(s.opts.PairingTTL), tailcat: true}
	s.mu.Lock()
	s.prunePairingsLocked(time.Now())
	for s.pairings[p.code] != nil {
		p.code = newCode()
	}
	s.pairings[p.code] = p
	s.mu.Unlock()
	addr, err := s.createTailcatPairing(p)
	if err != nil {
		s.mu.Lock()
		delete(s.pairings, p.code)
		s.mu.Unlock()
		return nil, err
	}
	return &avenv1.Pairing{Code: p.code, Url: "/pair#" + p.secret, ExpiresAtUnixMs: p.expires.UnixMilli(), TailcatAddress: string(addr)}, nil
}

func (s *Service) prunePairingsLocked(now time.Time) {
	for code, p := range s.pairings {
		if !now.Before(p.expires) {
			delete(s.pairings, code)
		}
	}
}

// takePairing finds and consumes the offer matching secret or code.
// only, if set, is the one offer this endpoint may take; otherwise
// tailcat offers are skipped.
func (s *Service) takePairing(secret, code string, only *pairing) *pairing {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.prunePairingsLocked(time.Now())
	code = normalizeCode(code)
	for c, p := range s.pairings {
		if p.tailcat != (only != nil) || (only != nil && p != only) {
			continue
		}
		if (secret != "" && subtle.ConstantTimeCompare([]byte(secret), []byte(p.secret)) == 1) ||
			(secret == "" && code != "" && subtle.ConstantTimeCompare([]byte(code), []byte(c)) == 1) {
			delete(s.pairings, c)
			return p
		}
	}
	return nil
}

// allowAttempt records a pairing attempt from ip and reports whether it
// is within the per-minute limit.
func (s *Service) allowAttempt(ip string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	recent := s.attempts[ip][:0]
	for _, t := range s.attempts[ip] {
		if now.Sub(t) < time.Minute {
			recent = append(recent, t)
		}
	}
	if len(recent) >= s.opts.PairAttemptsPerMinute {
		s.attempts[ip] = recent
		return false
	}
	s.attempts[ip] = append(recent, now)
	return true
}

func cleanName(name string) string {
	name = strings.Join(strings.Fields(name), " ")
	for len(name) > 64 {
		_, size := utf8.DecodeLastRuneInString(name)
		name = name[:len(name)-size]
	}
	return name
}

type pairRequest struct {
	Secret string `json:"secret"`
	Code   string `json:"code"`
	Name   string `json:"name"`
	// Clients without a cookie jar (native apps, tests) ask for the token
	// in the response; browsers rely on the HttpOnly cookie.
	ReturnToken bool `json:"return_token"`
}

type pairResponse struct {
	DeviceID string `json:"device_id"`
	Token    string `json:"token,omitempty"`
	// TailcatAddress is the stable address, for a device that paired
	// over tailcat and asked for the token (native apps).
	TailcatAddress string `json:"tailcat_address,omitempty"`
	Error          string `json:"error,omitempty"`
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func (s *Service) servePair(w http.ResponseWriter, r *http.Request, ep *endpoint) {
	if !ep.allowOrigin(r) {
		writeJSON(w, http.StatusForbidden, pairResponse{Error: "cross-origin request refused"})
		return
	}
	if ep.peerKey != nil && !ep.pairOnly {
		writeJSON(w, http.StatusForbidden, pairResponse{Error: "pair with a new tailcat pairing code from the Aven desktop app"})
		return
	}
	if !s.allowAttempt(clientIP(r)) {
		w.Header().Set("Retry-After", "60")
		writeJSON(w, http.StatusTooManyRequests, pairResponse{Error: "too many pairing attempts; wait a minute"})
		return
	}
	var req pairRequest
	if err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, pairResponse{Error: "bad request"})
		return
	}
	var peer key.NodePublic
	if ep.pairOnly {
		var ok bool
		if peer, ok = ep.peerKey(r); !ok {
			writeJSON(w, http.StatusForbidden, pairResponse{Error: "unknown tunnel peer"})
			return
		}
	}
	p := s.takePairing(strings.TrimSpace(req.Secret), req.Code, ep.pairing)
	if p == nil {
		writeJSON(w, http.StatusUnauthorized, pairResponse{Error: "this pairing code is wrong, used or expired; make a new one in the Aven desktop app"})
		return
	}
	name := cleanName(req.Name)
	if name == "" {
		name = p.nameHint
	}
	if name == "" {
		name = "Device"
	}
	d, token, err := s.addDevice(r.Context(), name, r.RemoteAddr)
	if err == nil && ep.pairOnly {
		err = s.bindTailcatKey(r.Context(), d.Id, peer)
	}
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, pairResponse{Error: "internal error"})
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: CookieName, Value: token, Path: "/",
		// Plain HTTP: the connection rides the user's VPN.
		Secure: false, HttpOnly: true, SameSite: http.SameSiteStrictMode,
		MaxAge: 400 * 24 * 60 * 60, // browsers cap cookie lifetimes at 400 days
	})
	resp := pairResponse{DeviceID: d.Id}
	if req.ReturnToken {
		resp.Token = token
		if ep.pairOnly {
			resp.TailcatAddress = s.TailcatAccess().Address
		}
	}
	if ep.pairOnly {
		// One pairing per one-time address; let this response out first.
		time.AfterFunc(5*time.Second, func() { s.endTailcatPairing(p.code) })
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Service) addDevice(ctx context.Context, name, addr string) (*avenv1.Device, string, error) {
	token := randomString(32)
	now := time.Now().UnixMilli()
	d := &avenv1.Device{Id: ids.New("dev"), Name: name, PairedAtUnixMs: now, LastSeenUnixMs: now, LastAddress: addr}
	_, err := s.db.ExecContext(ctx, `INSERT INTO access_devices(id, name, token_sha256, paired_at, last_seen, last_address) VALUES(?, ?, ?, ?, ?, ?)`,
		d.Id, d.Name, hashToken(token), d.PairedAtUnixMs, d.LastSeenUnixMs, d.LastAddress)
	if err != nil {
		return nil, "", err
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_DevicePaired{DevicePaired: d}})
	return d, token, nil
}

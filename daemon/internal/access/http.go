package access

import (
	"context"
	"errors"
	"mime"
	"net"
	"net/http"
	"os"
	"path"
	"path/filepath"
	"strings"

	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// CookieName holds a browser's device token.
const CookieName = "aven_device"

// tokenProtocolPrefix marks the WebSocket subprotocol carrying a token for
// clients without cookies: Sec-WebSocket-Protocol: aven.v1, aven.token.<t>.
const tokenProtocolPrefix = "aven.token."

func init() {
	// Go's table misses some of these on minimal systems.
	for ext, typ := range map[string]string{
		".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
		".css": "text/css; charset=utf-8", ".html": "text/html; charset=utf-8",
		".json": "application/json", ".webmanifest": "application/manifest+json",
		".svg": "image/svg+xml", ".png": "image/png", ".ico": "image/x-icon",
		".wasm": "application/wasm", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
	} {
		_ = mime.AddExtensionType(ext, typ)
	}
}

// handler serves one listener, whose own origin is origin.
func (s *Service) handler(origin string) http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET "+rpc.Path, func(w http.ResponseWriter, r *http.Request) { s.serveRPC(w, r, origin) })
	mux.HandleFunc("POST /api/pair", func(w http.ResponseWriter, r *http.Request) { s.servePair(w, r, origin) })
	if s.opts.Preview != nil {
		mux.HandleFunc("GET /preview/", func(w http.ResponseWriter, r *http.Request) {
			s.opts.Preview(w, r, func(id string) bool { return s.paired(r.Context(), id) })
		})
	}
	mux.HandleFunc("GET /api/", func(w http.ResponseWriter, r *http.Request) { http.NotFound(w, r) })
	mux.HandleFunc("GET /", s.serveStatic)
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h := w.Header()
		h.Set("X-Content-Type-Options", "nosniff")
		h.Set("Referrer-Policy", "no-referrer")
		h.Set("X-Frame-Options", "DENY")
		mux.ServeHTTP(w, r)
	})
}

// sameOrigin: an Origin header, when present, must be the listener's.
// Browsers always send one on WebSocket and POST requests.
func sameOrigin(r *http.Request, origin string) bool {
	o := r.Header.Get("Origin")
	return o == "" || o == origin
}

func (s *Service) serveRPC(w http.ResponseWriter, r *http.Request, origin string) {
	if !sameOrigin(r, origin) {
		http.Error(w, "cross-origin request refused", http.StatusForbidden)
		return
	}
	token := ""
	if c, err := r.Cookie(CookieName); err == nil {
		token = c.Value
	}
	for _, p := range websocketProtocols(r) {
		if t, ok := strings.CutPrefix(p, tokenProtocolPrefix); ok {
			token = t
		}
	}
	id, err := s.deviceForToken(r.Context(), token)
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	if id == "" {
		http.Error(w, "this device is not paired; open a pairing link from the Aven desktop app or `aven access pair`", http.StatusUnauthorized)
		return
	}
	if !strings.EqualFold(r.Header.Get("Upgrade"), "websocket") {
		// The web client's pairing check after a failed connect
		// (probePairing): a plain GET whose status is the answer.
		w.Header().Set("Upgrade", "websocket")
		w.Header().Set("Connection", "Upgrade")
		http.Error(w, "this device is paired; connect with a WebSocket", http.StatusUpgradeRequired)
		return
	}
	s.touchDevice(r.Context(), id, r.RemoteAddr)

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	untrack := s.trackConn(id, cancel)
	defer untrack()
	s.srv.HandlerFor(rpc.Origin{DeviceID: id, Address: r.RemoteAddr}).ServeHTTP(w, r.WithContext(ctx))
}

func websocketProtocols(r *http.Request) []string {
	var out []string
	for _, v := range r.Header.Values("Sec-WebSocket-Protocol") {
		for _, p := range strings.Split(v, ",") {
			if p = strings.TrimSpace(p); p != "" {
				out = append(out, p)
			}
		}
	}
	return out
}

// webDir is the directory holding the web client: WebDir, else
// WebFallback; "" when neither has index.html.
func (s *Service) webDir() string {
	for _, d := range []string{s.opts.WebDir, s.opts.WebFallback} {
		if d == "" {
			continue
		}
		if fi, err := os.Stat(filepath.Join(d, "index.html")); err == nil && !fi.IsDir() {
			return d
		}
	}
	return ""
}

// hasWebClient reports whether there is a web client to serve.
func (s *Service) hasWebClient() bool { return s.webDir() != "" }

// serveStatic serves the web client from WebDir. Unknown paths without a
// file extension get index.html, so client-side routes (e.g. /pair) work.
func (s *Service) serveStatic(w http.ResponseWriter, r *http.Request) {
	dir := s.webDir()
	if dir == "" {
		http.Error(w, "the web client is not installed on this daemon", http.StatusNotFound)
		return
	}
	clean := path.Clean("/" + r.URL.Path)
	name := filepath.Join(dir, filepath.FromSlash(clean))
	fi, err := os.Stat(name)
	if err != nil || fi.IsDir() {
		if path.Ext(clean) != "" && clean != "/index.html" {
			http.NotFound(w, r)
			return
		}
		name, clean = filepath.Join(dir, "index.html"), "/index.html"
	}
	f, err := os.Open(name)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			http.Error(w, "the web client is not installed on this daemon", http.StatusNotFound)
			return
		}
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	defer f.Close()
	fi, err = f.Stat()
	if err != nil {
		http.Error(w, "internal error", http.StatusInternalServerError)
		return
	}
	h := w.Header()
	if typ := mime.TypeByExtension(path.Ext(clean)); typ != "" {
		h.Set("Content-Type", typ)
	}
	switch {
	case clean == "/index.html" || clean == "/sw.js" || strings.HasSuffix(clean, ".webmanifest"):
		h.Set("Cache-Control", "no-cache")
	case strings.HasPrefix(clean, "/assets/"):
		// Vite puts content hashes in these names.
		h.Set("Cache-Control", "public, max-age=31536000, immutable")
	}
	s.serveFile(w, r, clean, fi, f)
}

// clientIP is the address part of r.RemoteAddr, for rate limiting.
func clientIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

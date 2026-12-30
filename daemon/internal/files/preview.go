package files

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"net/url"
	"path"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// PreviewPath starts the path of every preview URL:
// /preview/<token>/<path under the served folder>.
const PreviewPath = "/preview/"

const (
	// previewIdle: a preview not requested for this long is gone.
	previewIdle = 24 * time.Hour
	// maxPreviews bounds the previews kept; the longest unused goes first.
	maxPreviews = 500
)

// previewCSP makes a page served beside the web client an opaque origin.
// The device's cookie authenticates /rpc on that origin, so a page's
// scripts must not count as same-origin there: with an opaque origin the
// browser sends "Origin: null", which /rpc and /api/pair refuse.
const previewCSP = "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock"

// previewTypes are the types Go's table lacks on some systems (or, on
// Windows, takes from the registry). Pages are served nosniff, so a script
// or stylesheet with another type would not load.
var previewTypes = map[string]string{
	".html": "text/html; charset=utf-8", ".htm": "text/html; charset=utf-8",
	".css": "text/css; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8",
	".json": "application/json", ".map": "application/json", ".txt": "text/plain; charset=utf-8", ".md": "text/plain; charset=utf-8",
	".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
	".webp": "image/webp", ".avif": "image/avif", ".ico": "image/x-icon", ".wasm": "application/wasm",
	".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
	".mp4": "video/mp4", ".webm": "video/webm", ".mp3": "audio/mpeg", ".pdf": "application/pdf",
}

// preview is one opened file: what its token gives read access to.
type preview struct {
	token string
	ep    endpoint
	// machine and device it is for; device is empty for the local app.
	machine, device string
	// root is the folder served, rel the opened file under it (slashes).
	root, rel string
	// only: serve nothing but the file (its folder is the home folder or
	// holds it).
	only bool
	used time.Time
}

// previews serves opened HTML files. Local clients get URLs on a loopback
// listener of its own, opened on first use; paired devices' go through the
// remote access listener (ServePreview).
type previews struct {
	mu     sync.Mutex
	byTok  map[string]*preview
	addr   string // the loopback listener's host:port; "" before it is open
	hs     *http.Server
	closed bool
	now    func() time.Time
}

func (s *Service) endpointFor(machine string) (endpoint, error) {
	if machine == "" {
		return localEndpoint{}, nil
	}
	if s.opts.Remote == nil {
		return nil, rpc.FailedPrecondition("this daemon has no remote machines")
	}
	return remoteEndpoint{r: s.opts.Remote, machine: machine}, nil
}

func (s *Service) openPreview(ctx context.Context, req *avenv1.OpenFilePreviewRequest) (*avenv1.FilePreview, error) {
	origin := rpc.OriginOf(ctx)
	if origin.Forwarded {
		return nil, rpc.InvalidArgument("open_file_preview is for the host daemon: set machine_id instead of routing the call")
	}
	ep, err := s.endpointFor(req.GetMachineId())
	if err != nil {
		return nil, err
	}
	p := &preview{ep: ep, machine: req.GetMachineId(), device: origin.DeviceID}
	if err := p.place(ctx, req.GetPath(), req.GetRoot()); err != nil {
		return nil, err
	}
	if err := s.previewFile(ctx, p, p.rel); err != nil {
		return nil, err
	}
	base := ""
	if !origin.Remote {
		if base, err = s.previews.listen(s.servePreviewLocal); err != nil {
			return nil, fmt.Errorf("open the preview listener: %w", err)
		}
	}
	token, err := s.previews.add(p)
	if err != nil {
		return nil, err
	}
	base += PreviewPath + token + "/"
	return &avenv1.FilePreview{Url: base + (&url.URL{Path: "/" + p.rel}).EscapedPath()[1:], BaseUrl: base, Root: p.root}, nil
}

// place sets the folder served and the file's path in it.
func (p *preview) place(ctx context.Context, file, root string) error {
	file, err := p.clean(file)
	if err != nil {
		return err
	}
	home := ""
	if p.ep.local() {
		home, _ = resolvePath("~")
	} else if e, err := p.ep.stat(ctx, "~/"); err == nil {
		home = e.GetPath()
	}
	// The home folder and what holds it are no project: a page there must
	// not read everything the user has.
	wide := func(dir string) bool { return p.dir(dir) == dir || (home != "" && p.ep.inside(dir, home)) }
	if root, err = p.clean(root); err != nil || root == file || !p.ep.inside(root, file) || wide(root) {
		root = p.dir(file)
		p.only = wide(root)
	}
	p.root = root
	if p.ep.local() {
		rel, err := filepath.Rel(root, file)
		if err != nil {
			return rpc.InvalidArgument("%s is not under %s", file, root)
		}
		p.rel = filepath.ToSlash(rel)
	} else {
		p.rel = strings.TrimPrefix(strings.TrimPrefix(file, root), "/")
	}
	if p.rel == "" || p.rel == "." {
		return rpc.InvalidArgument("not a file: %s", file)
	}
	return nil
}

func (p *preview) clean(name string) (string, error) {
	if p.ep.local() {
		return resolvePath(name)
	}
	if !path.IsAbs(name) {
		return "", rpc.InvalidArgument("path must be absolute: %q", name)
	}
	return path.Clean(name), nil
}

func (p *preview) dir(name string) string {
	if p.ep.local() {
		return filepath.Dir(name)
	}
	return path.Dir(name)
}

// shortName is the 8.3 form of a Windows file name (GIT~1 for .git).
var shortName = regexp.MustCompile(`~[0-9]`)

// allows reports whether the page may load rel (clean, slashes). Hidden
// files and folders (.git, .env, .ssh) are refused: a page may run
// scripts from anywhere, and what it can load it can send away. A page
// that itself lies in a hidden folder reaches that folder.
func (p *preview) allows(rel string) bool {
	if rel == p.rel {
		return true
	}
	if p.only || strings.ContainsRune(rel, 0) {
		return false
	}
	if p.ep.local() && runtime.GOOS == "windows" && (strings.ContainsAny(rel, `\:`) || shortName.MatchString(rel)) {
		return false
	}
	if own := hiddenFolder(path.Dir(p.rel)); own != "" {
		if rest, ok := strings.CutPrefix(rel, own+"/"); ok {
			rel = rest
		}
	}
	return hiddenFolder(rel) == ""
}

// hiddenFolder is rel up to its last part that starts with a dot; "" when
// none does.
func hiddenFolder(rel string) string {
	parts := strings.Split(rel, "/")
	for i := len(parts) - 1; i >= 0; i-- {
		if strings.HasPrefix(parts[i], ".") && parts[i] != "." {
			return strings.Join(parts[:i+1], "/")
		}
	}
	return ""
}

var errNotServed = rpc.NotFound("no such file here")

// resolvePreview says what rel is, on the file's machine, symlinks
// resolved there: nothing outside the root is found.
func (s *Service) resolvePreview(ctx context.Context, p *preview, rel string) (avenv1.FileKind, error) {
	// "./": the path from the root only, not a lookup by bare name.
	req := &avenv1.ResolvePathsRequest{Root: p.root, Paths: []string{"./" + rel}}
	var got *avenv1.ResolvedPaths
	var err error
	if r, ok := p.ep.(remoteEndpoint); ok {
		var f *avenv1.ServerFrame
		if f, err = r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ResolvePaths{ResolvePaths: req}}); err == nil {
			got = f.GetResolvedPaths()
		}
	} else {
		got, err = s.resolvePaths(ctx, req)
	}
	if err != nil {
		return 0, err
	}
	if len(got.GetPaths()) != 1 || got.Paths[0].GetPath() != p.ep.join(p.root, rel) {
		return 0, errNotServed
	}
	return got.Paths[0].GetKind(), nil
}

func (s *Service) previewFile(ctx context.Context, p *preview, rel string) error {
	kind, err := s.resolvePreview(ctx, p, rel)
	if err == nil && kind != avenv1.FileKind_FILE_KIND_FILE {
		return rpc.InvalidArgument("not a file: %s", rel)
	}
	if errors.Is(err, errNotServed) {
		return rpc.NotFound("no such file under %s: %s", p.root, rel)
	}
	return err
}

// add keeps p and returns its token; the same file for the same client
// keeps the one it has.
func (v *previews) add(p *preview) (string, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	now := v.now()
	var oldest *preview
	for t, q := range v.byTok {
		if now.Sub(q.used) > previewIdle {
			delete(v.byTok, t)
			continue
		}
		if q.machine == p.machine && q.device == p.device && q.root == p.root && q.rel == p.rel && q.only == p.only {
			q.used = now
			return t, nil
		}
		if oldest == nil || q.used.Before(oldest.used) {
			oldest = q
		}
	}
	if len(v.byTok) >= maxPreviews && oldest != nil {
		delete(v.byTok, oldest.token)
	}
	b := make([]byte, 32)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	p.token, p.used = base64.RawURLEncoding.EncodeToString(b), now
	v.byTok[p.token] = p
	return p.token, nil
}

func (v *previews) get(token string) *preview {
	v.mu.Lock()
	defer v.mu.Unlock()
	p := v.byTok[token]
	if p == nil {
		return nil
	}
	now := v.now()
	if now.Sub(p.used) > previewIdle {
		delete(v.byTok, token)
		return nil
	}
	p.used = now
	return p
}

// listen opens the loopback listener once and returns its origin.
func (v *previews) listen(h http.HandlerFunc) (string, error) {
	v.mu.Lock()
	defer v.mu.Unlock()
	if v.closed {
		return "", net.ErrClosed
	}
	if v.addr == "" {
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			return "", err
		}
		v.addr = ln.Addr().String()
		v.hs = &http.Server{Handler: h, ReadHeaderTimeout: 10 * time.Second}
		go func() { _ = v.hs.Serve(ln) }()
	}
	return "http://" + v.addr, nil
}

func (v *previews) close() {
	v.mu.Lock()
	defer v.mu.Unlock()
	v.closed = true
	if v.hs != nil {
		_ = v.hs.Close()
	}
}

// servePreviewLocal serves the loopback listener: the local app's previews.
func (s *Service) servePreviewLocal(w http.ResponseWriter, r *http.Request) {
	s.previews.mu.Lock()
	addr := s.previews.addr
	s.previews.mu.Unlock()
	// Another name for this address (DNS rebinding) is refused.
	if r.Host != addr {
		http.NotFound(w, r)
		return
	}
	s.servePreview(w, r, func(p *preview) bool { return p.device == "" })
}

// ServePreview serves a paired device's previews on the remote access
// listener. paired reports whether a device still is; a revoked device's
// URLs stop working at once.
func (s *Service) ServePreview(w http.ResponseWriter, r *http.Request, paired func(deviceID string) bool) {
	h := w.Header()
	h.Set("Content-Security-Policy", previewCSP)
	// Module scripts, fonts and fetch from an opaque origin need CORS. The
	// token in the URL is what gives access.
	h.Set("Access-Control-Allow-Origin", "*")
	// Pages may frame each other; the web client itself stays unframed.
	h.Del("X-Frame-Options")
	s.servePreview(w, r, func(p *preview) bool { return p.device != "" && paired(p.device) })
}

func (s *Service) servePreview(w http.ResponseWriter, r *http.Request, may func(*preview) bool) {
	h := w.Header()
	h.Set("X-Content-Type-Options", "nosniff")
	// The URL holds the token: no other site gets it.
	h.Set("Referrer-Policy", "no-referrer")
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		h.Set("Allow", "GET, HEAD")
		http.Error(w, "read only", http.StatusMethodNotAllowed)
		return
	}
	rest, ok := strings.CutPrefix(r.URL.Path, PreviewPath)
	token, rel, slash := strings.Cut(rest, "/")
	if !ok || !slash {
		http.NotFound(w, r)
		return
	}
	p := s.previews.get(token)
	if p == nil || !may(p) {
		http.Error(w, "This preview has ended. Open the file from Aven again.", http.StatusNotFound)
		return
	}
	folder := rel == "" || strings.HasSuffix(rel, "/")
	rel = strings.TrimSuffix(rel, "/")
	// A path that is not in its plain form ("..", "//") names nothing.
	if rel != "" && (path.Clean("/"+rel) != "/"+rel) {
		http.NotFound(w, r)
		return
	}
	if folder {
		rel = path.Join(rel, "index.html")
	}
	if !p.allows(rel) {
		http.NotFound(w, r)
		return
	}
	kind, err := s.resolvePreview(r.Context(), p, rel)
	if err == nil && kind == avenv1.FileKind_FILE_KIND_DIR && !folder {
		// Its index.html, if any, with relative links that work: no listing.
		http.Redirect(w, r, (&url.URL{Path: path.Base(rel) + "/"}).String(), http.StatusFound)
		return
	}
	if err == nil && kind != avenv1.FileKind_FILE_KIND_FILE {
		err = errNotServed
	}
	if err != nil {
		previewError(w, r, err)
		return
	}
	s.servePreviewFile(w, r, p, rel)
}

func (s *Service) servePreviewFile(w http.ResponseWriter, r *http.Request, p *preview, rel string) {
	ctx, name := r.Context(), p.ep.join(p.root, rel)
	h := w.Header()
	h.Set("Cache-Control", "no-cache")
	// Before the content, so a change in between is fetched next time.
	if e, err := p.ep.stat(ctx, name); err == nil && e.Kind == avenv1.FileKind_FILE_KIND_FILE {
		h.Set("ETag", fmt.Sprintf(`"%x-%x"`, e.MtimeUnixMs, e.Size))
	}
	first, err := p.ep.read(ctx, name, 0)
	if err != nil {
		h.Del("ETag")
		previewError(w, r, err)
		return
	}
	ext := strings.ToLower(path.Ext(rel))
	if typ := previewTypes[ext]; typ != "" {
		h.Set("Content-Type", typ)
	} else if typ := mime.TypeByExtension(ext); typ != "" {
		h.Set("Content-Type", typ)
	}
	http.ServeContent(w, r, "", time.Time{}, &chunkReader{ctx: ctx, ep: p.ep, name: name, size: int64(first.TotalSize), chunk: first.Data})
}

func previewError(w http.ResponseWriter, r *http.Request, err error) {
	var re *rpc.Error
	if errors.As(err, &re) {
		switch re.Code {
		case avenv1.ErrorCode_ERROR_CODE_NOT_FOUND:
			http.NotFound(w, r)
			return
		case avenv1.ErrorCode_ERROR_CODE_PERMISSION_DENIED:
			http.Error(w, "Permission denied.", http.StatusForbidden)
			return
		}
	}
	http.Error(w, "Could not read the file: "+err.Error(), http.StatusBadGateway)
}

// chunkReader reads a file through an endpoint, one chunk in memory.
type chunkReader struct {
	ctx   context.Context
	ep    endpoint
	name  string
	size  int64
	pos   int64
	chunk []byte
	start int64 // chunk's offset
}

func (c *chunkReader) Read(b []byte) (int, error) {
	if c.pos >= c.size {
		return 0, io.EOF
	}
	if c.pos < c.start || c.pos >= c.start+int64(len(c.chunk)) {
		ch, err := c.ep.read(c.ctx, c.name, uint64(c.pos))
		if err != nil {
			return 0, err
		}
		if len(ch.Data) == 0 {
			return 0, io.ErrUnexpectedEOF // it got shorter meanwhile
		}
		c.chunk, c.start = ch.Data, c.pos
	}
	n := copy(b, c.chunk[c.pos-c.start:])
	c.pos += int64(n)
	return n, nil
}

func (c *chunkReader) Seek(off int64, whence int) (int64, error) {
	switch whence {
	case io.SeekCurrent:
		off += c.pos
	case io.SeekEnd:
		off += c.size
	}
	if off < 0 {
		return 0, errors.New("seek before the start")
	}
	c.pos = off
	return off, nil
}

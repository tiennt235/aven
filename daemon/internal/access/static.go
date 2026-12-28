package access

import (
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"io/fs"
	"net/http"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
)

// compressible are the web client's file types worth compressing; fonts
// (woff2) and images already are.
var compressible = map[string]bool{
	".js": true, ".mjs": true, ".css": true, ".html": true, ".json": true,
	".webmanifest": true, ".svg": true, ".txt": true, ".wasm": true, ".ttf": true,
}

// gzipMinBytes: a smaller file fits in one packet either way.
const gzipMinBytes = 1024

// serveFile sends f, the web client's file at the URL path clean, gzipped
// when the client takes it: the .gz the web build put next to an asset,
// else compressed here once and kept. Only gzip: browsers offer br on
// HTTPS alone, and this listener speaks HTTP.
//
// ETags name the content: an asset's name holds its hash, other files are
// hashed here (an uploaded web client has no useful modification times).
// Each encoding has its own. A Range is a range of the file itself.
func (s *Service) serveFile(w http.ResponseWriter, r *http.Request, clean string, fi fs.FileInfo, f *os.File) {
	h := w.Header()
	etag := path.Base(clean)
	asset := strings.HasPrefix(clean, "/assets/")
	if !asset {
		sum := sha256.New()
		if _, err := io.Copy(sum, f); err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		if _, err := f.Seek(0, io.SeekStart); err != nil {
			http.Error(w, "internal error", http.StatusInternalServerError)
			return
		}
		etag = hex.EncodeToString(sum.Sum(nil)[:16])
	}
	if compressible[path.Ext(clean)] && fi.Size() >= gzipMinBytes {
		h.Set("Vary", "Accept-Encoding")
		if r.Header.Get("Range") == "" && acceptsGzip(r) {
			if s.serveGzip(w, r, clean, etag, asset, fi, f) {
				return
			}
			if _, err := f.Seek(0, io.SeekStart); err != nil {
				http.Error(w, "internal error", http.StatusInternalServerError)
				return
			}
		}
	}
	h.Set("ETag", `"`+etag+`"`)
	http.ServeContent(w, r, clean, fi.ModTime(), f)
}

// serveGzip answers with f gzipped; false when it could not, with nothing
// written.
func (s *Service) serveGzip(w http.ResponseWriter, r *http.Request, clean, etag string, asset bool, fi fs.FileInfo, f *os.File) bool {
	var body io.ReadSeeker
	var size int64
	if asset {
		if gz, err := os.Open(f.Name() + ".gz"); err == nil {
			defer gz.Close()
			if gfi, err := gz.Stat(); err == nil && gfi.Mode().IsRegular() && gfi.Size() > 0 {
				body, size = gz, gfi.Size()
			}
		}
	}
	if body == nil {
		b, err := s.gzips.get(clean+"\x00"+etag, f)
		if err != nil {
			return false
		}
		body, size = bytes.NewReader(b), int64(len(b))
	}
	h := w.Header()
	h.Set("Content-Encoding", "gzip")
	h.Set("ETag", `"`+etag+`-gzip"`)
	// ServeContent leaves the length out of encoded content. A failed
	// precondition (412) has no body, so no length then.
	if r.Header.Get("If-Match") == "" && r.Header.Get("If-Unmodified-Since") == "" {
		h.Set("Content-Length", strconv.FormatInt(size, 10))
	}
	http.ServeContent(w, r, clean, fi.ModTime(), body)
	return true
}

// acceptsGzip reads Accept-Encoding: gzip, or *, with a q above 0.
func acceptsGzip(r *http.Request) bool {
	star := false
	for _, v := range r.Header.Values("Accept-Encoding") {
		for _, part := range strings.Split(v, ",") {
			coding, params, _ := strings.Cut(part, ";")
			ok := true
			if k, q, found := strings.Cut(params, "="); found && strings.EqualFold(strings.TrimSpace(k), "q") {
				n, err := strconv.ParseFloat(strings.TrimSpace(q), 64)
				ok = err == nil && n > 0
			}
			switch strings.ToLower(strings.TrimSpace(coding)) {
			case "gzip":
				return ok
			case "*":
				star = ok
			}
		}
	}
	return star
}

// gzipCacheBytes bounds gzipCache; a whole web client gzips to about 2.5 MB.
const gzipCacheBytes = 16 << 20

// gzipCache keeps files compressed on the fly, by content.
type gzipCache struct {
	mu    sync.Mutex // held while compressing, so a file is compressed once
	files map[string][]byte
	bytes int
}

func (c *gzipCache) get(key string, f io.Reader) ([]byte, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if b, ok := c.files[key]; ok {
		return b, nil
	}
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := io.Copy(zw, f); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	if c.files == nil || c.bytes+buf.Len() > gzipCacheBytes {
		c.files, c.bytes = map[string][]byte{}, 0
	}
	c.files[key] = buf.Bytes()
	c.bytes += buf.Len()
	return buf.Bytes(), nil
}

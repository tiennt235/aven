package machines

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
)

// The web client (apps/web) a remote daemon serves to paired phones: the
// host uploads the bundle it serves itself to ~/.aven/web/<version>/ next
// to the avend it uploads, so remote access works on a remote without
// copying files by hand (docs/remote-access.md).

// remoteWebDir is where versions of the web client live on a remote,
// relative to $HOME so the remote shell expands it.
const remoteWebDir = "$HOME/.aven/web"

// webMarker in a version's directory holds the sha256 of the bundle it was
// unpacked from: the upload is skipped when it matches, and prune removes
// only directories that have it (files put in ~/.aven/web by hand stay).
const webMarker = ".aven-web-sha256"

// RemoteWebDir is the directory a remote daemon of version serves the web
// client from, under its data dir (~/.aven).
func RemoteWebDir(dataDir, version string) string {
	return filepath.Join(dataDir, "web", safeVersion(version))
}

// webBundle packs dir into a gzip tar, the same bytes for the same files
// (sorted, no times or owners), so its sha256 identifies the content.
// Only regular files and directories are packed, without the .gz copies the
// web build puts next to assets: they do not compress again and would
// nearly double the upload, and the remote daemon makes its own.
func webBundle(dir string) ([]byte, error) {
	if fi, err := os.Stat(filepath.Join(dir, "index.html")); err != nil || fi.IsDir() {
		return nil, fmt.Errorf("no web client in %s", dir)
	}
	var buf bytes.Buffer
	gz, _ := gzip.NewWriterLevel(&buf, gzip.BestCompression)
	tw := tar.NewWriter(gz)
	epoch := time.Unix(0, 0)
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, err := filepath.Rel(dir, p)
		if err != nil || rel == "." {
			return err
		}
		name := filepath.ToSlash(rel)
		if strings.HasPrefix(name, "assets/") && strings.HasSuffix(name, ".gz") {
			return nil
		}
		switch {
		case d.IsDir():
			return tw.WriteHeader(&tar.Header{Typeflag: tar.TypeDir, Name: name + "/", Mode: 0o755, ModTime: epoch, Format: tar.FormatPAX})
		case d.Type().IsRegular():
			data, err := os.ReadFile(p)
			if err != nil {
				return err
			}
			if err := tw.WriteHeader(&tar.Header{Typeflag: tar.TypeReg, Name: name, Mode: 0o644, Size: int64(len(data)), ModTime: epoch, Format: tar.FormatPAX}); err != nil {
				return err
			}
			_, err = tw.Write(data)
			return err
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if err := tw.Close(); err != nil {
		return nil, err
	}
	if err := gz.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

// ensureWebClient uploads the host's web client to the remote's
// ~/.aven/web/<version>/ unless that directory already came from the same
// bundle. Without a web client on the host (a dev build that has none)
// it does nothing: the remote then serves ~/.aven/web, if anyone put one
// there.
func (s *Service) ensureWebClient(ctx context.Context, c *ssh.Client, progress func(string)) error {
	if s.opts.WebDir == "" {
		return nil
	}
	w, err := s.webClientBundle()
	if err != nil {
		return nil
	}
	check := fmt.Sprintf(`cat "%s" 2>/dev/null || true`, s.remoteWebMarker())
	if got, err := run(ctx, c, check, nil); err == nil && strings.TrimSpace(string(got)) == w.sum {
		return nil
	}
	progress("uploading web client")
	return uploadWebClient(ctx, c, safeVersion(s.opts.Version), w.bundle, w.sum)
}

// defaultWebDelay is how long after a connect the web client goes up: the
// first listings go first, not queued behind megabytes on the same link.
const defaultWebDelay = 5 * time.Second

// syncWebClient runs after a connect: it uploads the host's web client
// unless the remote has it (have: the marker the connect's probe read),
// then prunes old versions (keeping this one and running, the version
// the remote daemon runs). It stops when done closes (the connection went).
func (s *Service) syncWebClient(c *ssh.Client, done <-chan struct{}, have, running string) {
	if s.opts.WebDir == "" {
		return
	}
	base := s.base
	if base == nil {
		base = context.Background()
	}
	ctx, cancel := context.WithCancel(base)
	defer cancel()
	go func() {
		select {
		case <-done:
			cancel()
		case <-ctx.Done():
		}
	}()
	w, err := s.webClientBundle()
	if err != nil {
		return
	}
	if have != w.sum {
		select {
		case <-ctx.Done():
			return
		case <-time.After(s.webDelay):
		}
		if err := uploadWebClient(ctx, c, safeVersion(s.opts.Version), w.bundle, w.sum); err != nil {
			if ctx.Err() == nil {
				s.logger().Warn("remote web client not updated", "err", err)
			}
			return
		}
	}
	if err := pruneWebClients(ctx, c, s.opts.Version, running); err != nil && ctx.Err() == nil {
		s.logger().Warn("prune remote web clients", "err", err)
	}
}

// remoteWebMarker is the remote path of this version's web client marker.
func (s *Service) remoteWebMarker() string {
	return remoteWebDir + "/" + safeVersion(s.opts.Version) + "/" + webMarker
}

// webPack is the web client packed for upload, and what it was packed from.
type webPack struct {
	stamp  string // the files' names, sizes and times (webStamp)
	bundle []byte
	sum    string
	err    error
}

// webClientBundle packs WebDir (webBundle) once per content: packing at
// the best compression takes about a second for a few megabytes, too long
// to repeat on every connect. Files that change on disk (a dev build) are
// packed again.
func (s *Service) webClientBundle() (*webPack, error) {
	stamp, err := webStamp(s.opts.WebDir)
	if err != nil {
		return nil, err
	}
	s.webMu.Lock()
	defer s.webMu.Unlock()
	if s.web != nil && s.web.stamp == stamp {
		return s.web, s.web.err
	}
	w := &webPack{stamp: stamp}
	if w.bundle, w.err = webBundle(s.opts.WebDir); w.err == nil {
		sum := sha256.Sum256(w.bundle)
		w.sum = hex.EncodeToString(sum[:])
	}
	s.web = w
	return w, w.err
}

// webStamp sums up dir's regular files by name, size and modification
// time: cheap to read, and it changes whenever the bundle would.
func webStamp(dir string) (string, error) {
	h := sha256.New()
	err := filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.Type().IsRegular() && !d.IsDir() {
			return nil
		}
		fi, err := d.Info()
		if err != nil {
			return err
		}
		fmt.Fprintf(h, "%s\x00%d\x00%d\x00%t\n", p, fi.Size(), fi.ModTime().UnixNano(), d.IsDir())
		return nil
	})
	return hex.EncodeToString(h.Sum(nil)), err
}

// uploadWebClient sends bundle to the remote, which checks it against
// want before unpacking it into a temp directory and renaming that to
// ~/.aven/web/<version>: a half-written or corrupted upload never
// replaces a good one.
func uploadWebClient(ctx context.Context, c *ssh.Client, version string, bundle []byte, want string) error {
	script := fmt.Sprintf(`set -e
w="%[1]s"; d="$w/%[2]s"; t="$w/.tmp.$$"
mkdir -p "$w"; rm -rf "$t" "$t.tgz"; mkdir "$t"
trap "rm -rf \"$t\" \"$t.tgz\"" EXIT
cat > "$t.tgz"
s=$( (sha256sum "$t.tgz" 2>/dev/null || shasum -a 256 "$t.tgz") | cut -d" " -f1)
if [ "$s" != "%[3]s" ]; then echo "checksum mismatch" >&2; exit 3; fi
gzip -dc "$t.tgz" | tar -xf - -C "$t"
printf "%%s\n" "%[3]s" > "$t/%[4]s"
if [ -e "$d" ]; then mv "$d" "$w/.old.$$"; fi
mv "$t" "$d"
rm -rf "$w/.old.$$"`, remoteWebDir, version, want, webMarker)
	if _, err := run(ctx, c, script, bytes.NewReader(bundle)); err != nil {
		return fmt.Errorf("upload web client: %w", err)
	}
	return nil
}

// pruneWebClients removes the web client versions in ~/.aven/web other
// than keep (this host's version and the version the remote's daemon
// runs, which an older daemon kept for its running sessions still
// serves), and temp directories an interrupted upload left over an hour
// ago. Only directories with the marker go: a web client copied into
// ~/.aven/web by hand is kept.
func pruneWebClients(ctx context.Context, c *ssh.Client, keep ...string) error {
	var cases []string
	for _, k := range keep {
		cases = append(cases, fmt.Sprintf(`"$w/%s"`, safeVersion(k)))
	}
	script := fmt.Sprintf(`w="%s"; [ -d "$w" ] || exit 0
for e in "$w"/*; do
  [ -d "$e" ] && [ -f "$e/%s" ] || continue
  case "$e" in %s) continue;; esac
  rm -rf "$e"
done
find "$w" -maxdepth 1 \( -name ".tmp.*" -o -name ".old.*" \) -mmin +60 -exec rm -rf {} + 2>/dev/null
exit 0`, remoteWebDir, webMarker, strings.Join(cases, "|"))
	_, err := run(ctx, c, script, nil)
	return err
}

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
// Only regular files and directories are packed.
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
	bundle, err := webBundle(s.opts.WebDir)
	if err != nil {
		return nil
	}
	sum := sha256.Sum256(bundle)
	want := hex.EncodeToString(sum[:])
	check := fmt.Sprintf(`cat "%s/%s/%s" 2>/dev/null || true`, remoteWebDir, safeVersion(s.opts.Version), webMarker)
	if got, err := run(ctx, c, check, nil); err == nil && strings.TrimSpace(string(got)) == want {
		return nil
	}
	progress("uploading web client")
	return uploadWebClient(ctx, c, safeVersion(s.opts.Version), bundle, want)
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

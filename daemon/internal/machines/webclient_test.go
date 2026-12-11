package machines

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"

	"github.com/tiennt235/aven/daemon/internal/sshx"
)

// fakeWebClient writes a small web client into dir.
func fakeWebClient(t *testing.T, dir, marker string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeFile(t, filepath.Join(dir, "index.html"), []byte("<!doctype html><title>"+marker+"</title>"), 0o644)
	writeFile(t, filepath.Join(dir, "assets", "app-1234.js"), []byte("console.log('"+marker+"')"), 0o644)
}

func TestWebBundleIsStable(t *testing.T) {
	dir := t.TempDir()
	if _, err := webBundle(dir); err == nil {
		t.Fatal("bundled a directory without index.html")
	}
	fakeWebClient(t, dir, "v1")
	a, err := webBundle(dir)
	if err != nil {
		t.Fatal(err)
	}
	// Touching files changes nothing; their content does.
	now := time.Now().Add(time.Hour)
	os.Chtimes(filepath.Join(dir, "index.html"), now, now)
	b, _ := webBundle(dir)
	if !bytes.Equal(a, b) {
		t.Fatal("same files, different bundle")
	}
	gz, err := gzip.NewReader(bytes.NewReader(a))
	if err != nil {
		t.Fatal(err)
	}
	tr := tar.NewReader(gz)
	var names []string
	for {
		h, err := tr.Next()
		if err == io.EOF {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		names = append(names, h.Name)
	}
	if strings.Join(names, " ") != "assets/ assets/app-1234.js index.html" {
		t.Fatalf("bundle holds %v", names)
	}
}

// sshClient connects to the fixture's sshd as the test user.
func sshClient(t *testing.T, fx *sshdFixture) *ssh.Client {
	t.Helper()
	t.Setenv("SSH_AUTH_SOCK", "")
	c, err := (&sshx.Dialer{SSHDir: fx.sshDir}).Dial(context.Background(), sshx.Target{Host: "testbox"})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { c.Close() })
	return c
}

func TestWebClientUploadSkipMismatchPrune(t *testing.T) {
	if testing.Short() {
		t.Skip("needs sshd")
	}
	root, err := os.MkdirTemp("", "avw")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	fx := testSSHD(t, root)
	c := sshClient(t, fx)
	ctx := context.Background()
	web := filepath.Join(fx.remoteHome, ".aven", "web")

	hostWeb := filepath.Join(root, "hostweb")
	fakeWebClient(t, hostWeb, "v2")
	svc := &Service{opts: Options{Version: "2.0.0", WebDir: hostWeb}}
	var progress []string
	note := func(s string) { progress = append(progress, s) }

	// First connect: uploaded and unpacked into ~/.aven/web/<version>.
	if err := svc.ensureWebClient(ctx, c, note); err != nil {
		t.Fatal(err)
	}
	if !slices.Contains(progress, "uploading web client") {
		t.Fatalf("progress %q", progress)
	}
	got, err := os.ReadFile(filepath.Join(web, "2.0.0", "assets", "app-1234.js"))
	if err != nil || string(got) != "console.log('v2')" {
		t.Fatalf("unpacked asset %q: %v", got, err)
	}
	if RemoteWebDir(filepath.Join(fx.remoteHome, ".aven"), "2.0.0") != filepath.Join(web, "2.0.0") {
		t.Fatal("RemoteWebDir is not where the upload went")
	}

	// Present: skipped.
	progress = nil
	if err := svc.ensureWebClient(ctx, c, note); err != nil || len(progress) != 0 {
		t.Fatalf("second connect: %v, progress %q", err, progress)
	}

	// Same version, new files (a dev build): replaced as a whole.
	os.Remove(filepath.Join(hostWeb, "assets", "app-1234.js"))
	writeFile(t, filepath.Join(hostWeb, "assets", "app-5678.js"), []byte("new"), 0o644)
	progress = nil
	if err := svc.ensureWebClient(ctx, c, note); err != nil || len(progress) != 1 {
		t.Fatalf("changed bundle: %v, progress %q", err, progress)
	}
	if _, err := os.Stat(filepath.Join(web, "2.0.0", "assets", "app-1234.js")); !os.IsNotExist(err) {
		t.Fatal("old file left in the replaced version")
	}

	// A bundle that does not match its checksum is refused and changes
	// nothing.
	bundle, _ := webBundle(hostWeb)
	sum := sha256.Sum256([]byte("something else"))
	err = uploadWebClient(ctx, c, "3.0.0", bundle, hex.EncodeToString(sum[:]))
	if err == nil || !strings.Contains(err.Error(), "checksum mismatch") {
		t.Fatalf("mismatched upload: %v", err)
	}
	entries, _ := os.ReadDir(web)
	var left []string
	for _, e := range entries {
		left = append(left, e.Name())
	}
	if strings.Join(left, " ") != "2.0.0" {
		t.Fatalf("after a refused upload ~/.aven/web holds %v", left)
	}

	// Prune: older versions go; the kept ones and files put there by hand
	// stay.
	for _, v := range []string{"1.0.0", "1.5.0"} {
		(&Service{opts: Options{Version: v, WebDir: hostWeb}}).ensureWebClient(ctx, c, func(string) {})
	}
	writeFile(t, filepath.Join(web, "index.html"), []byte("by hand"), 0o644)
	if err := os.MkdirAll(filepath.Join(web, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := pruneWebClients(ctx, c, "2.0.0", "1.5.0"); err != nil {
		t.Fatal(err)
	}
	entries, _ = os.ReadDir(web)
	left = nil
	for _, e := range entries {
		left = append(left, e.Name())
	}
	if strings.Join(left, " ") != "1.5.0 2.0.0 assets index.html" {
		t.Fatalf("after prune ~/.aven/web holds %v", left)
	}
}

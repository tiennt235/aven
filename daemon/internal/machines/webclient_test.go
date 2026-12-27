package machines

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fakeWebClient writes a small web client into dir.
func fakeWebClient(t *testing.T, dir, marker string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(dir, "assets"), 0o755); err != nil {
		t.Fatal(err)
	}
	writeTestFile(t, filepath.Join(dir, "index.html"), []byte("<!doctype html><title>"+marker+"</title>"), 0o644)
	writeTestFile(t, filepath.Join(dir, "assets", "app-1234.js"), []byte("console.log('"+marker+"')"), 0o644)
}

func TestWebBundleIsStable(t *testing.T) {
	dir := t.TempDir()
	if _, err := webBundle(dir); err == nil {
		t.Fatal("bundled a directory without index.html")
	}
	fakeWebClient(t, dir, "v1")
	os.WriteFile(filepath.Join(dir, "assets", "app-1234.js.gz"), []byte("precompressed"), 0o644) // stays here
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

// writeTestFile writes b to path with mode (all platforms; e2e_test.go's
// writeFile is unix-only).
func writeTestFile(t *testing.T, path string, b []byte, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(path, b, mode); err != nil {
		t.Fatal(err)
	}
}

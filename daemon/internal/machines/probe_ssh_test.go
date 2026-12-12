//go:build !windows

package machines

import (
	"bytes"
	"context"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"testing"
)

// One round trip tells the platform, what the remote has of this version
// and whether it has gzip; the binary goes up compressed or plain and
// lands the same.
func TestProbeAndUploadBinary(t *testing.T) {
	if testing.Short() {
		t.Skip("needs sshd")
	}
	root, err := os.MkdirTemp("", "avp")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { os.RemoveAll(root) })
	fx := testSSHD(t, root)
	c := sshClient(t, fx)
	ctx := context.Background()

	binDir := filepath.Join(root, "bin")
	marker := filepath.Join(fx.remoteHome, ".aven", "web", "1.2.3", webMarker)
	// Compressible, like a binary, and big enough to stream in pieces.
	data := bytes.Repeat([]byte("avend build \x00\x01\x02 "), 200_000)
	mkdirs(t, filepath.Join(binDir, runtime.GOOS+"-"+runtime.GOARCH), filepath.Dir(marker))
	writeFile(t, filepath.Join(binDir, runtime.GOOS+"-"+runtime.GOARCH, "avend"), data, 0o755)
	svc := &Service{opts: Options{Version: "1.2.3", BinaryDir: binDir}}
	bin := svc.remoteBinary()
	onRemote := filepath.Join(fx.remoteHome, ".aven", "bin", "avend-1.2.3")

	pr, err := probeRemote(ctx, c, bin, svc.remoteWebMarker())
	if err != nil {
		t.Fatal(err)
	}
	if pr.goos != runtime.GOOS || pr.goarch != runtime.GOARCH || pr.binSum != "" || pr.webSum != "" || !pr.gzip {
		t.Fatalf("probe of an empty remote = %+v", pr)
	}

	for _, gz := range []bool{true, false} {
		os.Remove(onRemote)
		pr.gzip, pr.binSum = gz, ""
		var progress []string
		if err := svc.ensureBinary(ctx, c, pr, bin, func(s string) { progress = append(progress, s) }); err != nil {
			t.Fatalf("gzip %v: %v", gz, err)
		}
		got, err := os.ReadFile(onRemote)
		if err != nil || !bytes.Equal(got, data) || !slices.Contains(progress, "uploading avend") {
			t.Fatalf("gzip %v: uploaded %d bytes (want %d), progress %q, err %v", gz, len(got), len(data), progress, err)
		}
	}

	writeFile(t, marker, []byte("abc123\n"), 0o644)
	pr, err = probeRemote(ctx, c, bin, svc.remoteWebMarker())
	if err != nil {
		t.Fatal(err)
	}
	b, err := svc.build(runtime.GOOS, runtime.GOARCH)
	if err != nil {
		t.Fatal(err)
	}
	if pr.binSum != b.sum || pr.webSum != "abc123" {
		t.Fatalf("probe after the upload = %+v, want binary %s", pr, b.sum)
	}
	// What the remote has: nothing to send.
	if err := svc.ensureBinary(ctx, c, pr, bin, func(s string) { t.Fatalf("progress %q for a binary the remote has", s) }); err != nil {
		t.Fatal(err)
	}
}

func TestParsePlatform(t *testing.T) {
	for in, want := range map[string]string{"Linux x86_64\n": "linux/amd64", "Darwin arm64": "darwin/arm64", "Linux aarch64": "linux/arm64"} {
		goos, goarch, err := parsePlatform(in)
		if err != nil || goos+"/"+goarch != want {
			t.Errorf("parsePlatform(%q) = %s/%s, %v", in, goos, goarch, err)
		}
	}
	for _, in := range []string{"", "FreeBSD amd64", "Linux riscv64", "MINGW64_NT x86_64 extra"} {
		if _, _, err := parsePlatform(in); err == nil || !isPermanent(err) {
			t.Errorf("parsePlatform(%q): err %v, want a permanent error", in, err)
		}
	}
}

func mkdirs(t *testing.T, dirs ...string) {
	t.Helper()
	for _, d := range dirs {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
}

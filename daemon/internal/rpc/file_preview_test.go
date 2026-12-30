package rpc_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/files"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// open_file_preview for a paired device: a path on the origin it is
// connected to, served with an opaque origin, and gone once it is unpaired.
func TestOpenFilePreviewForADevice(t *testing.T) {
	dir := t.TempDir()
	page := filepath.Join(dir, "site", "a.html")
	if err := os.MkdirAll(filepath.Dir(page), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(page, []byte("<h1>hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	bus := events.New()
	srv := rpc.NewTestServer(t)
	svc := files.New(bus, files.Options{})
	t.Cleanup(svc.Close)
	svc.Register(srv)
	req := &avenv1.ClientFrame{Call: &avenv1.ClientFrame_OpenFilePreview{OpenFilePreview: &avenv1.OpenFilePreviewRequest{Path: page, Root: filepath.Dir(page)}}}

	local := rpc.StartTest(t, srv).Call(req).GetFilePreview()
	if !strings.HasPrefix(local.GetUrl(), "http://127.0.0.1:") {
		t.Fatalf("local url = %q", local.GetUrl())
	}
	dev := rpc.StartDeviceTest(t, srv, rpc.Origin{DeviceID: "dev_1"}).Call(req).GetFilePreview()
	if !strings.HasPrefix(dev.GetUrl(), "/preview/") || !strings.HasSuffix(dev.GetUrl(), "/a.html") {
		t.Fatalf("device url = %q", dev.GetUrl())
	}
	get := func(path string, paired bool) (*http.Response, string) {
		rec := httptest.NewRecorder()
		svc.ServePreview(rec, httptest.NewRequest(http.MethodGet, path, nil), func(id string) bool { return paired && id == "dev_1" })
		b, _ := io.ReadAll(rec.Result().Body)
		return rec.Result(), string(b)
	}
	resp, body := get(dev.GetUrl(), true)
	if resp.StatusCode != 200 || body != "<h1>hi" {
		t.Fatalf("device page: %d %q", resp.StatusCode, body)
	}
	csp := resp.Header.Get("Content-Security-Policy")
	if !strings.HasPrefix(csp, "sandbox ") || strings.Contains(csp, "allow-same-origin") || strings.Contains(csp, "escape-sandbox") {
		t.Errorf("a page beside the web client must have an opaque origin: %q", csp)
	}
	if resp, _ := get(dev.GetUrl(), false); resp.StatusCode != 404 {
		t.Errorf("after unpairing = %d", resp.StatusCode)
	}
	// The device's token is no good on the loopback listener.
	base := local.GetUrl()[:strings.Index(local.GetUrl(), "/preview/")]
	r, err := http.Get(base + dev.GetUrl())
	if err != nil {
		t.Fatal(err)
	}
	r.Body.Close()
	if r.StatusCode != 404 {
		t.Errorf("device token on loopback = %d", r.StatusCode)
	}
}

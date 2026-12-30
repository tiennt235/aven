package access

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/files"
)

// A paired device opens an HTML file: the page is served beside the web
// client without a cookie, cannot act as the web client, and ends with the
// pairing.
func TestDevicePreview(t *testing.T) {
	fsvc := files.New(events.New(), files.Options{})
	t.Cleanup(fsvc.Close)
	f := newFixture(t, Options{Preview: fsvc.ServePreview})
	fsvc.Register(f.svc.srv)
	origin := f.enable()
	code, resp := pair(t, http.DefaultClient, origin, pairRequest{Code: f.pairing().GetCode(), Name: "phone", ReturnToken: true})
	if code != 200 {
		t.Fatalf("pair: %d %+v", code, resp)
	}

	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "a.html"), []byte("<h1>hi"), 0o644); err != nil {
		t.Fatal(err)
	}
	ws, _, err := dialRPC(origin, http.Header{"Origin": {origin}}, "aven.v1", tokenProtocolPrefix+resp.Token)
	if err != nil {
		t.Fatal(err)
	}
	defer ws.CloseNow()
	p := call(t, ws, &avenv1.ClientFrame{Id: 1, Call: &avenv1.ClientFrame_OpenFilePreview{OpenFilePreview: &avenv1.OpenFilePreviewRequest{Path: filepath.Join(dir, "a.html"), Root: dir}}}).GetFilePreview()
	if !strings.HasPrefix(p.GetUrl(), "/preview/") {
		t.Fatalf("url = %q", p.GetUrl())
	}
	get := func(path string) (*http.Response, string) {
		t.Helper()
		r, err := http.Get(origin + path)
		if err != nil {
			t.Fatal(err)
		}
		defer r.Body.Close()
		b, _ := io.ReadAll(r.Body)
		return r, string(b)
	}
	r, body := get(p.GetUrl())
	if r.StatusCode != 200 || body != "<h1>hi" {
		t.Fatalf("page: %d %q", r.StatusCode, body)
	}
	if csp := r.Header.Get("Content-Security-Policy"); !strings.HasPrefix(csp, "sandbox") || strings.Contains(csp, "allow-same-origin") {
		t.Errorf("csp = %q", csp)
	}
	if r, _ := get("/preview/nope/a.html"); r.StatusCode != 404 {
		t.Errorf("no token: %d", r.StatusCode)
	}

	// What the sandboxed page's scripts would send, with the device's cookie.
	_, hr, err := dialRPC(origin, http.Header{"Origin": {"null"}, "Cookie": {CookieName + "=" + resp.Token}})
	if err == nil || hr == nil || hr.StatusCode != http.StatusForbidden {
		t.Errorf("a preview page reached /rpc: %v %v", hr, err)
	}

	if err := f.svc.RevokeDevice(t.Context(), resp.DeviceID); err != nil {
		t.Fatal(err)
	}
	if r, _ := get(p.GetUrl()); r.StatusCode != 404 {
		t.Errorf("after revoking: %d", r.StatusCode)
	}
}

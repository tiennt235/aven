package files

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func previewReq(machine, path, root string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_OpenFilePreview{OpenFilePreview: &avenv1.OpenFilePreviewRequest{MachineId: machine, Path: path, Root: root}}}
}

func opened(t *testing.T, c *rpc.TestClient, machine, path, root string) *avenv1.FilePreview {
	t.Helper()
	return wantOK(t, c.Call(previewReq(machine, path, root))).GetFilePreview()
}

// httpGet follows no redirect and sends the path as given.
func httpGet(t *testing.T, url string, header ...string) (*http.Response, string) {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, url, nil)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i+1 < len(header); i += 2 {
		if header[i] == "Host" {
			req.Host = header[i+1]
		}
		req.Header.Set(header[i], header[i+1])
	}
	hc := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := hc.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	return resp, string(b)
}

// site is a home folder with a project "app" and things beside it.
func site(t *testing.T) (home, root string) {
	t.Helper()
	home = t.TempDir()
	setHome(t, home)
	root = filepath.Join(home, "app")
	for name, text := range map[string]string{
		"app/docs/báo cáo.html":      `<link rel=stylesheet href="../css/a.css"><h1>hi</h1>`,
		"app/css/a.css":              "h1{color:red}",
		"app/js/m.mjs":               "export {}",
		"app/sub/index.html":         "sub",
		"app/empty/x.txt":            "x",
		"app/.env":                   "SECRET=1",
		"app/.git/config":            "[core]",
		"app/.out/report/index.html": "report",
		"app/.out/report/r.css":      "r{}",
		"app/.out/.key":              "k",
		"secret.txt":                 "outside",
		"page.html":                  "home page",
	} {
		mustWrite(t, filepath.Join(home, filepath.FromSlash(name)), text, 0o644)
	}
	return home, root
}

func TestPreviewServesTheFolder(t *testing.T) {
	home, root := site(t)
	c, _, _ := start(t, Options{})
	page := filepath.Join(root, "docs", "báo cáo.html")
	p := opened(t, c, "", page, root)
	if !strings.HasPrefix(p.Url, "http://127.0.0.1:") || !strings.HasPrefix(p.Url, p.BaseUrl) || p.Root != root {
		t.Fatalf("preview = %v", p)
	}
	resp, body := httpGet(t, p.Url)
	if resp.StatusCode != 200 || !strings.Contains(body, "<h1>hi") || resp.Header.Get("Content-Type") != "text/html; charset=utf-8" {
		t.Fatalf("page: %d %q %v", resp.StatusCode, body, resp.Header)
	}
	if resp.Header.Get("Referrer-Policy") != "no-referrer" || resp.Header.Get("X-Content-Type-Options") != "nosniff" {
		t.Errorf("headers = %v", resp.Header)
	}
	if again := opened(t, c, "", page, root); again.Url != p.Url {
		t.Errorf("a second open gave another URL: %s", again.Url)
	}

	for _, tc := range []struct {
		name, path string
		status     int
		body, typ  string
	}{
		{"relative css", "css/a.css", 200, "h1{color:red}", "text/css; charset=utf-8"},
		{"module script", "js/m.mjs", 200, "export {}", "text/javascript; charset=utf-8"},
		{"folder with an index", "sub/", 200, "sub", ""},
		{"folder without its slash", "sub", 302, "", ""},
		{"no listing", "empty/", 404, "", ""},
		{"no root listing", "", 404, "", ""},
		{"missing", "favicon.ico", 404, "", ""},
		{"bare name of a file elsewhere", "a.css", 404, "", ""},
		{"git prefix", "a/css/a.css", 404, "", ""},
		{"dot dot", "../secret.txt", 404, "", ""},
		{"encoded dot dot", "%2e%2e/secret.txt", 404, "", ""},
		{"encoded slash", "..%2fsecret.txt", 404, "", ""},
		{"deep dot dot", "docs/..%2f..%2fsecret.txt", 404, "", ""},
		{"backslashes", `..%5csecret.txt`, 404, "", ""},
		{"absolute", "%2fetc%2fpasswd", 404, "", ""},
		{"nul", "css%00/a.css", 404, "", ""},
		{"hidden file", ".env", 404, "", ""},
		{"git", ".git/config", 404, "", ""},
		{"hidden folder", ".out/report/index.html", 404, "", ""},
	} {
		resp, body := httpGet(t, p.BaseUrl+tc.path)
		if resp.StatusCode != tc.status || (tc.status == 200 && body != tc.body) || (tc.typ != "" && resp.Header.Get("Content-Type") != tc.typ) {
			t.Errorf("%s: %d %q %s", tc.name, resp.StatusCode, body, resp.Header.Get("Content-Type"))
		}
		if strings.Contains(body, "outside") || strings.Contains(body, "SECRET") {
			t.Errorf("%s leaked %q", tc.name, body)
		}
	}

	// A page in a hidden folder reaches that folder, and no other hidden one.
	h := opened(t, c, "", filepath.Join(root, ".out", "report", "index.html"), root)
	for path, want := range map[string]int{".out/report/r.css": 200, "css/a.css": 200, ".out/.key": 404, ".env": 404} {
		if resp, _ := httpGet(t, h.BaseUrl+path); resp.StatusCode != want {
			t.Errorf("from .out: %s = %d, want %d", path, resp.StatusCode, want)
		}
	}

	// Outside the root the file's own folder is served; the home folder never is.
	if o := opened(t, c, "", filepath.Join(root, "sub", "index.html"), filepath.Join(root, "docs")); o.Root != filepath.Join(root, "sub") {
		t.Errorf("root = %s", o.Root)
	}
	for _, r := range []string{"", home, filepath.Dir(home)} {
		o := opened(t, c, "", filepath.Join(home, "page.html"), r)
		if resp, body := httpGet(t, o.Url); resp.StatusCode != 200 || body != "home page" {
			t.Errorf("home page: %d %q", resp.StatusCode, body)
		}
		if resp, _ := httpGet(t, o.BaseUrl+"secret.txt"); resp.StatusCode != 404 {
			t.Errorf("a page in the home folder reads its files: %d", resp.StatusCode)
		}
	}
}

func TestPreviewNeedsItsToken(t *testing.T) {
	_, root := site(t)
	c, _, svc := start(t, Options{})
	now := time.Now()
	svc.previews.now = func() time.Time { return now }
	p := opened(t, c, "", filepath.Join(root, "sub", "index.html"), root)
	origin := p.BaseUrl[:strings.Index(p.BaseUrl, PreviewPath)]
	for _, path := range []string{"/", "/preview/", "/preview/sub/index.html", "/preview//sub/index.html", "/preview/" + strings.Repeat("A", 43) + "/sub/index.html", "/rpc"} {
		if resp, _ := httpGet(t, origin+path); resp.StatusCode != 404 {
			t.Errorf("%s = %d", path, resp.StatusCode)
		}
	}
	if resp, _ := httpGet(t, p.Url, "Host", "evil.example"); resp.StatusCode != 404 {
		t.Errorf("another host name = %d", resp.StatusCode)
	}
	resp, err := http.Post(p.Url, "text/plain", strings.NewReader("x"))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Errorf("POST = %d", resp.StatusCode)
	}

	// The local app's token is no good on the remote access listener.
	rec := httptest.NewRecorder()
	svc.ServePreview(rec, httptest.NewRequest(http.MethodGet, strings.TrimPrefix(p.Url, origin), nil), func(string) bool { return true })
	if rec.Code != 404 {
		t.Errorf("local token for a device = %d", rec.Code)
	}

	now = now.Add(previewIdle + time.Minute)
	if resp, _ := httpGet(t, p.Url); resp.StatusCode != 404 {
		t.Errorf("after a day unused = %d", resp.StatusCode)
	}
}

func TestPreviewRevalidatesAndRanges(t *testing.T) {
	_, root := site(t)
	c, _, _ := start(t, Options{})
	file := filepath.Join(root, "sub", "index.html")
	p := opened(t, c, "", file, root)
	resp, _ := httpGet(t, p.Url)
	tag := resp.Header.Get("ETag")
	if tag == "" || resp.Header.Get("Cache-Control") != "no-cache" {
		t.Fatalf("headers = %v", resp.Header)
	}
	if resp, _ := httpGet(t, p.Url, "If-None-Match", tag); resp.StatusCode != http.StatusNotModified {
		t.Errorf("unchanged = %d", resp.StatusCode)
	}
	mustWrite(t, file, "changed", 0o644)
	if resp, body := httpGet(t, p.Url, "If-None-Match", tag); resp.StatusCode != 200 || body != "changed" {
		t.Errorf("changed = %d %q", resp.StatusCode, body)
	}
	if resp, body := httpGet(t, p.Url, "Range", "bytes=2-4"); resp.StatusCode != http.StatusPartialContent || body != "ang" {
		t.Errorf("range = %d %q", resp.StatusCode, body)
	}
}

func TestPreviewSymlinks(t *testing.T) {
	skipOnWindows(t, "symlinks")
	home, root := site(t)
	for link, target := range map[string]string{
		"out.txt": filepath.Join(home, "secret.txt"), "up": home, "in.css": filepath.Join(root, "css", "a.css"), "out.html": filepath.Join(home, "page.html"),
	} {
		if err := os.Symlink(target, filepath.Join(root, link)); err != nil {
			t.Fatal(err)
		}
	}
	c, _, _ := start(t, Options{})
	p := opened(t, c, "", filepath.Join(root, "sub", "index.html"), root)
	for path, want := range map[string]int{"in.css": 200, "out.txt": 404, "up/secret.txt": 404} {
		if resp, _ := httpGet(t, p.BaseUrl+path); resp.StatusCode != want {
			t.Errorf("%s = %d, want %d", path, resp.StatusCode, want)
		}
	}
	wantErr(t, c.Call(previewReq("", filepath.Join(root, "out.html"), root)), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "no such file")
}

func TestPreviewOfARemoteFile(t *testing.T) {
	skipOnWindows(t, "remote paths start with /")
	_, root := site(t)
	c, _, _ := start(t, Options{Remote: newFakeRemote(t, 0)})
	// More than one chunk.
	big := strings.Repeat("0123456789abcdef", chunkSize/16+10)
	mustWrite(t, filepath.Join(root, "big.js"), big, 0o644)
	p := opened(t, c, "m1", filepath.Join(root, "docs", "báo cáo.html"), root)
	if resp, body := httpGet(t, p.Url); resp.StatusCode != 200 || !strings.Contains(body, "<h1>hi") {
		t.Fatalf("page: %d %q", resp.StatusCode, body)
	}
	if resp, body := httpGet(t, p.BaseUrl+"css/a.css"); resp.StatusCode != 200 || body != "h1{color:red}" {
		t.Errorf("css: %d %q", resp.StatusCode, body)
	}
	if resp, body := httpGet(t, p.BaseUrl+"big.js"); resp.StatusCode != 200 || body != big {
		t.Errorf("big: %d, %d bytes of %d", resp.StatusCode, len(body), len(big))
	}
	for _, path := range []string{"..%2fsecret.txt", ".env"} {
		if resp, _ := httpGet(t, p.BaseUrl+path); resp.StatusCode != 404 {
			t.Errorf("%s = %d", path, resp.StatusCode)
		}
	}
	wantErr(t, c.Call(previewReq("nope", filepath.Join(root, "docs", "x.html"), root)), avenv1.ErrorCode_ERROR_CODE_INTERNAL, "unknown machine")
	wantErr(t, c.Call(previewReq("m1", "~/x.html", "")), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "absolute")
}

func TestPreviewRefusesWhatIsNoFile(t *testing.T) {
	_, root := site(t)
	c, _, _ := start(t, Options{})
	wantErr(t, c.Call(previewReq("", filepath.Join(root, "gone.html"), root)), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "no such file")
	wantErr(t, c.Call(previewReq("", filepath.Join(root, "sub"), root)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "not a file")
	wantErr(t, c.Call(previewReq("", "relative.html", root)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "absolute")
}

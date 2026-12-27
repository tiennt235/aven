package access

import (
	"bytes"
	"compress/gzip"
	"context"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func gunzip(t *testing.T, b []byte) string {
	t.Helper()
	zr, err := gzip.NewReader(bytes.NewReader(b))
	if err != nil {
		t.Fatal(err)
	}
	out, err := io.ReadAll(zr)
	if err != nil {
		t.Fatal(err)
	}
	return string(out)
}

func TestStaticEncoding(t *testing.T) {
	web := t.TempDir()
	os.MkdirAll(filepath.Join(web, "assets"), 0o755)
	write := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(web, filepath.FromSlash(name)), []byte(body), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	js, css, html := strings.Repeat("console.log(1);\n", 500), strings.Repeat("a{b:c}\n", 500), "<!doctype html>"+strings.Repeat("<p>one</p>", 200)
	var sidecar bytes.Buffer
	zw := gzip.NewWriter(&sidecar)
	io.WriteString(zw, "from the build")
	zw.Close()
	write("index.html", html)
	write("assets/app-1.js", js)
	write("assets/app-1.js.gz", sidecar.String())
	write("assets/app-2.css", css)
	write("assets/font-3.woff2", strings.Repeat("f", 5000))
	write("assets/tiny-4.js", "1")
	f := newFixture(t, Options{WebDir: web})
	origin := f.enable()

	// The transport leaves an explicit Accept-Encoding's answer as it came.
	get := func(p string, header ...string) (*http.Response, []byte) {
		t.Helper()
		r, _ := http.NewRequest(http.MethodGet, origin+p, nil)
		r.Header.Set("Accept-Encoding", "identity")
		for i := 0; i < len(header); i += 2 {
			r.Header.Set(header[i], header[i+1])
		}
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer resp.Body.Close()
		b, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatal(err)
		}
		return resp, b
	}

	for _, c := range []struct{ path, accept, encoding, vary, body string }{
		{"/assets/app-1.js", "gzip, deflate", "gzip", "Accept-Encoding", "from the build"},
		{"/assets/app-1.js", "br;q=1, GZIP;q=0.5", "gzip", "Accept-Encoding", "from the build"},
		{"/assets/app-1.js", "*", "gzip", "Accept-Encoding", "from the build"},
		{"/assets/app-1.js", "gzip;q=0, *", "", "Accept-Encoding", js},
		{"/assets/app-1.js", "br", "", "Accept-Encoding", js},
		{"/assets/app-1.js", "identity", "", "Accept-Encoding", js},
		{"/assets/app-2.css", "gzip", "gzip", "Accept-Encoding", css}, // no .gz: compressed here
		{"/assets/app-2.css", "gzip", "gzip", "Accept-Encoding", css}, // and again, from the cache
		{"/pair", "gzip", "gzip", "Accept-Encoding", html},
		{"/assets/font-3.woff2", "gzip", "", "", strings.Repeat("f", 5000)},
		{"/assets/tiny-4.js", "gzip", "", "", "1"},
	} {
		resp, b := get(c.path, "Accept-Encoding", c.accept)
		if resp.StatusCode != 200 || resp.Header.Get("Content-Encoding") != c.encoding || resp.Header.Get("Vary") != c.vary || resp.ContentLength != int64(len(b)) {
			t.Errorf("GET %s (%s) = %d %v, %d bytes", c.path, c.accept, resp.StatusCode, resp.Header, len(b))
			continue
		}
		body := string(b)
		if c.encoding == "gzip" {
			body = gunzip(t, b)
		}
		if body != c.body {
			t.Errorf("GET %s (%s): body %.40q", c.path, c.accept, body)
		}
		if strings.HasPrefix(c.path, "/assets/") && !strings.Contains(resp.Header.Get("Cache-Control"), "immutable") {
			t.Errorf("GET %s: Cache-Control %q", c.path, resp.Header.Get("Cache-Control"))
		}
	}

	// Revalidation, per encoding.
	for _, p := range []string{"/", "/assets/app-1.js", "/assets/app-2.css"} {
		plain, _ := get(p)
		gz, _ := get(p, "Accept-Encoding", "gzip")
		a, b := plain.Header.Get("ETag"), gz.Header.Get("ETag")
		if a == "" || b == "" || a == b {
			t.Errorf("%s: ETags %q and %q", p, a, b)
		}
		if resp, body := get(p, "Accept-Encoding", "gzip", "If-None-Match", b); resp.StatusCode != http.StatusNotModified || len(body) != 0 || resp.Header.Get("Vary") == "" {
			t.Errorf("%s revalidated = %d %v", p, resp.StatusCode, resp.Header)
		}
		if resp, _ := get(p, "Accept-Encoding", "gzip", "If-None-Match", a); resp.StatusCode != 200 {
			t.Errorf("%s with the plain ETag = %d", p, resp.StatusCode)
		}
	}

	// A range is a range of the file, never of its gzip.
	resp, b := get("/assets/app-1.js", "Accept-Encoding", "gzip", "Range", "bytes=0-6")
	if resp.StatusCode != http.StatusPartialContent || string(b) != "console" || resp.Header.Get("Content-Encoding") != "" {
		t.Errorf("range = %d %q %v", resp.StatusCode, b, resp.Header)
	}

	// index.html replaced by one of the same size and time (an uploaded
	// web client's times are all alike) is a new page.
	fi, _ := os.Stat(filepath.Join(web, "index.html"))
	old, _ := get("/", "Accept-Encoding", "gzip")
	write("index.html", strings.Replace(html, "one", "two", 1))
	os.Chtimes(filepath.Join(web, "index.html"), fi.ModTime(), fi.ModTime())
	resp, b = get("/", "Accept-Encoding", "gzip", "If-None-Match", old.Header.Get("ETag"))
	if resp.StatusCode != 200 || !strings.Contains(gunzip(t, b), "two") {
		t.Errorf("replaced index.html = %d", resp.StatusCode)
	}
}

// The web client's pairing check is a plain GET of the WebSocket path: 401
// or not, and nothing for the log.
func TestPairingCheckIsQuiet(t *testing.T) {
	f := newFixture(t, Options{})
	origin := f.enable()
	_, pr := pair(t, http.DefaultClient, origin, pairRequest{Code: f.pairing().GetCode(), ReturnToken: true})
	for token, want := range map[string]int{pr.Token: http.StatusUpgradeRequired, "nope": http.StatusUnauthorized} {
		r, _ := http.NewRequest(http.MethodGet, origin+rpc.Path, nil)
		r.AddCookie(&http.Cookie{Name: CookieName, Value: token})
		resp, err := http.DefaultClient.Do(r)
		if err != nil {
			t.Fatal(err)
		}
		resp.Body.Close()
		if resp.StatusCode != want {
			t.Errorf("check = %d, want %d", resp.StatusCode, want)
		}
	}
}

// A client that offers the gzip subprotocol gets large messages gzipped;
// others get every message plain.
func TestGzipSubprotocol(t *testing.T) {
	f := newFixture(t, Options{})
	f.svc.srv.Unary("list_projects", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Error{Error: &avenv1.Error{Message: strings.Repeat("long ", 1000)}}}, nil
	})
	origin := f.enable()
	_, pr := pair(t, http.DefaultClient, origin, pairRequest{Code: f.pairing().GetCode(), ReturnToken: true})
	for _, c := range []struct {
		offer []string
		want  string
	}{
		{[]string{rpc.Subprotocol, rpc.SubprotocolGzip}, rpc.SubprotocolGzip},
		{[]string{rpc.Subprotocol}, rpc.Subprotocol},
	} {
		ws, _, err := dialRPC(origin, nil, append(c.offer, tokenProtocolPrefix+pr.Token)...)
		if err != nil {
			t.Fatal(err)
		}
		defer ws.CloseNow()
		ws.SetReadLimit(1 << 20)
		if ws.Subprotocol() != c.want {
			t.Fatalf("offered %v, got %q", c.offer, ws.Subprotocol())
		}
		read := func(req *avenv1.ClientFrame) []byte {
			b, _ := proto.Marshal(req)
			if err := ws.Write(t.Context(), websocket.MessageBinary, b); err != nil {
				t.Fatal(err)
			}
			_, data, err := ws.Read(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			return data
		}
		if small := read(getInfo(1)); small[0] == 0x1f {
			t.Error("a small message was gzipped")
		}
		data := read(&avenv1.ClientFrame{Id: 2, Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
		if zipped := bytes.HasPrefix(data, []byte{0x1f, 0x8b}); zipped != (c.want == rpc.SubprotocolGzip) {
			t.Fatalf("%s: gzipped = %v", c.want, zipped)
		} else if zipped {
			data = []byte(gunzip(t, data))
		}
		out := &avenv1.ServerFrame{}
		if err := proto.Unmarshal(data, out); err != nil || out.Id != 2 || len(out.GetError().GetMessage()) != 5000 {
			t.Fatalf("%s: %v %v", c.want, err, out)
		}
	}
}

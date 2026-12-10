package github

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// A 1x1 PNG.
var pngBytes = []byte("\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR\x00\x00\x00\x01\x00\x00\x00\x01\x08\x06\x00\x00\x00\x1f\x15\xc4\x89\x00\x00\x00\rIDATx\x9cc\xf8\x0f\x00\x00\x01\x01\x00\x05\x18\xd8N\x00\x00\x00\x00IEND\xaeB`\x82")

func TestGitHubAvatar(t *testing.T) {
	var hits atomic.Int32
	var down atomic.Bool
	gh := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		if down.Load() {
			http.Error(w, "down", http.StatusServiceUnavailable)
			return
		}
		switch r.URL.Path {
		case "/tiennt235.png":
			if r.URL.Query().Get("size") != "64" {
				t.Errorf("size %q", r.URL.RawQuery)
			}
			_, _ = w.Write(pngBytes)
		case "/html.png":
			_, _ = w.Write([]byte("<html>not an image</html>"))
		default:
			http.NotFound(w, r)
		}
	}))
	defer gh.Close()

	svc := New(events.New(), nil, Options{AvatarDir: t.TempDir(), AvatarURL: gh.URL})
	clock := time.Now()
	svc.avatars.now = func() time.Time { return clock }
	srv := rpc.NewTestServer(t)
	svc.Register(srv)
	c := rpc.StartTest(t, srv)
	get := func(owner string) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetGithubAvatar{GetGithubAvatar: &avenv1.GetGitHubAvatarRequest{Owner: owner}}})
	}

	r := get("tiennt235")
	if a := r.GetGithubAvatar(); !bytes.Equal(a.GetData(), pngBytes) || a.GetContentType() != "image/png" || a.GetOwner() != "tiennt235" {
		t.Fatalf("avatar: %v", r)
	}
	// Cached on disk: no second request, also for another spelling.
	get("TienNT235")
	if hits.Load() != 1 {
		t.Fatalf("hits %d, want 1", hits.Load())
	}

	// Unknown owner and non-images: not found, remembered for an hour.
	for _, owner := range []string{"nobody", "html"} {
		if r := get(owner); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
			t.Fatalf("%s: %v", owner, r)
		}
	}
	before := hits.Load()
	get("nobody")
	if hits.Load() != before {
		t.Fatal("a remembered miss was fetched again")
	}

	// Bad logins never reach the network.
	for _, owner := range []string{"", "-x", "a/b", "../etc", "a--b"} {
		if r := get(owner); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Fatalf("%q: %v", owner, r)
		}
	}

	// After the TTL with the network down, the stale copy is served.
	down.Store(true)
	clock = clock.Add(avatarTTL + time.Minute)
	if a := get("tiennt235").GetGithubAvatar(); !bytes.Equal(a.GetData(), pngBytes) {
		t.Fatal("stale avatar not served while offline")
	}
}

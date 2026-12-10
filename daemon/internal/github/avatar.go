package github

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	// avatarTTL: how long a fetched avatar is served from disk.
	avatarTTL = 7 * 24 * time.Hour
	// avatarMissTTL: how long a failed fetch is remembered.
	avatarMissTTL  = time.Hour
	avatarMaxBytes = 256 << 10
	avatarTimeout  = 8 * time.Second
)

// ownerRe is a GitHub login: alphanumerics and single inner dashes.
var ownerRe = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9]|-[A-Za-z0-9]){0,38}$`)

// avatars fetches and caches owner avatars on disk.
type avatars struct {
	dir  string
	base string
	http *http.Client
	now  func() time.Time
	// locks: one fetch per owner at a time.
	locks sync.Map
}

func newAvatars(dir, base string) *avatars {
	if base == "" {
		base = "https://github.com"
	}
	return &avatars{dir: dir, base: strings.TrimRight(base, "/"), http: &http.Client{Timeout: avatarTimeout}, now: time.Now}
}

var errNoAvatar = errors.New("no avatar")

// get returns the owner's avatar: from disk while fresh, else fetched. A
// failed fetch serves a stale copy when there is one.
func (a *avatars) get(ctx context.Context, owner string) (*avenv1.GitHubAvatar, error) {
	if !ownerRe.MatchString(owner) {
		return nil, rpc.InvalidArgument("%q is not a GitHub login", owner)
	}
	if a.dir == "" {
		return nil, rpc.NotFound("avatars are not available")
	}
	key := strings.ToLower(owner)
	mu, _ := a.locks.LoadOrStore(key, &sync.Mutex{})
	mu.(*sync.Mutex).Lock()
	defer mu.(*sync.Mutex).Unlock()

	img := filepath.Join(a.dir, key+".img")
	miss := filepath.Join(a.dir, key+".miss")
	now := a.now()
	if fi, err := os.Stat(img); err == nil && now.Sub(fi.ModTime()) < avatarTTL {
		if data, err := os.ReadFile(img); err == nil {
			return avatarOf(owner, data), nil
		}
	}
	if fi, err := os.Stat(miss); err == nil && now.Sub(fi.ModTime()) < avatarMissTTL {
		if data, err := os.ReadFile(img); err == nil {
			return avatarOf(owner, data), nil // stale
		}
		return nil, rpc.NotFound("no avatar for %s", owner)
	}

	data, err := a.fetch(ctx, owner)
	if err != nil {
		if ctx.Err() == nil {
			_ = os.MkdirAll(a.dir, 0o755)
			_ = os.WriteFile(miss, nil, 0o644)
			_ = os.Chtimes(miss, now, now)
		}
		if old, rerr := os.ReadFile(img); rerr == nil {
			return avatarOf(owner, old), nil
		}
		return nil, rpc.NotFound("no avatar for %s: %v", owner, err)
	}
	_ = os.Remove(miss)
	if err := os.MkdirAll(a.dir, 0o755); err == nil {
		tmp := img + ".tmp"
		if os.WriteFile(tmp, data, 0o644) == nil {
			_ = os.Rename(tmp, img)
			_ = os.Chtimes(img, now, now)
		}
	}
	return avatarOf(owner, data), nil
}

func (a *avatars) fetch(ctx context.Context, owner string) ([]byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, a.base+"/"+owner+".png?size=64", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("User-Agent", "aven")
	resp, err := a.http.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s", resp.Status)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, avatarMaxBytes+1))
	if err != nil {
		return nil, err
	}
	if len(data) > avatarMaxBytes {
		return nil, fmt.Errorf("avatar larger than %d bytes", avatarMaxBytes)
	}
	if !strings.HasPrefix(http.DetectContentType(data), "image/") {
		return nil, errNoAvatar
	}
	return data, nil
}

func avatarOf(owner string, data []byte) *avenv1.GitHubAvatar {
	return &avenv1.GitHubAvatar{Owner: owner, Data: data, ContentType: http.DetectContentType(data)}
}

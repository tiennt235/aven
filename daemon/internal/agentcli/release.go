package agentcli

import (
	"archive/zip"
	"bufio"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"
)

// Fetching avend from a GitHub release (daemon upgrade --release): the
// public repository's API without a token. A release carries the daemon
// on its own as avend-<os>-<arch> (release.yml; Linux targets), and inside
// every macOS zip at Aven.app/Contents/Resources/bin/<os>-<arch>/avend;
// releases from before the standalone assets only have the zips. The
// asset is checked against the release's SHA256SUMS.txt before use.

// defaultReleaseAPI is Aven's public repository in the GitHub API.
const defaultReleaseAPI = "https://api.github.com/repos/tiennt235/aven"

// maxDownload bounds an asset download (the macOS zips are ~170 MB).
const maxDownload = 1 << 30

type ghRelease struct {
	TagName string    `json:"tag_name"`
	Draft   bool      `json:"draft"`
	Assets  []ghAsset `json:"assets"`
}

type ghAsset struct {
	Name string `json:"name"`
	Size int64  `json:"size"`
	URL  string `json:"browser_download_url"`
}

// releaseBinary is avend fetched from a release.
type releaseBinary struct {
	Tag   string
	Asset string
	// Path is the extracted, verified binary.
	Path string
}

var httpClient = &http.Client{Timeout: 30 * time.Minute}

func getJSON(ctx context.Context, u string, v any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "aven-cli")
	resp, err := httpClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == http.StatusNotFound {
		return errNoRelease
	}
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(io.LimitReader(resp.Body, 512))
		return fmt.Errorf("GET %s: %s: %s", u, resp.Status, strings.TrimSpace(string(b)))
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 16<<20)).Decode(v)
}

var errNoRelease = errors.New("not found")

// findRelease looks up tag ("latest": the newest published release,
// pre-releases included, as the app's updater sees them).
func findRelease(ctx context.Context, api, tag string) (*ghRelease, error) {
	api = strings.TrimRight(api, "/")
	if tag == "latest" {
		var list []ghRelease
		if err := getJSON(ctx, api+"/releases?per_page=20", &list); err != nil {
			return nil, fmt.Errorf("list releases: %w", err)
		}
		for i := range list {
			if !list[i].Draft {
				return &list[i], nil
			}
		}
		return nil, errors.New("the repository has no published release")
	}
	if !strings.HasPrefix(tag, "v") {
		tag = "v" + tag
	}
	var rel ghRelease
	if err := getJSON(ctx, api+"/releases/tags/"+url.PathEscape(tag), &rel); err != nil {
		if errors.Is(err, errNoRelease) {
			return nil, fmt.Errorf("no release %s", tag)
		}
		return nil, fmt.Errorf("release %s: %w", tag, err)
	}
	return &rel, nil
}

// pickAsset chooses where to get avend for goos/goarch: the standalone
// avend-<os>-<arch> when the release has one, else the smallest macOS
// zip, and inside it the entry ending in inner ("" for a plain binary).
func pickAsset(rel *ghRelease, goos, goarch string) (a ghAsset, inner string, err error) {
	want := fmt.Sprintf("avend-%s-%s", goos, goarch)
	for _, x := range rel.Assets {
		if x.Name == want {
			return x, "", nil
		}
	}
	found := false
	for _, x := range rel.Assets {
		if strings.Contains(x.Name, "-mac-") && strings.HasSuffix(x.Name, ".zip") && (!found || x.Size < a.Size) {
			a, found = x, true
		}
	}
	if !found {
		return ghAsset{}, "", fmt.Errorf("release %s has neither %s nor a macOS zip to take avend from", rel.TagName, want)
	}
	return a, fmt.Sprintf("Contents/Resources/bin/%s-%s/avend", goos, goarch), nil
}

// download saves u to dst and returns its sha256 (hex).
func download(ctx context.Context, u, dst string) (string, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return "", err
	}
	req.Header.Set("User-Agent", "aven-cli")
	resp, err := httpClient.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("GET %s: %s", u, resp.Status)
	}
	f, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(f, h), io.LimitReader(resp.Body, maxDownload+1))
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil && n > maxDownload {
		err = fmt.Errorf("%s is larger than %d bytes", u, maxDownload)
	}
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// parseSums reads sha256sum output: "<hex>  <name>" (or " *<name>").
func parseSums(r io.Reader) map[string]string {
	out := map[string]string{}
	sc := bufio.NewScanner(r)
	for sc.Scan() {
		sum, name, ok := strings.Cut(strings.TrimSpace(sc.Text()), " ")
		if !ok {
			continue
		}
		name = strings.TrimPrefix(strings.TrimSpace(name), "*")
		out[name] = strings.ToLower(sum)
	}
	return out
}

// extractZip writes the regular file in zip whose name ends in /inner to
// dst (0755). App zips have one Aven.app at the top, with or without a
// folder above it.
func extractZip(zipPath, inner, dst string) error {
	zr, err := zip.OpenReader(zipPath)
	if err != nil {
		return err
	}
	defer zr.Close()
	for _, f := range zr.File {
		if f.Name != inner && !strings.HasSuffix(f.Name, "/"+inner) {
			continue
		}
		if !f.Mode().IsRegular() {
			return fmt.Errorf("%s in %s is not a regular file", f.Name, filepath.Base(zipPath))
		}
		rc, err := f.Open()
		if err != nil {
			return err
		}
		defer rc.Close()
		out, err := os.OpenFile(dst, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o755)
		if err != nil {
			return err
		}
		_, err = io.Copy(out, io.LimitReader(rc, maxDownload))
		if cerr := out.Close(); err == nil {
			err = cerr
		}
		return err
	}
	return fmt.Errorf("%s has no %s", filepath.Base(zipPath), inner)
}

// fetchRelease downloads avend for goos/goarch from release tag into a new
// directory under tmpRoot (the caller removes Dir) and verifies it.
func fetchRelease(ctx context.Context, api, tag, goos, goarch, tmpRoot string, progress io.Writer) (rb releaseBinary, dir string, err error) {
	if api == "" {
		api = defaultReleaseAPI
	}
	rel, err := findRelease(ctx, api, tag)
	if err != nil {
		return rb, "", err
	}
	a, inner, err := pickAsset(rel, goos, goarch)
	if err != nil {
		return rb, "", err
	}
	var sumsURL string
	for _, x := range rel.Assets {
		if x.Name == "SHA256SUMS.txt" {
			sumsURL = x.URL
		}
	}
	if sumsURL == "" {
		return rb, "", fmt.Errorf("release %s has no SHA256SUMS.txt to check %s against", rel.TagName, a.Name)
	}
	if err := os.MkdirAll(tmpRoot, 0o700); err != nil {
		return rb, "", err
	}
	dir, err = os.MkdirTemp(tmpRoot, "upgrade-")
	if err != nil {
		return rb, "", err
	}
	defer func() {
		if err != nil {
			os.RemoveAll(dir)
			dir = ""
		}
	}()
	sumsPath := filepath.Join(dir, "SHA256SUMS.txt")
	if _, err := download(ctx, sumsURL, sumsPath); err != nil {
		return rb, dir, fmt.Errorf("download SHA256SUMS.txt: %w", err)
	}
	sf, err := os.Open(sumsPath)
	if err != nil {
		return rb, dir, err
	}
	sums := parseSums(sf)
	sf.Close()
	want, ok := sums[a.Name]
	if !ok {
		return rb, dir, fmt.Errorf("SHA256SUMS.txt of %s does not list %s", rel.TagName, a.Name)
	}
	fmt.Fprintf(progress, "Downloading %s from %s (%s)...\n", a.Name, rel.TagName, formatBytes(a.Size))
	assetPath := filepath.Join(dir, "asset")
	got, err := download(ctx, a.URL, assetPath)
	if err != nil {
		return rb, dir, fmt.Errorf("download %s: %w", a.Name, err)
	}
	if got != want {
		return rb, dir, fmt.Errorf("%s does not match SHA256SUMS.txt (got %s, want %s): not used", a.Name, got, want)
	}
	bin := filepath.Join(dir, "avend")
	if inner == "" {
		if err := os.Rename(assetPath, bin); err != nil {
			return rb, dir, err
		}
		if err := os.Chmod(bin, 0o755); err != nil {
			return rb, dir, err
		}
	} else {
		if err := extractZip(assetPath, inner, bin); err != nil {
			return rb, dir, err
		}
		os.Remove(assetPath)
	}
	fmt.Fprintf(progress, "Checked against SHA256SUMS.txt; avend %s-%s extracted.\n", goos, goarch)
	return releaseBinary{Tag: rel.TagName, Asset: a.Name, Path: bin}, dir, nil
}

func formatBytes(n int64) string {
	if n >= 1<<20 {
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	}
	return fmt.Sprintf("%d KB", (n+1023)/1024)
}

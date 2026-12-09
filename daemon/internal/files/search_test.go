package files

import (
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func git(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false"}, args...)...)
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

// searchRepo makes a git work tree with tracked, untracked, ignored,
// binary, large and symlinked files, plus a directory outside it.
func searchRepo(t *testing.T) (root, outside string) {
	t.Helper()
	if _, err := exec.LookPath("git"); err != nil {
		t.Skip("git not installed")
	}
	base := t.TempDir()
	root = filepath.Join(base, "repo")
	outside = filepath.Join(base, "outside")
	mustWrite(t, filepath.Join(outside, "secret.txt"), "needle outside\n", 0o644)
	mustWrite(t, filepath.Join(root, "a.txt"), "first needle here\nNeedle again\nno match\n", 0o644)
	mustWrite(t, filepath.Join(root, "src", "main.go"), "package main\n\ntype StartAgentRequest struct{} // needles\n", 0o644)
	mustWrite(t, filepath.Join(root, "src", "util_test.go"), "\t\tneedle := 1\n", 0o644)
	mustWrite(t, filepath.Join(root, ".gitignore"), "ignored/\n*.log\n", 0o644)
	mustWrite(t, filepath.Join(root, "ignored", "x.txt"), "needle ignored\n", 0o644)
	mustWrite(t, filepath.Join(root, "debug.log"), "needle log\n", 0o644)
	mustWrite(t, filepath.Join(root, "bin.dat"), "needle\x00binary\n", 0o644)
	mustWrite(t, filepath.Join(root, "big.txt"), "needle\n"+strings.Repeat("x", int(maxSearchSize)), 0o644)
	git(t, root, "init", "-q")
	git(t, root, "add", ".")
	git(t, root, "commit", "-q", "-m", "init")
	mustWrite(t, filepath.Join(root, "untracked.txt"), "a needle untracked\n", 0o644)
	mustWrite(t, filepath.Join(root, "a.txt"), "first needle here\nNeedle again\nno match\nchanged\n", 0o644)
	if err := os.Symlink(outside, filepath.Join(root, "link")); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(outside, "secret.txt"), filepath.Join(root, "secret-link.txt")); err != nil {
		t.Fatal(err)
	}
	return root, outside
}

func contentReq(root, query string, mod func(*avenv1.SearchContentRequest)) *avenv1.ClientFrame {
	r := &avenv1.SearchContentRequest{Root: root, Query: query}
	if mod != nil {
		mod(r)
	}
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_SearchContent{SearchContent: r}}
}

// collect reads a search_content stream to its end.
func collect(t *testing.T, c *rpc.TestClient, f *avenv1.ClientFrame) ([]*avenv1.ContentMatch, *avenv1.ContentMatches) {
	t.Helper()
	id := c.Send(f)
	var all []*avenv1.ContentMatch
	var last *avenv1.ContentMatches
	for {
		r := c.Next(id)
		if e := r.GetError(); e != nil {
			t.Fatalf("search error %v: %s", e.Code, e.Message)
		}
		if m := r.GetContentMatches(); m != nil {
			all = append(all, m.Matches...)
			if m.Done {
				last = m
			}
		}
		if r.End {
			break
		}
	}
	if last == nil {
		t.Fatal("stream ended without a done frame")
	}
	return all, last
}

func hits(ms []*avenv1.ContentMatch) []string {
	var out []string
	for _, m := range ms {
		out = append(out, m.Path+":"+strconv.Itoa(int(m.Line)))
	}
	sort.Strings(out)
	return out
}

func eq(a, b []string) bool { return strings.Join(a, ",") == strings.Join(b, ",") }

// engines under test: walk and git-grep always; rg when installed.
func engines(t *testing.T) []string {
	out := []string{engineWalk, engineGit}
	if lookRg() != "" {
		out = append(out, engineRg)
	}
	return out
}

func TestSearchContentEngines(t *testing.T) {
	skipOnWindows(t, "git fixtures and symlinks")
	root, _ := searchRepo(t)
	for _, eng := range engines(t) {
		t.Run(eng, func(t *testing.T) {
			c, _, _ := start(t, Options{searchEngine: eng})

			// Ignored, binary, large and outside-the-root files are skipped;
			// untracked ones are searched. Case-insensitive by default.
			ms, last := collect(t, c, contentReq(root, "needle", nil))
			want := []string{"a.txt:1", "a.txt:2", "src/main.go:3", "src/util_test.go:1", "untracked.txt:1"}
			if !eq(hits(ms), want) {
				t.Fatalf("hits %v, want %v", hits(ms), want)
			}
			if last.Engine != eng || last.Truncated {
				t.Fatalf("done frame %+v", last)
			}
			for _, m := range ms {
				if m.Path == "src/util_test.go" {
					// Indentation trimmed; the range follows.
					if m.Preview != "needle := 1" || m.Column != 3 || len(m.Ranges) != 1 || m.Ranges[0].Start != 0 || m.Ranges[0].End != 6 {
						t.Fatalf("preview %q col %d ranges %v", m.Preview, m.Column, m.Ranges)
					}
				}
			}

			ms, _ = collect(t, c, contentReq(root, "Needle", func(r *avenv1.SearchContentRequest) { r.CaseSensitive = true }))
			if !eq(hits(ms), []string{"a.txt:2"}) {
				t.Fatalf("case-sensitive hits %v", hits(ms))
			}
			ms, _ = collect(t, c, contentReq(root, "needle", func(r *avenv1.SearchContentRequest) { r.WholeWord = true }))
			for _, m := range ms {
				if m.Path == "src/main.go" {
					t.Fatalf("whole word matched %q", m.Preview)
				}
			}
			ms, _ = collect(t, c, contentReq(root, `Start[A-Z]\w+Request`, func(r *avenv1.SearchContentRequest) { r.Regex = true }))
			if !eq(hits(ms), []string{"src/main.go:3"}) {
				t.Fatalf("regex hits %v", hits(ms))
			}
			ms, _ = collect(t, c, contentReq(root, "needle", func(r *avenv1.SearchContentRequest) {
				r.Include = []string{"*.go"}
				r.Exclude = []string{"*_test.go"}
			}))
			if !eq(hits(ms), []string{"src/main.go:3"}) {
				t.Fatalf("glob hits %v", hits(ms))
			}
			ms, _ = collect(t, c, contentReq(root, "needle", func(r *avenv1.SearchContentRequest) { r.Exclude = []string{"src"} }))
			if !eq(hits(ms), []string{"a.txt:1", "a.txt:2", "untracked.txt:1"}) {
				t.Fatalf("excluded dir hits %v", hits(ms))
			}

			// The limit stops the search and says so.
			ms, last = collect(t, c, contentReq(root, "needle", func(r *avenv1.SearchContentRequest) { r.Limit = 2 }))
			if len(ms) != 2 || !last.Truncated {
				t.Fatalf("limit: %d matches, truncated %v", len(ms), last.Truncated)
			}
		})
	}
}

func TestSearchContentWalkOutsideRepo(t *testing.T) {
	skipOnWindows(t, "symlinks")
	root := t.TempDir()
	outside := t.TempDir()
	mustWrite(t, filepath.Join(outside, "s.txt"), "needle\n", 0o644)
	mustWrite(t, filepath.Join(root, "x.txt"), "needle\n", 0o644)
	mustWrite(t, filepath.Join(root, ".git", "config"), "needle\n", 0o644)
	mustWrite(t, filepath.Join(root, "b.bin"), "\x00needle\n", 0o644)
	if err := os.Symlink(outside, filepath.Join(root, "out")); err != nil {
		t.Fatal(err)
	}
	c, _, _ := start(t, Options{})
	ms, last := collect(t, c, contentReq(root, "needle", nil))
	if !eq(hits(ms), []string{"x.txt:1"}) || last.Engine == engineGit {
		t.Fatalf("hits %v engine %s", hits(ms), last.Engine)
	}
}

func TestSearchContentErrors(t *testing.T) {
	skipOnWindows(t, "git fixtures")
	root, _ := searchRepo(t)
	c, _, _ := start(t, Options{searchEngine: engineWalk})
	wantErr(t, c.Call(contentReq("relative/dir", "x", nil)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "absolute")
	wantErr(t, c.Call(contentReq(filepath.Join(root, "nope"), "x", nil)), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
	wantErr(t, c.Call(contentReq(filepath.Join(root, "a.txt"), "x", nil)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "not a directory")
	wantErr(t, c.Call(contentReq(root, "", nil)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "empty query")
	wantErr(t, c.Call(contentReq(root, "(", func(r *avenv1.SearchContentRequest) { r.Regex = true })), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "regular expression")
	wantErr(t, c.Call(contentReq(root, "x", func(r *avenv1.SearchContentRequest) { r.Include = []string{"../outside/*"} })), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, `".."`)

	// A symlinked root is searched where it points, paths relative to it.
	link := filepath.Join(t.TempDir(), "rootlink")
	if err := os.Symlink(root, link); err != nil {
		t.Fatal(err)
	}
	ms, _ := collect(t, c, contentReq(link, "StartAgentRequest", nil))
	if !eq(hits(ms), []string{"src/main.go:3"}) {
		t.Fatalf("hits via a linked root %v", hits(ms))
	}
}

// fakeRg puts an "rg" on PATH that records its arguments and prints out.
func fakeRg(t *testing.T, out string, sleep bool) (argsFile string) {
	t.Helper()
	dir := t.TempDir()
	argsFile = filepath.Join(dir, "args")
	data := filepath.Join(dir, "out.json")
	if err := os.WriteFile(data, []byte(out), 0o644); err != nil {
		t.Fatal(err)
	}
	script := "#!/bin/sh\nprintf '%s\\n' \"$@\" > '" + argsFile + "'\ncat '" + data + "'\n"
	if sleep {
		script += "exec sleep 30\n"
	}
	if err := os.WriteFile(filepath.Join(dir, "rg"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return argsFile
}

// Recorded `rg --json` output (ripgrep 14), with an escaping path, an
// ignored-by-glob path and a non-UTF-8 line added.
const rgRecorded = `{"type":"begin","data":{"path":{"text":"./src/main.go"}}}
{"type":"match","data":{"path":{"text":"./src/main.go"},"lines":{"text":"type StartAgentRequest struct{} // needles\n"},"line_number":3,"absolute_offset":14,"submatches":[{"match":{"text":"StartAgentRequest"},"start":5,"end":22}]}}
{"type":"end","data":{"path":{"text":"./src/main.go"},"binary_offset":null,"stats":{"elapsed":{"secs":0,"nanos":1,"human":"0s"},"searches":1,"searches_with_match":1,"bytes_searched":60,"bytes_printed":250,"matched_lines":1,"matches":1}}}
{"type":"match","data":{"path":{"text":"../outside/secret.txt"},"lines":{"text":"StartAgentRequest\n"},"line_number":1,"absolute_offset":0,"submatches":[{"match":{"text":"StartAgentRequest"},"start":0,"end":17}]}}
{"type":"match","data":{"path":{"text":"./link/secret.txt"},"lines":{"text":"StartAgentRequest\n"},"line_number":1,"absolute_offset":0,"submatches":[{"match":{"text":"StartAgentRequest"},"start":0,"end":17}]}}
{"type":"match","data":{"path":{"text":"./a.txt"},"lines":{"bytes":"/w=="},"line_number":1,"absolute_offset":0,"submatches":[]}}
{"type":"summary","data":{"elapsed_total":{"human":"0.01s","nanos":1,"secs":0},"stats":{"bytes_printed":250,"bytes_searched":60,"elapsed":{"human":"0s","nanos":1,"secs":0},"matched_lines":1,"matches":1,"searches":1,"searches_with_match":1}}}
`

func TestSearchContentFakeRg(t *testing.T) {
	skipOnWindows(t, "shell script on PATH")
	root, _ := searchRepo(t)
	argsFile := fakeRg(t, rgRecorded, false)
	if lookRg() == "" {
		t.Fatal("fake rg not found")
	}
	c, _, _ := start(t, Options{}) // auto: rg on PATH wins
	ms, last := collect(t, c, contentReq(root, "StartAgentRequest", func(r *avenv1.SearchContentRequest) {
		r.Include = []string{"*.go, *.ts"}
		r.Exclude = []string{"gen"}
	}))
	if last.Engine != engineRg {
		t.Fatalf("engine %q", last.Engine)
	}
	if !eq(hits(ms), []string{"src/main.go:3"}) {
		t.Fatalf("hits %v", hits(ms))
	}
	m := ms[0]
	if m.Preview != "type StartAgentRequest struct{} // needles" || m.Column != 6 || m.Ranges[0].Start != 5 || m.Ranges[0].End != 22 {
		t.Fatalf("match %+v", m)
	}
	raw, err := os.ReadFile(argsFile)
	if err != nil {
		t.Fatal(err)
	}
	args := strings.Split(strings.TrimSpace(string(raw)), "\n")
	for _, want := range []string{"--json", "--fixed-strings", "--ignore-case", "!.git", "*.go", "*.ts", "!gen", "--max-filesize"} {
		found := false
		for _, a := range args {
			found = found || a == want
		}
		if !found {
			t.Fatalf("rg args %q lack %q", args, want)
		}
	}
}

func TestSearchContentCancel(t *testing.T) {
	skipOnWindows(t, "shell script on PATH")
	root, _ := searchRepo(t)
	fakeRg(t, rgRecorded, true) // prints, then hangs
	c, _, _ := start(t, Options{searchEngine: engineRg})
	id := c.Send(contentReq(root, "StartAgentRequest", nil))
	first := c.Next(id)
	if first.GetContentMatches() == nil || len(first.GetContentMatches().Matches) != 1 {
		t.Fatalf("first frame %v", first)
	}
	began := time.Now()
	c.Cancel(id)
	for {
		r := c.Next(id)
		if r.End {
			if e := r.GetError(); e != nil {
				t.Fatalf("cancel ended with %v", e)
			}
			break
		}
	}
	if d := time.Since(began); d > 5*time.Second {
		t.Fatalf("cancel took %v", d)
	}
}

func TestSearchContentTimeout(t *testing.T) {
	skipOnWindows(t, "shell script on PATH")
	root, _ := searchRepo(t)
	fakeRg(t, rgRecorded, true)
	old := searchTimeout
	searchTimeout = 300 * time.Millisecond
	t.Cleanup(func() { searchTimeout = old })
	c, _, _ := start(t, Options{searchEngine: engineRg})
	ms, last := collect(t, c, contentReq(root, "StartAgentRequest", nil))
	if len(ms) != 1 || !last.TimedOut || !last.Truncated {
		t.Fatalf("%d matches, done %+v", len(ms), last)
	}
}

func findReq(root, q string, limit uint32, ignored bool) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_FindFiles{FindFiles: &avenv1.FindFilesRequest{Root: root, Query: q, Limit: limit, IncludeIgnored: ignored}}}
}

func found(t *testing.T, c *rpc.TestClient, f *avenv1.ClientFrame) *avenv1.FoundFiles {
	t.Helper()
	id := c.Send(f)
	var out *avenv1.FoundFiles
	for {
		r := c.Next(id)
		if e := r.GetError(); e != nil {
			t.Fatalf("find error %v: %s", e.Code, e.Message)
		}
		if ff := r.GetFoundFiles(); ff != nil {
			out = ff
		}
		if r.End {
			return out
		}
	}
}

func paths(ff *avenv1.FoundFiles) []string {
	var out []string
	for _, f := range ff.Files {
		out = append(out, f.Path)
	}
	return out
}

func TestFindFiles(t *testing.T) {
	skipOnWindows(t, "git fixtures and symlinks")
	root, _ := searchRepo(t)
	mustWrite(t, filepath.Join(root, "docs", "mainline-notes.md"), "x", 0o644)
	c, _, _ := start(t, Options{})

	// Base-name matches rank above path matches; ignored files and .git are not listed.
	ff := found(t, c, findReq(root, "main", 0, false))
	got := paths(ff)
	if len(got) < 2 || got[0] != "src/main.go" || got[1] != "docs/mainline-notes.md" {
		t.Fatalf("ranking %v", got)
	}
	if ff.Files[0].Positions[0] != 4 { // "src/" then "main"
		t.Fatalf("positions %v", ff.Files[0].Positions)
	}

	all := paths(found(t, c, findReq(root, "", 1000, false)))
	for _, p := range all {
		if strings.HasPrefix(p, ".git/") || strings.HasPrefix(p, "ignored/") || p == "debug.log" || strings.HasPrefix(p, "link/") || p == "secret-link.txt" {
			t.Fatalf("listed %q in %v", p, all)
		}
	}
	if !contains(all, "untracked.txt") || !contains(all, "bin.dat") {
		t.Fatalf("missing files in %v", all)
	}

	withIgnored := paths(found(t, c, findReq(root, "x.txt", 0, true)))
	if !contains(withIgnored, "ignored/x.txt") {
		t.Fatalf("include_ignored: %v", withIgnored)
	}

	ff = found(t, c, findReq(root, "t", 2, false))
	if len(ff.Files) != 2 || !ff.Truncated {
		t.Fatalf("limit: %v truncated %v", paths(ff), ff.Truncated)
	}

	// Outside a repository: a walk that skips .git and symlinks.
	plain := t.TempDir()
	mustWrite(t, filepath.Join(plain, "one", "two.txt"), "", 0o644)
	mustWrite(t, filepath.Join(plain, ".git", "HEAD"), "", 0o644)
	if err := os.Symlink(root, filepath.Join(plain, "repo")); err != nil {
		t.Fatal(err)
	}
	if got := paths(found(t, c, findReq(plain, "", 0, false))); !eq(got, []string{"one/two.txt"}) {
		t.Fatalf("walk: %v", got)
	}

	wantErr(t, c.Call(findReq("rel", "x", 0, false)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "absolute")
}

func contains(list []string, s string) bool {
	for _, x := range list {
		if x == s {
			return true
		}
	}
	return false
}

func TestGitPathStatus(t *testing.T) {
	skipOnWindows(t, "git fixtures")
	root, _ := searchRepo(t)
	mustWrite(t, filepath.Join(root, "src", "new.go"), "x", 0o644)
	git(t, root, "add", "src/new.go")
	if err := os.Remove(filepath.Join(root, "bin.dat")); err != nil {
		t.Fatal(err)
	}
	c, _, _ := start(t, Options{})
	r := wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitPathStatus{GitPathStatus: &avenv1.GitPathStatusRequest{Root: root}}}))
	l := r.GetGitPathStatusList()
	got := map[string]string{}
	for _, e := range l.Entries {
		got[e.Path] = e.Code
	}
	want := map[string]string{"a.txt": " M", "src/new.go": "A ", "bin.dat": " D", "untracked.txt": "??", "ignored/": "!!", "debug.log": "!!"}
	for p, code := range want {
		if got[p] != code {
			t.Fatalf("%s: code %q, want %q (all %v)", p, got[p], code, got)
		}
	}
	if !l.IsRepo {
		t.Fatal("is_repo false")
	}

	// From a subdirectory, paths are relative to it.
	r = wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitPathStatus{GitPathStatus: &avenv1.GitPathStatusRequest{Root: filepath.Join(root, "src")}}}))
	if es := r.GetGitPathStatusList().Entries; len(es) != 1 || es[0].Path != "new.go" {
		t.Fatalf("sub: %v", es)
	}

	r = wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitPathStatus{GitPathStatus: &avenv1.GitPathStatusRequest{Root: t.TempDir()}}}))
	if r.GetGitPathStatusList().IsRepo {
		t.Fatal("temp dir is a repo")
	}
}

func TestFuzzyScore(t *testing.T) {
	q := newFuzzyQuery("wtp")
	a, _, okA := fuzzyScore(q, "packages/ui/src/WorktreePanel.tsx")
	b, _, okB := fuzzyScore(q, "packages/ui/src/worktree/paths.ts")
	if !okA || !okB || a <= b {
		t.Fatalf("base-name match %d should beat path match %d", a, b)
	}
	if _, _, ok := fuzzyScore(q, "nothing.go"); ok {
		t.Fatal("matched a non-subsequence")
	}
	// Word starts beat scattered letters.
	_, pos, _ := fuzzyScore(newFuzzyQuery("fp"), "FilePane.tsx")
	if len(pos) != 2 || pos[0] != 0 || pos[1] != 4 {
		t.Fatalf("positions %v", pos)
	}
	// UTF-16 offsets after a non-BMP character.
	_, pos, _ = fuzzyScore(newFuzzyQuery("x"), "😀/x")
	if pos[0] != 3 {
		t.Fatalf("utf16 position %v", pos)
	}
}

func TestMakeMatchPreview(t *testing.T) {
	long := strings.Repeat("a", 500) + "NEEDLE" + strings.Repeat("b", 500)
	m := makeMatch("f", 7, []byte(long), [][2]int{{500, 506}})
	if !strings.HasPrefix(m.Preview, "…") || len(m.Preview) > maxPreviewBytes+10 || m.Column != 501 {
		t.Fatalf("preview %q col %d", m.Preview, m.Column)
	}
	r := m.Ranges[0]
	if got := string([]rune(m.Preview)[r.Start:r.End]); got != "NEEDLE" {
		t.Fatalf("range covers %q", got)
	}
	m = makeMatch("f", 1, []byte("é needle\r\n"), [][2]int{{3, 9}})
	if m.Preview != "é needle" || m.Ranges[0].Start != 2 || m.Ranges[0].End != 8 || m.Column != 3 {
		t.Fatalf("%+v", m)
	}
}

func TestGlobs(t *testing.T) {
	cases := []struct {
		glob string
		path string
		want bool
	}{
		{"*.go", "a/b/c.go", true},
		{"*.go", "c.go", true},
		{"*.go", "c.gox", false},
		{"src/**", "src/a/b.ts", true},
		{"src/**", "lib/src/a.ts", false},
		{"node_modules", "web/node_modules/x/y.js", true},
		{"*.{ts,tsx}", "a.tsx", true},
		{"/top.txt", "top.txt", true},
		{"/top.txt", "sub/top.txt", false},
		{"src/*.go", "src/a.go", true},
		{"src/*.go", "src/x/a.go", false},
	}
	for _, c := range cases {
		g, err := newGlobSet([]string{c.glob}, nil)
		if err != nil {
			t.Fatal(err)
		}
		if got := g.match(c.path); got != c.want {
			t.Errorf("%s ~ %s = %v, want %v", c.glob, c.path, got, c.want)
		}
	}
}

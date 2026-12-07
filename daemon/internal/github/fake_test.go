package github

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/projects"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// TestMain isolates git and gh from the machine's config and logins.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "aven-github-test")
	if err != nil {
		panic(err)
	}
	empty := filepath.Join(dir, "gitconfig")
	if err := os.WriteFile(empty, nil, 0o644); err != nil {
		panic(err)
	}
	for k, v := range map[string]string{
		"GIT_CONFIG_GLOBAL":   empty,
		"GIT_CONFIG_NOSYSTEM": "1",
		"GIT_AUTHOR_NAME":     "Test",
		"GIT_AUTHOR_EMAIL":    "test@example.com",
		"GIT_COMMITTER_NAME":  "Test",
		"GIT_COMMITTER_EMAIL": "test@example.com",
		"GITHUB_TOKEN":        "",
		"GH_TOKEN":            "",
		"GH_CONFIG_DIR":       filepath.Join(dir, "gh"),
	} {
		os.Setenv(k, v)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

// ---- fake GitHub ----

// fakePR is a PR as the fake GraphQL API returns it (GraphQL JSON shape).
type fakePR map[string]any

// fakeGitHub serves the GraphQL and REST calls the service makes.
type fakeGitHub struct {
	t   *testing.T
	srv *httptest.Server

	mu sync.Mutex
	// repo "owner/name" → PRs
	prs map[string][]fakePR
	// tokens maps a token to the login it belongs to; others get 401.
	tokens map[string]string
	// graphql records each GraphQL request.
	graphql []gqlCall
	// limited makes the next GraphQL requests fail with this response.
	limited []func(http.ResponseWriter)
	// created records POST /pulls bodies.
	created []map[string]any
	// createErr, when set, is the status and message POST /pulls fails with.
	createErr *APIError
	// logs maps an Actions job id to its log.
	logs map[int64]string
	// delay slows GraphQL answers.
	delay time.Duration
}

type gqlCall struct {
	at       time.Time
	token    string
	repo     string
	branches []string
}

func newFakeGitHub(t *testing.T) *fakeGitHub {
	f := &fakeGitHub{
		t:      t,
		prs:    map[string][]fakePR{},
		tokens: map[string]string{"tok-active": "me", "tok-acme": "acme", "tok-env": "envuser"},
		logs:   map[int64]string{},
	}
	f.srv = httptest.NewServer(http.HandlerFunc(f.serve))
	t.Cleanup(f.srv.Close)
	return f
}

func (f *fakeGitHub) setPRs(repo string, prs ...fakePR) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.prs[repo] = prs
}

func (f *fakeGitHub) calls() []gqlCall {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]gqlCall(nil), f.graphql...)
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

var jobLogPath = regexp.MustCompile(`^/repos/([^/]+/[^/]+)/actions/jobs/(\d+)/logs$`)

func (f *fakeGitHub) serve(w http.ResponseWriter, r *http.Request) {
	// Blob downloads (the redirect target) carry their own signature.
	if strings.HasPrefix(r.URL.Path, "/blob/") {
		var id int64
		fmt.Sscan(strings.TrimPrefix(r.URL.Path, "/blob/"), &id)
		f.mu.Lock()
		log, ok := f.logs[id]
		f.mu.Unlock()
		if !ok || r.URL.Query().Get("sig") != "ok" {
			http.Error(w, "bad blob", http.StatusForbidden)
			return
		}
		_, _ = w.Write([]byte(log))
		return
	}
	token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
	f.mu.Lock()
	login, ok := f.tokens[token]
	f.mu.Unlock()
	if !ok {
		writeJSON(w, http.StatusUnauthorized, map[string]string{"message": "Bad credentials"})
		return
	}
	switch {
	case r.Method == http.MethodPost && r.URL.Path == "/graphql":
		f.serveGraphQL(w, r, token)
	case r.Method == http.MethodGet && r.URL.Path == "/user":
		writeJSON(w, http.StatusOK, map[string]string{"login": login})
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/pulls"):
		f.serveCreate(w, r, login)
	case r.Method == http.MethodGet && jobLogPath.MatchString(r.URL.Path):
		m := jobLogPath.FindStringSubmatch(r.URL.Path)
		http.Redirect(w, r, "/blob/"+m[2]+"?sig=ok", http.StatusFound)
	default:
		writeJSON(w, http.StatusNotFound, map[string]string{"message": "Not Found"})
	}
}

func (f *fakeGitHub) serveGraphQL(w http.ResponseWriter, r *http.Request, token string) {
	var req struct {
		Query     string            `json:"query"`
		Variables map[string]string `json:"variables"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		f.t.Errorf("fake graphql: %v", err)
		return
	}
	repo := req.Variables["owner"] + "/" + req.Variables["name"]
	var branches []string
	for i := 0; ; i++ {
		b, ok := req.Variables[fmt.Sprintf("b%d", i)]
		if !ok {
			break
		}
		branches = append(branches, b)
	}
	f.mu.Lock()
	f.graphql = append(f.graphql, gqlCall{at: time.Now(), token: token, repo: repo, branches: branches})
	var limit func(http.ResponseWriter)
	if len(f.limited) > 0 {
		limit, f.limited = f.limited[0], f.limited[1:]
	}
	prs, known := f.prs[repo]
	delay := f.delay
	f.mu.Unlock()
	time.Sleep(delay)
	if limit != nil {
		limit(w)
		return
	}
	if !known {
		writeJSON(w, http.StatusOK, map[string]any{
			"data":   map[string]any{"repository": nil},
			"errors": []map[string]any{{"type": "NOT_FOUND", "message": "Could not resolve to a Repository with the name '" + repo + "'."}},
		})
		return
	}
	repoData := map[string]any{}
	for i, b := range branches {
		nodes := []fakePR{}
		for _, p := range prs {
			if p["headRefName"] == b {
				nodes = append(nodes, p)
			}
		}
		repoData[fmt.Sprintf("b%d", i)] = map[string]any{"nodes": nodes}
	}
	writeJSON(w, http.StatusOK, map[string]any{"data": map[string]any{"repository": repoData}})
}

func (f *fakeGitHub) serveCreate(w http.ResponseWriter, r *http.Request, login string) {
	repo := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/repos/"), "/pulls")
	var body map[string]any
	_ = json.NewDecoder(r.Body).Decode(&body)
	f.mu.Lock()
	defer f.mu.Unlock()
	f.created = append(f.created, body)
	if f.createErr != nil {
		writeJSON(w, f.createErr.Status, map[string]any{"message": f.createErr.Message})
		return
	}
	n := 100 + len(f.created)
	pr := newPR(n, body["head"].(string))
	pr["title"] = body["title"]
	pr["baseRefName"] = body["base"]
	pr["isDraft"] = body["draft"]
	pr["author"] = map[string]any{"login": login}
	f.prs[repo] = append(f.prs[repo], pr)
	writeJSON(w, http.StatusCreated, map[string]any{
		"number": n, "title": body["title"], "html_url": pr["url"], "state": "open",
		"draft": body["draft"], "head": map[string]any{"ref": body["head"]},
		"base": map[string]any{"ref": body["base"]}, "user": map[string]any{"login": login},
		"updated_at": time.Now().UTC().Format(time.RFC3339),
	})
}

// newPR returns an open PR on branch with no checks, reviews or threads.
func newPR(number int, branch string) fakePR {
	return fakePR{
		"number":         number,
		"title":          fmt.Sprintf("PR %d", number),
		"url":            fmt.Sprintf("https://github.com/acme/widgets/pull/%d", number),
		"state":          "OPEN",
		"isDraft":        false,
		"headRefName":    branch,
		"baseRefName":    "main",
		"updatedAt":      "2026-12-01T10:00:00Z",
		"author":         map[string]any{"login": "me"},
		"reviewDecision": nil,
		"mergeable":      "MERGEABLE",
		"headRepository": map[string]any{"nameWithOwner": "acme/widgets"},
		"reviewThreads":  map[string]any{"nodes": []any{}},
		"commits":        map[string]any{"nodes": []any{map[string]any{"commit": map[string]any{"statusCheckRollup": nil}}}},
	}
}

// withChecks sets the head commit's check contexts.
func (p fakePR) withChecks(contexts ...map[string]any) fakePR {
	p["commits"] = map[string]any{"nodes": []any{map[string]any{"commit": map[string]any{
		"statusCheckRollup": map[string]any{"contexts": map[string]any{"nodes": contexts}},
	}}}}
	return p
}

func checkRun(name, status, conclusion string, jobID int64, app string) map[string]any {
	c := map[string]any{
		"__typename": "CheckRun", "name": name, "status": status, "detailsUrl": "https://ci.example/" + name,
		"databaseId": jobID, "checkSuite": map[string]any{"app": map[string]any{"slug": app}},
	}
	if conclusion != "" {
		c["conclusion"] = conclusion
	}
	return c
}

func statusContext(name, state string) map[string]any {
	return map[string]any{"__typename": "StatusContext", "context": name, "state": state, "targetUrl": "https://status.example/" + name}
}

// ---- fake gh ----

// fakeGh puts a gh script first on PATH. It knows two github.com accounts,
// "me" (active, token tok-active) and "acme" (token tok-acme), and logs its
// arguments to the returned file.
func fakeGh(t *testing.T) string {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake gh is a shell script")
	}
	dir := t.TempDir()
	logFile := filepath.Join(dir, "gh.log")
	script := `#!/bin/sh
echo "$*" >> "` + logFile + `"
case "$*" in
"auth status --json hosts --hostname github.com")
  echo '{"hosts":{"github.com":[{"state":"success","active":true,"host":"github.com","login":"me"},{"state":"success","active":false,"host":"github.com","login":"acme"},{"state":"error","active":false,"host":"github.com","login":"broken"}]}}' ;;
"auth token --hostname github.com --user acme") echo tok-acme ;;
"auth token --hostname github.com") echo tok-active ;;
*) echo "fake gh: unexpected $*" >&2; exit 1 ;;
esac
`
	writeScript(t, filepath.Join(dir, "gh"), script)
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	return logFile
}

func writeScript(t *testing.T, path, body string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

// noGh leaves only git's directory on PATH, so gh cannot be found.
func noGh(t *testing.T) {
	t.Helper()
	gitPath, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	if err := os.Symlink(gitPath, filepath.Join(dir, "git")); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir)
}

// ---- git repos and the daemon side ----

func run(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", append([]string{"-C", dir}, args...)...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func tempDir(t *testing.T) string {
	t.Helper()
	d, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return d
}

// newRepo makes a repo with one commit on main and the given origin.
func newRepo(t *testing.T, origin string) string {
	t.Helper()
	dir := filepath.Join(tempDir(t), "repo")
	run(t, filepath.Dir(dir), "-c", "init.defaultBranch=main", "init", "-q", dir)
	if err := os.WriteFile(filepath.Join(dir, "README"), []byte("hi\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, dir, "add", ".")
	run(t, dir, "commit", "-q", "-m", "init")
	if origin != "" {
		run(t, dir, "remote", "add", "origin", origin)
	}
	return dir
}

type fixture struct {
	t    *testing.T
	gh   *fakeGitHub
	bus  *events.Bus
	proj *projects.Service
	svc  *Service
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	bus := events.New()
	proj, err := projects.New(context.Background(), store.OpenTest(t), bus, projects.Options{
		WorktreeRoot: filepath.Join(tempDir(t), "workspaces"),
	})
	if err != nil {
		t.Fatal(err)
	}
	gh := newFakeGitHub(t)
	svc := New(bus, proj, Options{APIURL: gh.srv.URL})
	return &fixture{t: t, gh: gh, bus: bus, proj: proj, svc: svc}
}

func (f *fixture) addProject(origin string) *avenv1.Project {
	f.t.Helper()
	p, err := f.proj.AddProject(context.Background(), &avenv1.AddProjectRequest{Path: newRepo(f.t, origin)})
	if err != nil {
		f.t.Fatal(err)
	}
	return p
}

func (f *fixture) addWorktree(p *avenv1.Project, name string) *avenv1.Worktree {
	f.t.Helper()
	wt, err := f.proj.CreateWorktree(context.Background(), &avenv1.CreateWorktreeRequest{ProjectId: p.Id, Name: name})
	if err != nil {
		f.t.Fatal(err)
	}
	return wt
}

func (f *fixture) items(projectID string) map[string]*avenv1.WorktreePullRequest {
	f.t.Helper()
	m := map[string]*avenv1.WorktreePullRequest{}
	for _, it := range f.svc.ListPullRequests(context.Background(), projectID) {
		m[it.Branch] = it
	}
	return m
}

func (f *fixture) refresh() {
	f.t.Helper()
	if err := f.svc.refresh(context.Background(), scope{}); err != nil {
		f.t.Fatal(err)
	}
}

// eventually polls cond for up to 5s.
func eventually(t *testing.T, what string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatalf("timed out waiting for %s", what)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

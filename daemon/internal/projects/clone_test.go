package projects

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func TestNormalizeCloneURL(t *testing.T) {
	home := "/home/me"
	if runtime.GOOS == "windows" {
		t.Skip("paths in the table are unix paths")
	}
	for _, c := range []struct{ in, url, name string }{
		{"octocat/Hello-World", "https://github.com/octocat/Hello-World.git", "Hello-World"},
		{"octocat/Hello-World.git", "https://github.com/octocat/Hello-World.git", "Hello-World"},
		{"  octocat/hello.js  ", "https://github.com/octocat/hello.js.git", "hello.js"},
		{"github.com/octocat/Hello-World", "https://github.com/octocat/Hello-World.git", "Hello-World"},
		{"https://github.com/octocat/Hello-World", "https://github.com/octocat/Hello-World.git", "Hello-World"},
		{"https://github.com/octocat/Hello-World.git", "https://github.com/octocat/Hello-World.git", "Hello-World"},
		{"https://github.com/octocat/Hello-World/", "https://github.com/octocat/Hello-World.git", "Hello-World"},
		{"https://github.com/octocat/Hello-World/tree/main/src", "https://github.com/octocat/Hello-World.git", "Hello-World"},
		{"https://www.github.com/octocat/Hello-World", "https://github.com/octocat/Hello-World.git", "Hello-World"},
		{"git@github.com:octocat/Hello-World.git", "git@github.com:octocat/Hello-World.git", "Hello-World"},
		{"git@github.com:octocat/Hello-World", "git@github.com:octocat/Hello-World", "Hello-World"},
		{"ssh://git@github.com/octocat/Hello-World.git", "ssh://git@github.com/octocat/Hello-World.git", "Hello-World"},
		{"https://gitlab.com/group/sub/proj.git", "https://gitlab.com/group/sub/proj.git", "proj"},
		{"git@gitlab.example.com:group/proj.git", "git@gitlab.example.com:group/proj.git", "proj"},
		{"git://example.com/proj.git", "git://example.com/proj.git", "proj"},
		{"file:///srv/git/proj.git", "file:///srv/git/proj.git", "proj"},
		{"/srv/git/proj.git", "/srv/git/proj.git", "proj"},
		{"~/src/proj", "/home/me/src/proj", "proj"},
	} {
		u, n, err := NormalizeCloneURL(c.in, home)
		if err != nil || u != c.url || n != c.name {
			t.Errorf("NormalizeCloneURL(%q) = %q, %q, %v; want %q, %q", c.in, u, n, err, c.url, c.name)
		}
	}
	for _, bad := range []string{"", "  ", "-uhack", "octocat", "https://github.com/octocat", "ftp://x/y.git", "a b/c", "~other/x", "https://example.com/"} {
		if u, _, err := NormalizeCloneURL(bad, home); err == nil {
			t.Errorf("NormalizeCloneURL(%q) = %q, want an error", bad, u)
		}
	}
}

func TestExpandHome(t *testing.T) {
	home := canonical(t.TempDir())
	for in, want := range map[string]string{
		"~":          home,
		"~/aven":     filepath.Join(home, "aven"),
		"~/a/../b/":  filepath.Join(home, "b"),
		home + "/x/": filepath.Join(home, "x"),
	} {
		if got, err := ExpandHome(in, home); err != nil || got != want {
			t.Errorf("ExpandHome(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"relative/dir", "~bob/x", ""} {
		if _, err := ExpandHome(bad, home); err == nil {
			t.Errorf("ExpandHome(%q): want an error", bad)
		}
	}
}

func TestRepoKey(t *testing.T) {
	a := repoKey("https://github.com/Octocat/Hello-World.git")
	for _, u := range []string{"git@github.com:octocat/Hello-World.git", "ssh://git@github.com/octocat/hello-world", "https://github.com/octocat/Hello-World"} {
		if repoKey(u) != a {
			t.Errorf("repoKey(%q) = %q, want %q", u, repoKey(u), a)
		}
	}
	if repoKey("https://github.com/octocat/other") == a {
		t.Error("different repos compare equal")
	}
	dir := canonical(t.TempDir())
	if repoKey(dir) != repoKey("file://"+filepath.ToSlash(dir)) {
		t.Errorf("path and file URL differ: %q %q", repoKey(dir), repoKey("file://"+dir))
	}
}

func TestClassifyCloneError(t *testing.T) {
	for msg, want := range map[string]avenv1.CloneFailureKind{
		"remote: Repository not found.\nfatal: repository 'https://github.com/a/b.git/' not found":      avenv1.CloneFailureKind_CLONE_FAILURE_KIND_NOT_FOUND,
		"fatal: could not read Username for 'https://github.com': terminal prompts disabled":            avenv1.CloneFailureKind_CLONE_FAILURE_KIND_AUTH,
		"git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository.": avenv1.CloneFailureKind_CLONE_FAILURE_KIND_AUTH,
		"fatal: Authentication failed for 'https://github.com/a/b.git/'":                                avenv1.CloneFailureKind_CLONE_FAILURE_KIND_AUTH,
		"fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com":     avenv1.CloneFailureKind_CLONE_FAILURE_KIND_NETWORK,
		"ssh: connect to host github.com port 22: Connection refused":                                   avenv1.CloneFailureKind_CLONE_FAILURE_KIND_NETWORK,
		"fatal: could not create work tree dir 'x': Permission denied":                                  avenv1.CloneFailureKind_CLONE_FAILURE_KIND_OTHER,
		"fatal: repository '/nope' does not exist":                                                      avenv1.CloneFailureKind_CLONE_FAILURE_KIND_NOT_FOUND,
		"error: something unusual": avenv1.CloneFailureKind_CLONE_FAILURE_KIND_OTHER,
	} {
		if got := classifyCloneError(msg); got != want {
			t.Errorf("classify(%q) = %v, want %v", msg, got, want)
		}
	}
}

// newBare makes a bare repository with one commit, named name.git.
func newBare(t *testing.T, name string) string {
	t.Helper()
	src := newRepo(t, name)
	for i := 0; i < 50; i++ {
		write(t, filepath.Join(src, "f", strings.Repeat("x", 1+i%5)+string(rune('a'+i%26))+".txt"), strings.Repeat("data ", 2000+i))
	}
	run(t, src, "add", ".")
	run(t, src, "commit", "-q", "-m", "files")
	bare := filepath.Join(canonical(t.TempDir()), name+".git")
	run(t, filepath.Dir(bare), "clone", "-q", "--bare", src, bare)
	return bare
}

type cloneClient struct {
	c    *rpc.TestClient
	home string
	svc  *Service
}

func newCloneClient(t *testing.T) *cloneClient {
	t.Helper()
	home := canonical(t.TempDir())
	f := newFixture(t, Options{HomeDir: home})
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	return &cloneClient{c: rpc.StartTest(t, srv), home: home, svc: f.svc}
}

// clone runs clone_project to its end and returns every event.
func (cc *cloneClient) clone(t *testing.T, req *avenv1.CloneProjectRequest) ([]*avenv1.CloneEvent, *avenv1.Error) {
	t.Helper()
	id := cc.c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CloneProject{CloneProject: req}})
	var events []*avenv1.CloneEvent
	for {
		r := cc.c.Next(id)
		if e := r.GetCloneEvent(); e != nil {
			events = append(events, e)
		}
		if r.GetError() != nil {
			return events, r.GetError()
		}
		if r.End {
			return events, nil
		}
	}
}

func last(events []*avenv1.CloneEvent) *avenv1.CloneEvent {
	if len(events) == 0 {
		return nil
	}
	return events[len(events)-1]
}

func TestCloneProjectHandler(t *testing.T) {
	cc := newCloneClient(t)
	bare := newBare(t, "tool")

	// file:// URL into the default projects folder (~/aven/projects).
	events, e := cc.clone(t, &avenv1.CloneProjectRequest{Url: "file://" + filepath.ToSlash(bare)})
	if e != nil {
		t.Fatalf("clone: %v", e)
	}
	dest := filepath.Join(cc.home, "aven", "projects", "tool")
	p := last(events).GetProject()
	if p.GetPath() != dest || p.GetName() != "tool" {
		t.Fatalf("project: %v (events %v)", p, events)
	}
	if events[0].GetProgress().GetPhase() != "Starting" || events[0].GetProgress().GetDestination() != dest {
		t.Fatalf("first event: %v", events[0])
	}
	phases := map[string]bool{}
	for _, ev := range events {
		if pr := ev.GetProgress(); pr != nil {
			phases[pr.GetPhase()] = true
			if pr.GetPercent() < -1 || pr.GetPercent() > 100 {
				t.Fatalf("percent %d", pr.GetPercent())
			}
		}
	}
	if !phases["Receiving objects"] {
		t.Fatalf("no git progress phases: %v", phases)
	}
	if _, err := os.Stat(filepath.Join(dest, "README.md")); err != nil {
		t.Fatal(err)
	}
	// Added: listed, with its main worktree.
	r := cc.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if l := r.GetProjectList().GetProjects(); len(l) != 1 || l[0].GetId() != p.GetId() {
		t.Fatalf("list: %v", r)
	}

	// The same again: the destination exists and is the same repository.
	events, e = cc.clone(t, &avenv1.CloneProjectRequest{Url: bare})
	if fl := last(events).GetFailure(); e != nil || fl.GetKind() != avenv1.CloneFailureKind_CLONE_FAILURE_KIND_DESTINATION_EXISTS || !fl.GetSameRepository() || fl.GetDestination() != dest {
		t.Fatalf("existing same repo: %v %v", events, e)
	}
	// Another repository with the same name: exists, not the same.
	other := newBare(t, "tool")
	events, _ = cc.clone(t, &avenv1.CloneProjectRequest{Url: other})
	if fl := last(events).GetFailure(); fl.GetKind() != avenv1.CloneFailureKind_CLONE_FAILURE_KIND_DESTINATION_EXISTS || fl.GetSameRepository() {
		t.Fatalf("existing other repo: %v", events)
	}
	if _, err := os.Stat(filepath.Join(dest, "README.md")); err != nil {
		t.Fatal("existing destination was touched")
	}

	// A plain path, a ~ parent and a name; an empty existing folder is fine.
	if err := os.MkdirAll(filepath.Join(cc.home, "src", "renamed"), 0o755); err != nil {
		t.Fatal(err)
	}
	events, e = cc.clone(t, &avenv1.CloneProjectRequest{Url: other, ParentDir: "~/src", Name: "renamed"})
	if p := last(events).GetProject(); e != nil || p.GetPath() != filepath.Join(cc.home, "src", "renamed") || p.GetName() != "renamed" {
		t.Fatalf("path clone: %v %v", events, e)
	}

	// Missing repository: not found, nothing left behind.
	events, e = cc.clone(t, &avenv1.CloneProjectRequest{Url: filepath.Join(cc.home, "nope.git"), ParentDir: "~/x"})
	if fl := last(events).GetFailure(); e != nil || fl.GetKind() != avenv1.CloneFailureKind_CLONE_FAILURE_KIND_NOT_FOUND {
		t.Fatalf("missing: %v %v", events, e)
	}
	if _, err := os.Stat(filepath.Join(cc.home, "x", "nope")); !os.IsNotExist(err) {
		t.Fatalf("left %v", err)
	}

	// Bad input is an error frame.
	if _, e = cc.clone(t, &avenv1.CloneProjectRequest{Url: "not a url"}); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("bad url: %v", e)
	}
	if _, e = cc.clone(t, &avenv1.CloneProjectRequest{Url: bare, ParentDir: "relative"}); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("relative parent: %v", e)
	}
}

func TestCloneUsesProjectsDirSetting(t *testing.T) {
	cc := newCloneClient(t)
	r := cc.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetProjectSettings{GetProjectSettings: &avenv1.GetProjectSettingsRequest{}}})
	if st := r.GetProjectSettings(); st.GetProjectsDir() != "~/aven/projects" || st.GetProjectsDirPath() != filepath.Join(cc.home, "aven", "projects") || st.GetDefaultProjectsDir() != "~/aven/projects" {
		t.Fatalf("defaults: %v", r)
	}
	r = cc.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetProjectSettings{SetProjectSettings: &avenv1.SetProjectSettingsRequest{ProjectsDir: "~/code/"}}})
	if st := r.GetProjectSettings(); st.GetProjectsDir() != "~/code" || st.GetProjectsDirPath() != filepath.Join(cc.home, "code") {
		t.Fatalf("set: %v", r)
	}
	r = cc.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetProjectSettings{SetProjectSettings: &avenv1.SetProjectSettingsRequest{ProjectsDir: "code"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("relative: %v", r)
	}
	events, e := cc.clone(t, &avenv1.CloneProjectRequest{Url: newBare(t, "lib")})
	if p := last(events).GetProject(); e != nil || p.GetPath() != filepath.Join(cc.home, "code", "lib") {
		t.Fatalf("clone: %v %v", events, e)
	}
	// Reset.
	r = cc.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetProjectSettings{SetProjectSettings: &avenv1.SetProjectSettingsRequest{}}})
	if r.GetProjectSettings().GetProjectsDir() != "~/aven/projects" {
		t.Fatalf("reset: %v", r)
	}
}

// fakeGit puts a git first on PATH whose clone writes part of the
// destination, prints progress, runs hang (shell, with $marker set) and
// waits for it. Other git commands go to the real git. hang must write
// the helper's pid to $marker once it is running; the test waits for it.
func fakeGit(t *testing.T, hang string) (marker string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake git is a shell script")
	}
	real, err := exec.LookPath("git")
	if err != nil {
		t.Fatal(err)
	}
	bin := t.TempDir()
	marker = filepath.Join(t.TempDir(), "pid")
	script := `#!/bin/sh
for a; do last="$a"; done
case " $* " in
*" clone "*)
  mkdir -p "$last/.git" && echo partial > "$last/.git/HEAD"
  echo "Cloning into '$last'..." >&2
  printf 'Receiving objects:  10%% (1/10)\r' >&2
  printf 'Receiving objects:  40%% (4/10)\r' >&2
  marker='` + marker + `'
  ` + hang + `
  wait
  exit 0 ;;
esac
exec '` + real + `' "$@"
`
	if err := os.WriteFile(filepath.Join(bin, "git"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin+string(os.PathListSeparator)+os.Getenv("PATH"))
	return marker
}

// startCancellableClone starts a clone through the fake git and returns
// once git has printed progress and its helper is running.
func startCancellableClone(t *testing.T, cc *cloneClient, marker string) (id uint64, dest string, helperPid int) {
	t.Helper()
	id = cc.c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CloneProject{CloneProject: &avenv1.CloneProjectRequest{Url: "octocat/Hello-World"}}})
	dest = filepath.Join(cc.home, "aven", "projects", "Hello-World")
	// The first progress of a phase is always sent; later ones may be
	// throttled, so take whichever "Receiving objects" frame comes first.
	for {
		r := cc.c.Next(id)
		if pr := r.GetCloneEvent().GetProgress(); pr.GetPhase() == "Receiving objects" {
			if pr.GetUrl() != "https://github.com/octocat/Hello-World.git" || pr.GetPercent() != 10 {
				t.Fatalf("progress %v", pr)
			}
			break
		}
		if r.End {
			t.Fatalf("ended early: %v", r)
		}
	}
	// The fake git ran (not a git found some other way) and its helper is
	// up, so cancelling does not race the helper's fork.
	deadline := time.Now().Add(10 * time.Second)
	for {
		b, err := os.ReadFile(marker)
		if pid, perr := strconv.Atoi(strings.TrimSpace(string(b))); err == nil && perr == nil && pid > 0 {
			helperPid = pid
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("fake git did not run: %v", err)
		}
		time.Sleep(10 * time.Millisecond)
	}
	if _, err := os.Stat(filepath.Join(dest, ".git", "HEAD")); err != nil {
		t.Fatal("fake clone wrote nothing")
	}
	return id, dest, helperPid
}

// cancelClone cancels id and checks the clone ends unadded and its
// partial destination is removed.
func cancelClone(t *testing.T, cc *cloneClient, id uint64, dest string) {
	t.Helper()
	cc.c.Cancel(id)
	for {
		r := cc.c.Next(id)
		if r.End {
			if r.GetCloneEvent().GetProject() != nil {
				t.Fatalf("cancelled clone was added: %v", r)
			}
			break
		}
	}
	if _, err := os.Stat(dest); !os.IsNotExist(err) {
		t.Fatalf("partial clone not removed: %v", err)
	}
	list, err := cc.svc.ListProjects(context.Background())
	if err != nil || len(list) != 0 {
		t.Fatalf("projects after cancel: %v %v", list, err)
	}
}

// Cancelling kills git's process group, child processes included.
func TestCloneCancelRemovesPartialClone(t *testing.T) {
	marker := fakeGit(t, `sleep 30 & echo $! > "$marker"`)
	cc := newCloneClient(t)
	id, dest, _ := startCancellableClone(t, cc, marker)
	cancelClone(t, cc, id, dest)
}

package knowledge

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// TestMain isolates git, gh and the agent CLIs' homes from the machine.
func TestMain(m *testing.M) {
	dir, err := os.MkdirTemp("", "aven-knowledge-test")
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
		"GH_CONFIG_DIR":       filepath.Join(dir, "gh"),
		"CLAUDE_CONFIG_DIR":   filepath.Join(dir, "claude"),
		"CODEX_HOME":          filepath.Join(dir, "codex"),
	} {
		os.Setenv(k, v)
	}
	code := m.Run()
	os.RemoveAll(dir)
	os.Exit(code)
}

type fakeProjects []*avenv1.Project

func (f fakeProjects) ListProjects(context.Context) ([]*avenv1.Project, error) { return f, nil }

type fixture struct {
	t    *testing.T
	svc  *Service
	bus  *events.Bus
	c    *rpc.TestClient
	root string
}

func newFixture(t *testing.T, apiURL string) *fixture {
	t.Helper()
	bus := events.New()
	root := filepath.Join(tempDir(t), "vaults")
	svc, err := New(context.Background(), store.OpenTest(t), bus,
		fakeProjects{{Id: "prj_1", Name: "aven"}}, Options{VaultRoot: root, APIURL: apiURL})
	if err != nil {
		t.Fatal(err)
	}
	srv := rpc.NewTestServer(t)
	svc.Register(srv)
	return &fixture{t: t, svc: svc, bus: bus, c: rpc.StartTest(t, srv), root: root}
}

// call sends a call and fails the test on an error frame.
func (f *fixture) call(fr *avenv1.ClientFrame) *avenv1.ServerFrame {
	f.t.Helper()
	r := f.c.Call(fr)
	if r.GetError() != nil {
		f.t.Fatalf("%T: %v", fr.Call, r.GetError())
	}
	return r
}

// distill runs the distill stream and returns its draft frame (or the
// error frame).
func (f *fixture) distill(req *avenv1.DistillRequest) *avenv1.ServerFrame {
	f.t.Helper()
	id := f.c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_Distill{Distill: req}})
	r := f.c.Next(id)
	if r.GetDistillDraft() != nil {
		if end := f.c.Next(id); !end.End || end.Body != nil {
			f.t.Fatalf("after the draft: %v", end)
		}
	}
	return r
}

func (f *fixture) connect(req *avenv1.ConnectVaultRequest) *avenv1.Vault {
	f.t.Helper()
	return f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ConnectVault{ConnectVault: req}}).GetVault()
}

func (f *fixture) save(req *avenv1.SaveNotesRequest) *avenv1.SaveNotesResult {
	f.t.Helper()
	return f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SaveNotes{SaveNotes: req}}).GetSaveNotesResult()
}

func tempDir(t *testing.T) string {
	t.Helper()
	d, err := filepath.EvalSymlinks(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func run(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", args...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

func write(t *testing.T, path, data string) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, []byte(data), 0o644); err != nil {
		t.Fatal(err)
	}
}

func read(t *testing.T, path string) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// newRemote makes a bare repo on main seeded with files, and returns its path.
func newRemote(t *testing.T, files map[string]string) string {
	t.Helper()
	base := tempDir(t)
	bare := filepath.Join(base, "brain.git")
	run(t, base, "-c", "init.defaultBranch=main", "init", "-q", "--bare", bare)
	if len(files) > 0 {
		seed := filepath.Join(base, "seed")
		run(t, base, "clone", "-q", bare, seed)
		run(t, seed, "checkout", "-q", "-b", "main")
		for p, c := range files {
			write(t, filepath.Join(seed, p), c)
		}
		run(t, seed, "add", "-A")
		run(t, seed, "commit", "-q", "-m", "seed")
		run(t, seed, "push", "-q", "origin", "main")
	}
	return bare
}

// otherClone clones the remote elsewhere, commits a file and pushes.
func otherClone(t *testing.T, bare, file, content string) {
	t.Helper()
	dir := filepath.Join(tempDir(t), "other")
	run(t, filepath.Dir(dir), "clone", "-q", bare, dir)
	write(t, filepath.Join(dir, file), content)
	run(t, dir, "add", "-A")
	run(t, dir, "commit", "-q", "-m", "other: "+file)
	run(t, dir, "push", "-q", "origin", "HEAD")
}

func writeScript(t *testing.T, dir, name, body string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake CLIs are shell scripts")
	}
	if err := os.WriteFile(filepath.Join(dir, name), []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
}

// onPath puts dir first on PATH for the test.
func onPath(t *testing.T, dir string) {
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

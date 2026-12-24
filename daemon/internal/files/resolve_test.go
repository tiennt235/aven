package files

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func resolveReq(root, cwd string, paths ...string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ResolvePaths{ResolvePaths: &avenv1.ResolvePathsRequest{Root: root, Cwd: cwd, Paths: paths}}}
}

func resolved(t *testing.T, c *rpc.TestClient, f *avenv1.ClientFrame) []*avenv1.ResolvedPath {
	t.Helper()
	got := wantOK(t, c.Call(f)).GetResolvedPaths().GetPaths()
	if want := len(f.GetResolvePaths().GetPaths()); len(got) != want {
		t.Fatalf("%d answers for %d paths", len(got), want)
	}
	return got
}

func TestResolvePaths(t *testing.T) {
	skipOnWindows(t, "POSIX paths and symlinks")
	root, outside := searchRepo(t)
	home := filepath.Dir(root)
	setHome(t, home)
	mustWrite(t, filepath.Join(root, "docs", "ghi chú phát hành.md"), "x\n", 0o644)
	mustWrite(t, filepath.Join(root, "src", "chat", "View.tsx"), "x\n", 0o644)
	mustWrite(t, filepath.Join(root, "src", "chat", "index.ts"), "x\n", 0o644)
	mustWrite(t, filepath.Join(root, "docs", "index.ts"), "x\n", 0o644)
	if err := os.Remove(filepath.Join(root, "src", "util_test.go")); err != nil {
		t.Fatal(err)
	}
	c, _, _ := start(t, Options{})
	const file, dir, none = avenv1.FileKind_FILE_KIND_FILE, avenv1.FileKind_FILE_KIND_DIR, avenv1.FileKind_FILE_KIND_UNSPECIFIED
	in := func(rel string) string { return filepath.Join(root, rel) }
	cases := []struct {
		name, cwd, path, want string
		kind                  avenv1.FileKind
	}{
		{"relative to root", "", "src/main.go", in("src/main.go"), file},
		{"dot slash", "", "./src/main.go", in("src/main.go"), file},
		{"relative to cwd", in("src"), "chat/View.tsx", in("src/chat/View.tsx"), file},
		{"parent of cwd", in("src/chat"), "../main.go", in("src/main.go"), file},
		{"root when cwd has none", in("src/chat"), "src/main.go", in("src/main.go"), file},
		{"cwd outside root is ignored", outside, "secret.txt", "", none},
		{"absolute", "", in("src/main.go"), in("src/main.go"), file},
		{"absolute outside root", "", filepath.Join(outside, "secret.txt"), filepath.Join(outside, "secret.txt"), file},
		{"home", "", "~/outside/secret.txt", filepath.Join(outside, "secret.txt"), file},
		{"another user's home", "", "~root/x", "", none},
		{"git diff prefix", "", "b/src/main.go", in("src/main.go"), file},
		{"spaces and accents", "", "docs/ghi chú phát hành.md", in("docs/ghi chú phát hành.md"), file},
		{"folder", "", "src/chat/", in("src/chat"), dir},
		{"absolute folder", "", in("src"), in("src"), dir},
		{"folder outside root", "", outside, "", none},
		{"root itself", "", root, "", none},
		{"bare name, one file", "", "View.tsx", in("src/chat/View.tsx"), file},
		{"bare name, several files", "", "index.ts", "", none},
		{"bare name, deleted file", "", "util_test.go", "", none},
		{"bare name, ignored file", "", "x.txt", "", none},
		{"gone", "", "src/gone.ts", "", none},
		{"not a path", "", "and/or", "", none},
		{"leaves root", "", "../outside/secret.txt", "", none},
		{"leaves root from cwd", in("src"), "../../outside/secret.txt", "", none},
		{"symlink that leaves root", "", "secret-link.txt", "", none},
		{"through a symlinked folder", "", "link/secret.txt", "", none},
		{"git's own files", "", ".git/config", "", none},
		{"empty", "", "", "", none},
		{"too long", "", strings.Repeat("a/", 600) + "x", "", none},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := resolved(t, c, resolveReq(root, tc.cwd, tc.path))[0]
			if got.GetPath() != tc.want || got.GetKind() != tc.kind {
				t.Fatalf("%q = %q %v, want %q %v", tc.path, got.GetPath(), got.GetKind(), tc.want, tc.kind)
			}
		})
	}

	// Answers keep the order of the question.
	got := resolved(t, c, resolveReq(root, "", "nope.ts", "a.txt", "src/main.go"))
	if got[0].GetPath() != "" || got[1].GetPath() != in("a.txt") || got[2].GetPath() != in("src/main.go") {
		t.Fatalf("order: %v", got)
	}
}

// A worktree reached through a symlink: paths come back under the name the
// client uses, so a link and the file tree open the same tab.
func TestResolvePathsSymlinkedRoot(t *testing.T) {
	skipOnWindows(t, "symlinks")
	root, _ := searchRepo(t)
	alias := filepath.Join(t.TempDir(), "alias")
	if err := os.Symlink(root, alias); err != nil {
		t.Fatal(err)
	}
	real, err := filepath.EvalSymlinks(root)
	if err != nil {
		t.Fatal(err)
	}
	c, _, _ := start(t, Options{})
	want := filepath.Join(alias, "src", "main.go")
	for i, got := range resolved(t, c, resolveReq(alias, filepath.Join(real, "src"), "main.go", "src/main.go", filepath.Join(real, "src", "main.go"), want)) {
		if got.GetPath() != want {
			t.Errorf("path %d = %q, want %q", i, got.GetPath(), want)
		}
	}
}

func TestResolvePathsErrors(t *testing.T) {
	c, _, _ := start(t, Options{})
	root := t.TempDir()
	wantErr(t, c.Call(resolveReq("relative", "", "x")), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "absolute")
	wantErr(t, c.Call(resolveReq(filepath.Join(root, "gone"), "", "x")), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
	wantErr(t, c.Call(resolveReq(root, "", make([]string, maxResolvePaths+1)...)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "too many")
}

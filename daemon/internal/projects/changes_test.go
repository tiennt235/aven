package projects

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func find(list []*avenv1.GitChange, path string) *avenv1.GitChange {
	for _, c := range list {
		if c.Path == path {
			return c
		}
	}
	return nil
}

// changesClient serves the projects calls and adds repo as a project.
func changesClient(t *testing.T, repo string) (*rpc.TestClient, *avenv1.Worktree) {
	t.Helper()
	f := newFixture(t, Options{})
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	p := f.add(t, repo)
	list := f.list(t, p.Id)
	if len(list) != 1 {
		t.Fatalf("worktrees: %v", list)
	}
	return c, list[0]
}

func gitChanges(t *testing.T, c *rpc.TestClient, id string) *avenv1.GitChanges {
	t.Helper()
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitChanges{GitChanges: &avenv1.GitChangesRequest{WorktreeId: id}}})
	if r.GetError() != nil {
		t.Fatalf("git_changes: %v", r.GetError())
	}
	return r.GetGitChanges()
}

func gitDiff(t *testing.T, c *rpc.TestClient, req *avenv1.GitDiffRequest) *avenv1.GitDiff {
	t.Helper()
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitDiff{GitDiff: req}})
	if r.GetError() != nil {
		t.Fatalf("git_diff %s: %v", req.Path, r.GetError())
	}
	return r.GetGitDiff()
}

func TestGitChangesAndDiff(t *testing.T) {
	repo := newRepo(t, "app")
	write(t, filepath.Join(repo, "a.txt"), "one\ntwo\nthree\n")
	write(t, filepath.Join(repo, "old.txt"), "moving\nfile\n")
	if err := os.WriteFile(filepath.Join(repo, "img.bin"), []byte{0, 1, 2, 3}, 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, repo, "add", ".")
	run(t, repo, "commit", "-q", "-m", "files")

	// Modified in the work tree only: one line changed, one added.
	write(t, filepath.Join(repo, "a.txt"), "one\nTWO\nthree\nfour\n")
	// Staged new file, then edited again (both groups).
	write(t, filepath.Join(repo, "new.txt"), "x\ny\n")
	run(t, repo, "add", "new.txt")
	write(t, filepath.Join(repo, "new.txt"), "x\ny\nz\n")
	// Staged rename.
	run(t, repo, "mv", "old.txt", "moved.txt")
	// Binary change, unstaged.
	if err := os.WriteFile(filepath.Join(repo, "img.bin"), []byte{0, 9, 9, 9, 9}, 0o644); err != nil {
		t.Fatal(err)
	}
	// Untracked file, in a folder.
	write(t, filepath.Join(repo, "notes", "todo.md"), "a\nb\nc")

	c, wt := changesClient(t, repo)
	ch := gitChanges(t, c, wt.Id)

	if m := find(ch.Unstaged, "a.txt"); m == nil || m.Status != "M" || m.Added != 2 || m.Removed != 1 {
		t.Fatalf("a.txt unstaged: %v", m)
	}
	if s := find(ch.Staged, "new.txt"); s == nil || s.Status != "A" || s.Added != 2 || s.Removed != 0 {
		t.Fatalf("new.txt staged: %v", s)
	}
	if u := find(ch.Unstaged, "new.txt"); u == nil || u.Status != "M" || u.Added != 1 {
		t.Fatalf("new.txt unstaged: %v", u)
	}
	if r := find(ch.Staged, "moved.txt"); r == nil || r.Status != "R" || r.OrigPath != "old.txt" || r.Added != 0 || r.Removed != 0 {
		t.Fatalf("rename: %v", r)
	}
	if b := find(ch.Unstaged, "img.bin"); b == nil || !b.Binary || b.Added != -1 {
		t.Fatalf("binary: %v", b)
	}
	if u := find(ch.Untracked, "notes/todo.md"); u == nil || u.Status != "?" || u.Added != 3 {
		t.Fatalf("untracked: %v (all %v)", u, ch.Untracked)
	}
	if len(ch.Conflicted) != 0 || ch.Truncated {
		t.Fatalf("conflicted/truncated: %v", ch)
	}

	d := gitDiff(t, c, &avenv1.GitDiffRequest{WorktreeId: wt.Id, Path: "a.txt"})
	if !strings.Contains(d.Text, "-two\n+TWO\n") || !strings.Contains(d.Text, "+four\n") || d.Binary || d.Truncated {
		t.Fatalf("a.txt diff: %+v", d)
	}
	d = gitDiff(t, c, &avenv1.GitDiffRequest{WorktreeId: wt.Id, Path: "new.txt", Staged: true})
	if !strings.Contains(d.Text, "new file mode") || !strings.Contains(d.Text, "+y\n") || strings.Contains(d.Text, "+z") {
		t.Fatalf("new.txt staged diff: %q", d.Text)
	}
	d = gitDiff(t, c, &avenv1.GitDiffRequest{WorktreeId: wt.Id, Path: "moved.txt", OrigPath: "old.txt", Staged: true})
	if !strings.Contains(d.Text, "rename from old.txt") || !strings.Contains(d.Text, "rename to moved.txt") {
		t.Fatalf("rename diff: %q", d.Text)
	}
	d = gitDiff(t, c, &avenv1.GitDiffRequest{WorktreeId: wt.Id, Path: "img.bin"})
	if !d.Binary {
		t.Fatalf("binary diff: %+v", d)
	}
	d = gitDiff(t, c, &avenv1.GitDiffRequest{WorktreeId: wt.Id, Path: "notes/todo.md"})
	if !strings.Contains(d.Text, "+a\n+b\n+c") {
		t.Fatalf("untracked diff: %q", d.Text)
	}

	// Paths outside the worktree and unknown worktrees are refused.
	for _, p := range []string{"../x", "/etc/passwd", "", "a/../../x"} {
		r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitDiff{GitDiff: &avenv1.GitDiffRequest{WorktreeId: wt.Id, Path: p}}})
		if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Fatalf("path %q: %v", p, r)
		}
	}
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitChanges{GitChanges: &avenv1.GitChangesRequest{WorktreeId: "wt_nope"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown worktree: %v", r)
	}
}

func TestGitChangesConflict(t *testing.T) {
	repo := newRepo(t, "app")
	run(t, repo, "checkout", "-q", "-b", "other")
	write(t, filepath.Join(repo, "README.md"), "theirs\n")
	run(t, repo, "commit", "-q", "-am", "theirs")
	run(t, repo, "checkout", "-q", "main")
	write(t, filepath.Join(repo, "README.md"), "ours\n")
	run(t, repo, "commit", "-q", "-am", "ours")
	// The merge fails with a conflict; that is the point.
	_ = runErr(repo, "merge", "-q", "other")

	c, wt := changesClient(t, repo)
	ch := gitChanges(t, c, wt.Id)
	if u := find(ch.Conflicted, "README.md"); u == nil || u.Status != "U" || u.Code != "UU" {
		t.Fatalf("conflict: %v", ch)
	}
	if find(ch.Staged, "README.md") != nil || find(ch.Unstaged, "README.md") != nil {
		t.Fatalf("conflict listed twice: %v", ch)
	}
	d := gitDiff(t, c, &avenv1.GitDiffRequest{WorktreeId: wt.Id, Path: "README.md"})
	if !strings.Contains(d.Text, "<<<<<<<") {
		t.Fatalf("conflict diff: %q", d.Text)
	}
}

func TestGitChangesTruncated(t *testing.T) {
	repo := newRepo(t, "app")
	for i := 0; i < maxChanges+5; i++ {
		write(t, filepath.Join(repo, "many", strings.Repeat("f", 1+i%3)+strconv.Itoa(i)), "x\n")
	}
	c, wt := changesClient(t, repo)
	ch := gitChanges(t, c, wt.Id)
	if !ch.Truncated || len(ch.Untracked) != maxChanges {
		t.Fatalf("truncated %v, %d untracked", ch.Truncated, len(ch.Untracked))
	}
}

func TestWorktreeInfo(t *testing.T) {
	upstream := newRepo(t, "up")
	clone := filepath.Join(canonical(t.TempDir()), "app")
	run(t, filepath.Dir(clone), "clone", "-q", upstream, clone)
	write(t, filepath.Join(clone, "local.txt"), "x\n")
	run(t, clone, "add", ".")
	run(t, clone, "commit", "-q", "-m", "Local work")
	write(t, filepath.Join(upstream, "up.txt"), "y\n")
	run(t, upstream, "add", ".")
	run(t, upstream, "commit", "-q", "-m", "upstream work")
	run(t, clone, "fetch", "-q")
	// A token in the URL never leaves the daemon.
	run(t, clone, "remote", "set-url", "origin", "https://user:secret@example.invalid/team/app.git")

	c, wt := changesClient(t, clone)
	call := func() *avenv1.WorktreeInfo {
		r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WorktreeInfo{WorktreeInfo: &avenv1.WorktreeInfoRequest{WorktreeId: wt.Id}}})
		if r.GetError() != nil {
			t.Fatalf("worktree_info: %v", r.GetError())
		}
		return r.GetWorktreeInfo()
	}
	info := call()
	if info.Branch != "main" || info.Upstream != "origin/main" || info.Ahead != 1 || info.Behind != 1 {
		t.Fatalf("branch/upstream: %+v", info)
	}
	if len(info.HeadSha) != 40 || info.HeadSubject != "Local work" || info.HeadTimeUnixMs == 0 {
		t.Fatalf("head: %+v", info)
	}
	if info.RemoteName != "origin" || info.RemoteUrl != "https://example.invalid/team/app.git" {
		t.Fatalf("remote: %+v", info)
	}

	run(t, clone, "checkout", "-q", "--detach")
	info = call()
	if info.Branch != "" || info.Upstream != "" || info.HeadSubject != "Local work" || info.RemoteName != "origin" {
		t.Fatalf("detached: %+v", info)
	}

	// A branch with no upstream falls back to origin for the remote.
	run(t, clone, "checkout", "-q", "-b", "solo")
	info = call()
	if info.Branch != "solo" || info.Upstream != "" || info.Ahead != 0 || info.Behind != 0 ||
		info.HeadSubject != "Local work" || info.RemoteName != "origin" || info.RemoteUrl != "https://example.invalid/team/app.git" {
		t.Fatalf("no upstream: %+v", info)
	}
}

func TestRedactURL(t *testing.T) {
	for in, want := range map[string]string{
		"https://u:tok@github.com/a/b.git": "https://github.com/a/b.git",
		"https://u@github.com/a/b.git":     "https://u@github.com/a/b.git",
		"git@github.com:a/b.git":           "git@github.com:a/b.git",
		"ssh://git@host/x":                 "ssh://git@host/x",
		"https://host":                     "https://host",
	} {
		if got := redactURL(in); got != want {
			t.Errorf("redactURL(%q) = %q, want %q", in, got, want)
		}
	}
}

func runErr(dir string, args ...string) error {
	return exec.Command("git", append([]string{"-C", dir}, args...)...).Run()
}

func readGitFile(c *rpc.TestClient, req *avenv1.ReadGitFileRequest) *avenv1.ServerFrame {
	return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadGitFile{ReadGitFile: req}})
}

// The old side of a binary diff: HEAD and the index, in chunks.
func TestReadGitFile(t *testing.T) {
	repo := newRepo(t, "app")
	head := make([]byte, 3000)
	for i := range head {
		head[i] = byte(i % 251)
	}
	if err := os.WriteFile(filepath.Join(repo, "icon.png"), head, 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, repo, "add", ".")
	run(t, repo, "commit", "-q", "-m", "icon")
	// Staged a new version, then changed the work tree again.
	if err := os.WriteFile(filepath.Join(repo, "icon.png"), []byte{0, 1, 2}, 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, repo, "add", "icon.png")
	if err := os.WriteFile(filepath.Join(repo, "icon.png"), []byte{9}, 0o644); err != nil {
		t.Fatal(err)
	}
	c, wt := changesClient(t, repo)

	// HEAD, read in two chunks.
	r := readGitFile(c, &avenv1.ReadGitFileRequest{WorktreeId: wt.Id, Path: "icon.png", Rev: "HEAD", Length: 2000})
	ch := r.GetFileChunk()
	if r.GetError() != nil || ch.TotalSize != 3000 || len(ch.Data) != 2000 || ch.Eof || ch.Data[1999] != head[1999] {
		t.Fatalf("HEAD chunk 1: %v", r)
	}
	r = readGitFile(c, &avenv1.ReadGitFileRequest{WorktreeId: wt.Id, Path: "icon.png", Rev: "HEAD", Offset: 2000, Length: 2000})
	ch = r.GetFileChunk()
	if r.GetError() != nil || ch.Offset != 2000 || len(ch.Data) != 1000 || !ch.Eof || ch.Data[999] != head[2999] {
		t.Fatalf("HEAD chunk 2: %v", r)
	}
	// The index: the staged version, not the work tree's.
	r = readGitFile(c, &avenv1.ReadGitFileRequest{WorktreeId: wt.Id, Path: "icon.png"})
	if ch = r.GetFileChunk(); r.GetError() != nil || string(ch.Data) != "\x00\x01\x02" || !ch.Eof {
		t.Fatalf("index: %v", r)
	}
	// Past the end: no data, eof.
	r = readGitFile(c, &avenv1.ReadGitFileRequest{WorktreeId: wt.Id, Path: "icon.png", Offset: 99})
	if ch = r.GetFileChunk(); r.GetError() != nil || len(ch.Data) != 0 || !ch.Eof || ch.TotalSize != 3 {
		t.Fatalf("past the end: %v", r)
	}
	// A path HEAD does not have.
	write(t, filepath.Join(repo, "new.png"), "x")
	if r = readGitFile(c, &avenv1.ReadGitFileRequest{WorktreeId: wt.Id, Path: "new.png", Rev: "HEAD"}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("missing: %v", r)
	}
	// Options, object syntax and paths outside the worktree are refused.
	for _, req := range []*avenv1.ReadGitFileRequest{
		{WorktreeId: wt.Id, Path: "icon.png", Rev: "--output=/tmp/x"},
		{WorktreeId: wt.Id, Path: "icon.png", Rev: "HEAD:other"},
		{WorktreeId: wt.Id, Path: "../x", Rev: "HEAD"},
		{WorktreeId: wt.Id, Path: "/etc/passwd"},
	} {
		if r = readGitFile(c, req); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Fatalf("%v: %v", req, r)
		}
	}
	if r = readGitFile(c, &avenv1.ReadGitFileRequest{WorktreeId: "wt_nope", Path: "icon.png"}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown worktree: %v", r)
	}
}

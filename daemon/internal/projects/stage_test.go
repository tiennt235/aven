package projects

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func callErr(t *testing.T, c *rpc.TestClient, f *avenv1.ClientFrame) *avenv1.Error {
	t.Helper()
	return c.Call(f).GetError()
}

func mustCall(t *testing.T, c *rpc.TestClient, f *avenv1.ClientFrame) *avenv1.ServerFrame {
	t.Helper()
	r := c.Call(f)
	if r.GetError() != nil {
		t.Fatalf("%T: %v", f.Call, r.GetError())
	}
	return r
}

func stageReq(id string, all bool, paths ...string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitStage{GitStage: &avenv1.GitStageRequest{WorktreeId: id, Paths: paths, All: all}}}
}

func unstageReq(id string, all bool, paths ...string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitUnstage{GitUnstage: &avenv1.GitUnstageRequest{WorktreeId: id, Paths: paths, All: all}}}
}

func discardReq(id string, untracked bool, paths ...string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitDiscard{GitDiscard: &avenv1.GitDiscardRequest{WorktreeId: id, Paths: paths, DeleteUntracked: untracked}}}
}

func commitReq(id, msg string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitCommit{GitCommit: &avenv1.GitCommitRequest{WorktreeId: id, Message: msg}}}
}

func paths(list []*avenv1.GitChange) []string {
	var out []string
	for _, c := range list {
		out = append(out, c.Path)
	}
	return out
}

func TestGitStageUnstage(t *testing.T) {
	repo := newRepo(t, "app")
	write(t, filepath.Join(repo, "a.txt"), "one\n")
	write(t, filepath.Join(repo, "gone.txt"), "bye\n")
	run(t, repo, "add", ".")
	run(t, repo, "commit", "-q", "-m", "files")
	write(t, filepath.Join(repo, "a.txt"), "two\n")
	if err := os.Remove(filepath.Join(repo, "gone.txt")); err != nil {
		t.Fatal(err)
	}
	// A name that is a glob: staged literally, not as a pattern.
	write(t, filepath.Join(repo, "[x].txt"), "glob\n")
	write(t, filepath.Join(repo, "x.txt"), "plain\n")
	c, wt := changesClient(t, repo)

	mustCall(t, c, stageReq(wt.Id, false, "a.txt", "gone.txt", "[x].txt"))
	ch := gitChanges(t, c, wt.Id)
	if got := strings.Join(paths(ch.Staged), ","); got != "[x].txt,a.txt,gone.txt" {
		t.Fatalf("staged: %s", got)
	}
	if d := find(ch.Staged, "gone.txt"); d.Status != "D" {
		t.Fatalf("deletion staged as %q", d.Status)
	}
	if got := strings.Join(paths(ch.Untracked), ","); got != "x.txt" {
		t.Fatalf("untracked: %s", got)
	}

	mustCall(t, c, unstageReq(wt.Id, false, "a.txt"))
	ch = gitChanges(t, c, wt.Id)
	if find(ch.Staged, "a.txt") != nil || find(ch.Unstaged, "a.txt") == nil {
		t.Fatalf("a.txt not unstaged: %v", ch)
	}
	if got := strings.TrimSpace(readFile(t, filepath.Join(repo, "a.txt"))); got != "two" {
		t.Fatalf("unstage touched the work tree: %q", got)
	}

	mustCall(t, c, stageReq(wt.Id, true))
	ch = gitChanges(t, c, wt.Id)
	if len(ch.Unstaged)+len(ch.Untracked) != 0 || len(ch.Staged) != 4 {
		t.Fatalf("stage all: %v", ch)
	}
	mustCall(t, c, unstageReq(wt.Id, true))
	ch = gitChanges(t, c, wt.Id)
	if len(ch.Staged) != 0 || len(ch.Unstaged) != 2 || len(ch.Untracked) != 2 {
		t.Fatalf("unstage all: %v", ch)
	}

	for _, bad := range []string{"../outside.txt", "/etc/passwd", ""} {
		if e := callErr(t, c, stageReq(wt.Id, false, bad)); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("stage %q: %v", bad, e)
		}
	}
	if e := callErr(t, c, stageReq(wt.Id, false)); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Errorf("no paths: %v", e)
	}
	if e := callErr(t, c, unstageReq("wt_nope", true)); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Errorf("unknown worktree: %v", e)
	}
}

func TestGitUnstageBeforeFirstCommit(t *testing.T) {
	repo := newRepo(t, "app")
	c, wt := changesClient(t, repo)
	// An unborn branch with an empty index.
	run(t, repo, "checkout", "-q", "--orphan", "fresh")
	run(t, repo, "rm", "--cached", "-r", "-q", ".")
	write(t, filepath.Join(repo, "b.txt"), "b\n")

	mustCall(t, c, stageReq(wt.Id, false, "README.md", "b.txt"))
	if got := strings.Join(paths(gitChanges(t, c, wt.Id).Staged), ","); got != "README.md,b.txt" {
		t.Fatalf("staged: %s", got)
	}
	mustCall(t, c, unstageReq(wt.Id, false, "b.txt"))
	ch := gitChanges(t, c, wt.Id)
	if got := strings.Join(paths(ch.Staged), ","); got != "README.md" || find(ch.Untracked, "b.txt") == nil {
		t.Fatalf("after unstage: %v", ch)
	}
	mustCall(t, c, unstageReq(wt.Id, true))
	if ch := gitChanges(t, c, wt.Id); len(ch.Staged) != 0 || len(ch.Untracked) != 2 {
		t.Fatalf("after unstage all: %v", ch)
	}
	// Nothing staged: unstaging all again is not an error.
	mustCall(t, c, unstageReq(wt.Id, true))
}

func TestGitDiscard(t *testing.T) {
	repo := newRepo(t, "app")
	write(t, filepath.Join(repo, "a.txt"), "one\n")
	write(t, filepath.Join(repo, "b.txt"), "b\n")
	run(t, repo, "add", ".")
	run(t, repo, "commit", "-q", "-m", "files")
	outside := filepath.Join(filepath.Dir(repo), "outside.txt")
	write(t, outside, "keep\n")
	c, wt := changesClient(t, repo)

	// Staged "two", then "three" in the work tree: discard goes back to the
	// staged content, and the staged change stays.
	write(t, filepath.Join(repo, "a.txt"), "two\n")
	run(t, repo, "add", "a.txt")
	write(t, filepath.Join(repo, "a.txt"), "three\n")
	if err := os.Remove(filepath.Join(repo, "b.txt")); err != nil {
		t.Fatal(err)
	}
	write(t, filepath.Join(repo, "notes", "deep", "new.md"), "new\n")

	mustCall(t, c, discardReq(wt.Id, false, "a.txt", "b.txt"))
	if got := readFile(t, filepath.Join(repo, "a.txt")); got != "two\n" {
		t.Fatalf("a.txt after discard: %q", got)
	}
	if got := readFile(t, filepath.Join(repo, "b.txt")); got != "b\n" {
		t.Fatalf("b.txt not restored: %q", got)
	}
	ch := gitChanges(t, c, wt.Id)
	if len(ch.Unstaged) != 0 || find(ch.Staged, "a.txt") == nil {
		t.Fatalf("after discard: %v", ch)
	}

	// Untracked: refused without delete_untracked, deleted with it.
	e := callErr(t, c, discardReq(wt.Id, false, "notes/deep/new.md"))
	if e.GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT || !strings.Contains(e.GetMessage(), "untracked") {
		t.Fatalf("untracked without the flag: %v", e)
	}
	if _, err := os.Stat(filepath.Join(repo, "notes", "deep", "new.md")); err != nil {
		t.Fatalf("refused discard deleted the file: %v", err)
	}
	mustCall(t, c, discardReq(wt.Id, true, "notes/deep/new.md"))
	if _, err := os.Stat(filepath.Join(repo, "notes")); !os.IsNotExist(err) {
		t.Fatalf("untracked file or its empty folders left: %v", err)
	}

	// Outside the worktree: refused, nothing touched.
	for _, bad := range []string{"../outside.txt", outside, "notes/../../outside.txt"} {
		if e := callErr(t, c, discardReq(wt.Id, true, bad)); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("discard %q: %v", bad, e)
		}
	}
	if got := readFile(t, outside); got != "keep\n" {
		t.Fatalf("outside file changed: %q", got)
	}

	// All: tracked edits restored; untracked kept unless asked.
	write(t, filepath.Join(repo, "b.txt"), "edited\n")
	write(t, filepath.Join(repo, "tmp.txt"), "tmp\n")
	mustCall(t, c, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitDiscard{GitDiscard: &avenv1.GitDiscardRequest{WorktreeId: wt.Id, All: true}}})
	ch = gitChanges(t, c, wt.Id)
	if len(ch.Unstaged) != 0 || find(ch.Untracked, "tmp.txt") == nil {
		t.Fatalf("discard all: %v", ch)
	}
	mustCall(t, c, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GitDiscard{GitDiscard: &avenv1.GitDiscardRequest{WorktreeId: wt.Id, All: true, DeleteUntracked: true}}})
	if ch = gitChanges(t, c, wt.Id); len(ch.Untracked) != 0 {
		t.Fatalf("discard all untracked: %v", ch)
	}
}

func TestGitCommit(t *testing.T) {
	repo := newRepo(t, "app")
	c, wt := changesClient(t, repo)

	// Nothing staged: git refuses, and says so.
	e := callErr(t, c, commitReq(wt.Id, "Empty"))
	if e.GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || !strings.Contains(e.GetMessage(), "nothing") {
		t.Fatalf("nothing staged: %v", e)
	}
	if e := callErr(t, c, commitReq(wt.Id, "  \n")); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("empty message: %v", e)
	}

	write(t, filepath.Join(repo, "a.txt"), "a\n")
	write(t, filepath.Join(repo, "b.txt"), "b\n")
	mustCall(t, c, stageReq(wt.Id, false, "a.txt"))
	// A message starting with "-" is a message, not a flag.
	r := mustCall(t, c, commitReq(wt.Id, "-Add a\n\nThe body.\n")).GetGitCommitResult()
	if r.Subject != "-Add a" || len(r.Sha) < 40 || !strings.HasPrefix(r.Sha, r.ShortSha) || r.ShortSha == "" {
		t.Fatalf("commit result: %+v", r)
	}
	if got := run(t, repo, "log", "-1", "--format=%H %B"); got != r.Sha+" -Add a\n\nThe body." {
		t.Fatalf("HEAD: %q", got)
	}
	ch := gitChanges(t, c, wt.Id)
	if len(ch.Staged) != 0 || find(ch.Untracked, "b.txt") == nil {
		t.Fatalf("after commit: %v", ch)
	}
}

func TestGitCommitHookFailure(t *testing.T) {
	repo := newRepo(t, "app")
	c, wt := changesClient(t, repo)
	hook := filepath.Join(repo, ".git", "hooks", "pre-commit")
	if err := os.MkdirAll(filepath.Dir(hook), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(hook, []byte("#!/bin/sh\necho 'lint: 2 problems in a.txt'\nexit 1\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	head := run(t, repo, "rev-parse", "HEAD")
	write(t, filepath.Join(repo, "a.txt"), "a\n")
	mustCall(t, c, stageReq(wt.Id, false, "a.txt"))

	e := callErr(t, c, commitReq(wt.Id, "Add a"))
	if e.GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || !strings.Contains(e.GetMessage(), "lint: 2 problems in a.txt") {
		t.Fatalf("hook failure: %v", e)
	}
	if got := run(t, repo, "rev-parse", "HEAD"); got != head {
		t.Fatalf("HEAD moved despite the hook: %s", got)
	}
	if find(gitChanges(t, c, wt.Id).Staged, "a.txt") == nil {
		t.Fatal("staged change lost after a failed commit")
	}
}

func readFile(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

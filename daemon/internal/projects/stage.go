package projects

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// commitTimeout bounds git commit: hooks may run linters or tests, and
// signing may wait on an agent.
const commitTimeout = 10 * time.Minute

// maxCommitOutput keeps the end of a failing commit's output: a hook's last
// lines say why.
const maxCommitOutput = 16 << 10

// stagePaths checks the request's paths (relative, inside the worktree).
// With all, it returns nil: the caller acts on the whole worktree.
func stagePaths(paths []string, all bool) ([]string, error) {
	if all {
		return nil, nil
	}
	if len(paths) == 0 {
		return nil, rpc.InvalidArgument("paths is empty; name paths or set all")
	}
	out := make([]string, 0, len(paths))
	for _, p := range paths {
		c, err := relPath(p)
		if err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, nil
}

// gitPaths runs a git command over paths taken literally (no globs or
// magic pathspecs), "." for the whole worktree.
func gitPaths(ctx context.Context, dir string, args []string, paths []string) error {
	if paths == nil {
		paths = []string{"."}
	}
	full := append([]string{"--literal-pathspecs"}, args...)
	full = append(append(full, "--"), paths...)
	_, _, err := gitRaw(ctx, dir, 0, nil, full...)
	return err
}

// hasHead reports whether the worktree's branch has a commit.
func hasHead(ctx context.Context, dir string) bool {
	_, _, err := gitRaw(ctx, dir, 0, nil, "rev-parse", "--verify", "-q", "HEAD")
	return err == nil
}

// GitStage stages paths: edits, new files, deletions, resolved conflicts.
func (s *Service) GitStage(ctx context.Context, req *avenv1.GitStageRequest) error {
	dir, err := s.gitWorktreeDir(ctx, req.GetWorktreeId())
	if err != nil {
		return err
	}
	paths, err := stagePaths(req.GetPaths(), req.GetAll())
	if err != nil {
		return err
	}
	// -A: a deleted file is staged as a deletion.
	return gitPaths(ctx, dir, []string{"add", "-A"}, paths)
}

// GitUnstage resets paths in the index to HEAD; before the first commit,
// it removes them from the index. The work tree is untouched.
func (s *Service) GitUnstage(ctx context.Context, req *avenv1.GitUnstageRequest) error {
	dir, err := s.gitWorktreeDir(ctx, req.GetWorktreeId())
	if err != nil {
		return err
	}
	paths, err := stagePaths(req.GetPaths(), req.GetAll())
	if err != nil {
		return err
	}
	if hasHead(ctx, dir) {
		return gitPaths(ctx, dir, []string{"restore", "--staged"}, paths)
	}
	// --ignore-unmatch: unstaging "." in an empty index is not an error.
	return gitPaths(ctx, dir, []string{"rm", "--cached", "-r", "-q", "--ignore-unmatch"}, paths)
}

// GitDiscard restores tracked paths in the work tree from the index, and
// with delete_untracked deletes untracked files. Naming an untracked file
// without delete_untracked is refused, and nothing changes.
func (s *Service) GitDiscard(ctx context.Context, req *avenv1.GitDiscardRequest) error {
	dir, err := s.gitWorktreeDir(ctx, req.GetWorktreeId())
	if err != nil {
		return err
	}
	paths, err := stagePaths(req.GetPaths(), req.GetAll())
	if err != nil {
		return err
	}
	// Untracked files among the paths, as git lists them: files, never a
	// path through a symlinked folder.
	out, _, err := gitRaw(ctx, dir, 0, nil, append([]string{"--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--"}, orAll(paths)...)...)
	if err != nil {
		return err
	}
	untracked := splitZ(out)
	isUntracked := map[string]bool{}
	for _, p := range untracked {
		isUntracked[p] = true
	}
	var tracked []string
	if paths == nil {
		// Every unstaged change to a tracked file.
		d, _, err := gitRaw(ctx, dir, 0, nil, "--no-optional-locks", "diff", "--name-only", "--no-renames", "-z")
		if err != nil {
			return err
		}
		tracked = splitZ(d)
	} else {
		for _, p := range paths {
			if !isUntracked[p] && !underAny(p, untracked) {
				tracked = append(tracked, p)
			}
		}
	}
	if len(untracked) > 0 && !req.GetDeleteUntracked() {
		if paths == nil {
			untracked = nil
		} else {
			return rpc.InvalidArgument("%s is untracked: discarding it deletes it, which needs delete_untracked", untracked[0])
		}
	}
	if len(tracked) > 0 {
		if err := gitPaths(ctx, dir, []string{"restore", "--worktree"}, tracked); err != nil {
			return err
		}
	}
	for _, p := range untracked {
		f := filepath.Join(dir, filepath.FromSlash(p))
		if err := os.Remove(f); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
		pruneEmptyDirs(dir, path.Dir(p))
	}
	return nil
}

func orAll(paths []string) []string {
	if paths == nil {
		return []string{"."}
	}
	return paths
}

func splitZ(out []byte) []string {
	var list []string
	for _, p := range strings.Split(string(out), "\x00") {
		if p != "" {
			list = append(list, p)
		}
	}
	return list
}

// underAny: p names a folder holding one of files (discarding an untracked
// folder by name deletes its untracked files, not the folder's tracked ones).
func underAny(p string, files []string) bool {
	for _, f := range files {
		if strings.HasPrefix(f, p+"/") {
			return true
		}
	}
	return false
}

// pruneEmptyDirs removes rel and its parents while they are empty, up to
// the worktree root.
func pruneEmptyDirs(root, rel string) {
	for rel != "." && rel != "/" && rel != "" {
		if os.Remove(filepath.Join(root, filepath.FromSlash(rel))) != nil {
			return
		}
		rel = path.Dir(rel)
	}
}

// GitCommit commits the index with the user's git. Hooks run (never
// --no-verify) and signing config applies; a refusal carries git's output.
func (s *Service) GitCommit(ctx context.Context, req *avenv1.GitCommitRequest) (*avenv1.GitCommitResult, error) {
	dir, err := s.gitWorktreeDir(ctx, req.GetWorktreeId())
	if err != nil {
		return nil, err
	}
	msg := req.GetMessage()
	if strings.TrimSpace(msg) == "" {
		return nil, rpc.InvalidArgument("the commit message is empty")
	}
	cctx, cancel := context.WithTimeout(ctx, commitTimeout)
	defer cancel()
	// The message on stdin: any text, including a leading "-", stays a message.
	cmd := exec.CommandContext(cctx, "git", "-C", dir, "commit", "-q", "--file=-")
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_EDITOR=true", "GIT_PAGER=cat")
	cmd.Stdin = strings.NewReader(msg)
	var output bytes.Buffer
	cmd.Stdout, cmd.Stderr = &output, &output
	if err := cmd.Run(); err != nil {
		var ee *exec.ExitError
		if !errors.As(err, &ee) && cctx.Err() == nil {
			return nil, err
		}
		text := strings.TrimSpace(output.String())
		if cctx.Err() != nil {
			text = strings.TrimSpace(text + fmt.Sprintf("\ngit commit timed out after %s", commitTimeout))
		}
		if text == "" {
			text = "git commit failed: " + err.Error()
		}
		if len(text) > maxCommitOutput {
			text = "…" + text[len(text)-maxCommitOutput:]
		}
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION, "%s", text)
	}
	out, _, err := gitRaw(ctx, dir, 0, nil, "log", "-1", "--format=%H%x00%h%x00%s", "HEAD")
	if err != nil {
		return nil, err
	}
	parts := strings.SplitN(strings.TrimRight(string(out), "\n"), "\x00", 3)
	if len(parts) != 3 {
		return nil, fmt.Errorf("git log: unexpected output %q", out)
	}
	return &avenv1.GitCommitResult{Sha: parts[0], ShortSha: parts[1], Subject: parts[2]}, nil
}

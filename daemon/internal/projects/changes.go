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
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	// maxChanges caps git_changes across its groups.
	maxChanges = 2000
	// maxDiffBytes caps the text of git_diff.
	maxDiffBytes = 1 << 20
	// Untracked files are counted only while small, and only so many of them.
	maxCountBytes = 1 << 20
	maxCountFiles = 500
	// maxGitFileBytes caps read_git_file: each chunk reads the blob from the start.
	maxGitFileBytes = 64 << 20
	// Chunk length of read_git_file: the default and the most one call returns.
	gitFileChunk    = 1 << 20
	maxGitFileChunk = 4 << 20
)

// gitRaw runs `git -C dir args...` and returns stdout, keeping at most limit
// bytes (limit <= 0: all). Exit codes in ok are not failures (`diff
// --no-index` exits 1 when files differ). cut reports that stdout was longer.
func gitRaw(ctx context.Context, dir string, limit int, ok []int, args ...string) (out []byte, cut bool, err error) {
	ctx, cancel := context.WithTimeout(ctx, gitTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "git", append([]string{"-C", dir}, args...)...)
	cmd.Env = append(os.Environ(), "GIT_TERMINAL_PROMPT=0", "GIT_EDITOR=true", "GIT_PAGER=cat")
	var stdout capped
	stdout.limit = limit
	var stderr bytes.Buffer
	cmd.Stdout, cmd.Stderr = &stdout, &stderr
	if err := cmd.Run(); err != nil {
		var ee *exec.ExitError
		if errors.As(err, &ee) {
			for _, c := range ok {
				if ee.ExitCode() == c {
					return stdout.buf.Bytes(), stdout.cut, nil
				}
			}
		}
		if ctx.Err() != nil {
			err = fmt.Errorf("%w (timed out after %s)", ctx.Err(), gitTimeout)
		}
		return nil, false, &gitError{args: args, stderr: strings.TrimSpace(stderr.String()), err: err}
	}
	return stdout.buf.Bytes(), stdout.cut, nil
}

// capped keeps the first limit bytes written and drops the rest.
type capped struct {
	buf   bytes.Buffer
	limit int
	cut   bool
}

func (c *capped) Write(p []byte) (int, error) {
	if c.limit > 0 && c.buf.Len()+len(p) > c.limit {
		c.buf.Write(p[:max(0, c.limit-c.buf.Len())])
		c.cut = true
		return len(p), nil
	}
	return c.buf.Write(p)
}

// gitWorktreeDir resolves a worktree id for the git calls.
func (s *Service) gitWorktreeDir(ctx context.Context, id string) (string, error) {
	if id == "" {
		return "", rpc.InvalidArgument("worktree_id is required")
	}
	dir, err := s.WorktreePath(ctx, id)
	if errors.Is(err, ErrNotFound) {
		return "", rpc.NotFound("worktree %q not found", id)
	}
	return dir, err
}

// GitChanges lists the worktree's staged, unstaged, untracked and
// conflicted files with line counts, from `git status --porcelain=v2` and
// `git diff --numstat`.
func (s *Service) GitChanges(ctx context.Context, req *avenv1.GitChangesRequest) (*avenv1.GitChanges, error) {
	dir, err := s.gitWorktreeDir(ctx, req.GetWorktreeId())
	if err != nil {
		return nil, err
	}
	out, _, err := gitRaw(ctx, dir, 0, nil, "--no-optional-locks", "status", "--porcelain=v2", "-z", "--untracked-files=all")
	if err != nil {
		return nil, err
	}
	res := parseStatusV2(out)
	// Counts are best effort: an unborn branch or a failing diff leaves -1.
	if len(res.Staged) > 0 {
		if n, _, err := gitRaw(ctx, dir, 0, nil, "--no-optional-locks", "diff", "--cached", "--numstat", "-z", "-M", "--no-ext-diff", "--no-color"); err == nil {
			applyNumstat(res.Staged, parseNumstat(n))
		}
	}
	if len(res.Unstaged) > 0 {
		if n, _, err := gitRaw(ctx, dir, 0, nil, "--no-optional-locks", "diff", "--numstat", "-z", "--no-ext-diff", "--no-color"); err == nil {
			applyNumstat(res.Unstaged, parseNumstat(n))
		}
	}
	for i, c := range res.Untracked {
		if i >= maxCountFiles {
			break
		}
		c.Added, c.Binary = countLines(filepath.Join(dir, filepath.FromSlash(c.Path)))
		if c.Binary {
			c.Added = -1
		}
		c.Removed = 0
	}
	return res, nil
}

// parseStatusV2 groups `git status --porcelain=v2 -z` records, capped at
// maxChanges entries.
func parseStatusV2(out []byte) *avenv1.GitChanges {
	res := &avenv1.GitChanges{}
	n := 0
	add := func(group *[]*avenv1.GitChange, c *avenv1.GitChange) bool {
		if n == maxChanges {
			res.Truncated = true
			return false
		}
		n++
		*group = append(*group, c)
		return true
	}
	recs := strings.Split(string(out), "\x00")
	for i := 0; i < len(recs); i++ {
		rec := recs[i]
		if rec == "" {
			continue
		}
		switch rec[0] {
		case '?':
			if !add(&res.Untracked, &avenv1.GitChange{Path: rec[2:], Status: "?", Code: "??", Added: -1, Removed: -1}) {
				return res
			}
		case '1', '2':
			// 1 XY sub mH mI mW hH hI path
			// 2 XY sub mH mI mW hH hI Xscore path NUL origPath
			fields := 9
			if rec[0] == '2' {
				fields = 10
			}
			parts := strings.SplitN(rec, " ", fields)
			if len(parts) < fields {
				continue
			}
			xy, p, orig := parts[1], parts[fields-1], ""
			if rec[0] == '2' && i+1 < len(recs) {
				i++
				orig = recs[i]
			}
			if len(xy) != 2 {
				continue
			}
			if xy[0] != '.' {
				c := &avenv1.GitChange{Path: p, Status: string(xy[0]), Code: xy, Added: -1, Removed: -1}
				if xy[0] == 'R' || xy[0] == 'C' {
					c.OrigPath = orig
				}
				if !add(&res.Staged, c) {
					return res
				}
			}
			if xy[1] != '.' {
				c := &avenv1.GitChange{Path: p, Status: string(xy[1]), Code: xy, Added: -1, Removed: -1}
				if xy[1] == 'R' || xy[1] == 'C' {
					c.OrigPath = orig
				}
				if !add(&res.Unstaged, c) {
					return res
				}
			}
		case 'u':
			// u XY sub m1 m2 m3 mW h1 h2 h3 path
			parts := strings.SplitN(rec, " ", 11)
			if len(parts) < 11 {
				continue
			}
			if !add(&res.Conflicted, &avenv1.GitChange{Path: parts[10], Status: "U", Code: parts[1], Added: -1, Removed: -1}) {
				return res
			}
		}
	}
	return res
}

type numstat struct {
	added, removed int32
	binary         bool
}

// parseNumstat reads `git diff --numstat -z`: "A\tR\tpath\0", or for a
// rename "A\tR\t\0old\0new\0". Binary files have "-" counts. Keyed by the
// new path.
func parseNumstat(out []byte) map[string]numstat {
	m := map[string]numstat{}
	recs := strings.Split(string(out), "\x00")
	for i := 0; i < len(recs); i++ {
		parts := strings.SplitN(recs[i], "\t", 3)
		if len(parts) != 3 {
			continue
		}
		p := parts[2]
		if p == "" && i+2 < len(recs) {
			p = recs[i+2]
			i += 2
		}
		var ns numstat
		if parts[0] == "-" {
			ns = numstat{added: -1, removed: -1, binary: true}
		} else {
			a, _ := strconv.Atoi(parts[0])
			r, _ := strconv.Atoi(parts[1])
			ns = numstat{added: int32(a), removed: int32(r)}
		}
		m[p] = ns
	}
	return m
}

func applyNumstat(list []*avenv1.GitChange, m map[string]numstat) {
	for _, c := range list {
		if ns, ok := m[c.Path]; ok {
			c.Added, c.Removed, c.Binary = ns.added, ns.removed, ns.binary
		}
	}
}

// countLines counts the lines of a small regular file; binary means a NUL
// in its first 8000 bytes (git's test). -1: not counted.
func countLines(file string) (int32, bool) {
	fi, err := os.Lstat(file)
	if err != nil || !fi.Mode().IsRegular() || fi.Size() > maxCountBytes {
		return -1, false
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return -1, false
	}
	if bytes.IndexByte(data[:min(len(data), 8000)], 0) >= 0 {
		return -1, true
	}
	n := int32(bytes.Count(data, []byte{'\n'}))
	if len(data) > 0 && data[len(data)-1] != '\n' {
		n++
	}
	return n, false
}

// relPath checks a path from the client: relative, inside the worktree.
func relPath(p string) (string, error) {
	p = strings.ReplaceAll(p, "\\", "/")
	clean := path.Clean(p)
	if p == "" || clean == "." || path.IsAbs(clean) || filepath.IsAbs(p) || clean == ".." || strings.HasPrefix(clean, "../") {
		return "", rpc.InvalidArgument("path %q must be relative to the worktree", p)
	}
	return clean, nil
}

// GitDiff returns the unified diff of one path: staged (index against HEAD)
// or not (work tree against the index; an untracked file against nothing).
func (s *Service) GitDiff(ctx context.Context, req *avenv1.GitDiffRequest) (*avenv1.GitDiff, error) {
	dir, err := s.gitWorktreeDir(ctx, req.GetWorktreeId())
	if err != nil {
		return nil, err
	}
	p, err := relPath(req.GetPath())
	if err != nil {
		return nil, err
	}
	specs := []string{p}
	if o := req.GetOrigPath(); o != "" {
		op, err := relPath(o)
		if err != nil {
			return nil, err
		}
		specs = append(specs, op)
	}
	args := []string{"--no-optional-locks", "diff", "--no-color", "--no-ext-diff", "-M"}
	if req.GetStaged() {
		args = append(args, "--cached")
	}
	out, cut, err := gitRaw(ctx, dir, maxDiffBytes+1, nil, append(append(args, "--"), specs...)...)
	if err != nil {
		return nil, err
	}
	if len(out) == 0 && !req.GetStaged() {
		// Untracked: diff against nothing. Exit 1 means "they differ".
		others, _, err := gitRaw(ctx, dir, 0, nil, "--no-optional-locks", "ls-files", "--others", "--exclude-standard", "-z", "--", p)
		if err == nil && len(others) > 0 {
			out, cut, err = gitRaw(ctx, dir, maxDiffBytes+1, []int{1}, "diff", "--no-color", "--no-ext-diff", "--no-index", "--", "/dev/null", p)
			if err != nil {
				return nil, err
			}
		}
	}
	return diffResult(p, out, cut), nil
}

// ReadGitFile returns a chunk of one path as it is at a revision ("HEAD")
// or, with no revision, in the index: the old side of a binary diff.
func (s *Service) ReadGitFile(ctx context.Context, req *avenv1.ReadGitFileRequest) (*avenv1.FileChunk, error) {
	dir, err := s.gitWorktreeDir(ctx, req.GetWorktreeId())
	if err != nil {
		return nil, err
	}
	p, err := relPath(req.GetPath())
	if err != nil {
		return nil, err
	}
	rev := req.GetRev()
	// The object name is one argument; a leading "-" would read as an option.
	if strings.HasPrefix(rev, "-") || strings.ContainsAny(rev, ": \t\n\x00") {
		return nil, rpc.InvalidArgument("bad revision %q", rev)
	}
	obj := rev + ":" + p
	out, err := git(ctx, gitTimeout, dir, "cat-file", "-s", obj)
	if err != nil {
		where := rev
		if where == "" {
			where = "the index"
		}
		return nil, rpc.NotFound("%s is not in %s", p, where)
	}
	size, err := strconv.ParseUint(strings.TrimSpace(out), 10, 64)
	if err != nil {
		return nil, fmt.Errorf("git cat-file -s %s: %q", obj, out)
	}
	if size > maxGitFileBytes {
		return nil, rpc.InvalidArgument("%s is too large to read from git (%d bytes; the limit is %d)", p, size, maxGitFileBytes)
	}
	length := uint64(req.GetLength())
	if length == 0 {
		length = gitFileChunk
	}
	length = min(length, maxGitFileChunk)
	off := min(req.GetOffset(), size)
	end := min(off+length, size)
	c := &avenv1.FileChunk{Offset: off, TotalSize: size, Eof: end >= size}
	if end > off {
		data, _, err := gitRaw(ctx, dir, int(end), nil, "cat-file", "blob", obj)
		if err != nil {
			return nil, err
		}
		if uint64(len(data)) < end {
			return nil, fmt.Errorf("git cat-file blob %s: %d bytes, expected %d", obj, len(data), end)
		}
		c.Data = data[off:end]
	}
	return c, nil
}

func diffResult(p string, out []byte, cut bool) *avenv1.GitDiff {
	d := &avenv1.GitDiff{Path: p}
	if len(out) > maxDiffBytes {
		out, cut = out[:maxDiffBytes], true
	}
	if cut {
		if i := bytes.LastIndexByte(out, '\n'); i >= 0 {
			out = out[:i+1]
		}
		d.Truncated = true
	}
	// "Binary files a/x and b/x differ", or a binary patch.
	for _, line := range bytes.Split(out, []byte{'\n'}) {
		if bytes.HasPrefix(line, []byte("@@")) {
			break
		}
		if bytes.HasPrefix(line, []byte("Binary files ")) || bytes.Equal(line, []byte("GIT binary patch")) {
			d.Binary = true
			break
		}
	}
	if !utf8.Valid(out) {
		out = bytes.ToValidUTF8(out, []byte("�"))
	}
	d.Text = string(out)
	return d
}

// WorktreeInfo returns the worktree's branch, upstream with ahead/behind,
// HEAD commit and remote URL.
func (s *Service) WorktreeInfo(ctx context.Context, req *avenv1.WorktreeInfoRequest) (*avenv1.WorktreeInfo, error) {
	dir, err := s.gitWorktreeDir(ctx, req.GetWorktreeId())
	if err != nil {
		return nil, err
	}
	return worktreeInfo(ctx, dir), nil
}

// worktreeInfo runs every git call that needs no earlier answer at once;
// the branch's configured remote follows symbolic-ref, and the remote URL
// comes last, once the remote name is known. Each value is applied as the sequential version did: the
// upstream and ahead/behind only for a branch, ahead/behind only with an
// upstream, `git remote` only when the branch names no remote.
func worktreeInfo(ctx context.Context, dir string) *avenv1.WorktreeInfo {
	info := &avenv1.WorktreeInfo{}
	var (
		wg                       sync.WaitGroup
		branch, logOut, up, lr   string
		remotes                  string
		branchErr, logErr, upErr error
		lrErr, remotesErr        error
		configRemote             string
		configErr                error
	)
	call := func(out *string, errp *error, args ...string) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			*out, *errp = git(ctx, gitTimeout, dir, args...)
		}()
	}
	// Detached HEAD: symbolic-ref -q exits 1 and prints nothing.
	wg.Add(1)
	go func() {
		defer wg.Done()
		branch, branchErr = git(ctx, gitTimeout, dir, "symbolic-ref", "-q", "--short", "HEAD")
		if branchErr == nil && branch != "" {
			configRemote, configErr = git(ctx, gitTimeout, dir, "config", "--get", "branch."+branch+".remote")
		}
	}()
	// Unborn branch: no commit yet, log fails.
	call(&logOut, &logErr, "log", "-1", "--format=%H%x00%ct%x00%s", "HEAD")
	// Both fail on a detached HEAD or a branch without an upstream.
	call(&up, &upErr, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}")
	call(&lr, &lrErr, "rev-list", "--left-right", "--count", "HEAD...@{upstream}")
	call(&remotes, &remotesErr, "remote")
	wg.Wait()

	if branchErr == nil {
		info.Branch = branch
	}
	if logErr == nil {
		parts := strings.SplitN(logOut, "\x00", 3)
		if len(parts) == 3 {
			info.HeadSha = parts[0]
			if ts, err := strconv.ParseInt(parts[1], 10, 64); err == nil {
				info.HeadTimeUnixMs = time.Unix(ts, 0).UnixMilli()
			}
			info.HeadSubject = parts[2]
		}
	}
	if info.Branch != "" {
		if upErr == nil {
			info.Upstream = up
			if lrErr == nil {
				if f := strings.Fields(lr); len(f) == 2 {
					a, _ := strconv.Atoi(f[0])
					b, _ := strconv.Atoi(f[1])
					info.Ahead, info.Behind = int32(a), int32(b)
				}
			}
		}
		if configErr == nil && configRemote != "." {
			info.RemoteName = configRemote
		}
	}
	if info.RemoteName == "" && remotesErr == nil {
		names := strings.Fields(remotes)
		for _, n := range names {
			if n == "origin" {
				info.RemoteName = n
			}
		}
		if info.RemoteName == "" && len(names) > 0 {
			info.RemoteName = names[0]
		}
	}
	if info.RemoteName != "" {
		if u, err := git(ctx, gitTimeout, dir, "remote", "get-url", info.RemoteName); err == nil {
			info.RemoteUrl = redactURL(u)
		}
	}
	return info
}

// redactURL drops a password or token from an https remote URL
// (https://user:token@host/x becomes https://host/x).
func redactURL(u string) string {
	scheme, rest, ok := strings.Cut(u, "://")
	if !ok {
		return u
	}
	host, tail, _ := strings.Cut(rest, "/")
	if at := strings.LastIndex(host, "@"); at >= 0 && strings.Contains(host[:at], ":") {
		host = host[at+1:]
	}
	if tail != "" || strings.HasSuffix(rest, "/") {
		return scheme + "://" + host + "/" + tail
	}
	return scheme + "://" + host
}

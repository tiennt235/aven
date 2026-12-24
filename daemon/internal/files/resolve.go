package files

import (
	"context"
	"os"
	"path"
	"path/filepath"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	maxResolvePaths = 500
	maxResolveLen   = 1024
)

// resolver answers one resolve_paths call.
type resolver struct {
	// root as the caller names it (its paths come back under it) and with
	// symlinks resolved.
	root, real string
	// cwd is the slash path of the session's folder under root; "" for root.
	cwd string
	// names maps a file name to its paths in root; built on the first bare
	// name, nil when the list is unknown or incomplete.
	names func() map[string][]string
}

func (s *Service) resolvePaths(ctx context.Context, req *avenv1.ResolvePathsRequest) (*avenv1.ResolvedPaths, error) {
	if n := len(req.GetPaths()); n > maxResolvePaths {
		return nil, rpc.InvalidArgument("too many paths: %d, at most %d", n, maxResolvePaths)
	}
	root, err := resolvePath(req.GetRoot())
	if err != nil {
		return nil, err
	}
	real, err := searchRoot(root)
	if err != nil {
		return nil, err
	}
	r := &resolver{root: root, real: real}
	if cwd, err := resolvePath(req.GetCwd()); err == nil {
		if c, err := filepath.EvalSymlinks(cwd); err == nil && within(real, c) {
			if rel, err := filepath.Rel(real, c); err == nil && rel != "." {
				r.cwd = filepath.ToSlash(rel)
			}
		}
	}
	var names map[string][]string
	listed := false
	r.names = func() map[string][]string {
		if !listed {
			listed = true
			names = s.fileNames(ctx, real)
		}
		return names
	}
	out := &avenv1.ResolvedPaths{Paths: make([]*avenv1.ResolvedPath, 0, len(req.GetPaths()))}
	for _, p := range req.GetPaths() {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		hit := r.resolve(p)
		if hit == nil {
			hit = &avenv1.ResolvedPath{}
		}
		out.Paths = append(out.Paths, hit)
	}
	return out, nil
}

// fileNames groups root's files (find_files' list: no ignored ones) by
// name. Nil when they cannot all be listed: one match is then no proof
// that the name is unique.
func (s *Service) fileNames(ctx context.Context, root string) map[string][]string {
	ctx, cancel := context.WithTimeout(ctx, findTimeout)
	defer cancel()
	list, err := s.fileLists.get(ctx, root, false)
	if err != nil || list.truncated {
		return nil
	}
	out := make(map[string][]string, len(list.paths))
	for _, p := range list.paths {
		out[path.Base(p)] = append(out[path.Base(p)], p)
	}
	return out
}

func (r *resolver) resolve(p string) *avenv1.ResolvedPath {
	if p == "" || len(p) > maxResolveLen || strings.ContainsRune(p, 0) {
		return nil
	}
	if strings.HasPrefix(p, "~/") || filepath.IsAbs(p) {
		return r.absolute(p)
	}
	if strings.HasPrefix(p, "~") {
		return nil
	}
	p = filepath.ToSlash(p)
	if hit := r.relative(p); hit != nil {
		return hit
	}
	// git's diff prefixes: "a/src/x.ts" is src/x.ts.
	if rest, ok := strings.CutPrefix(p, "a/"); ok {
		return r.relative(rest)
	}
	if rest, ok := strings.CutPrefix(p, "b/"); ok {
		return r.relative(rest)
	}
	if strings.Contains(p, "/") {
		return nil
	}
	// A bare name: the one file in root that has it. Deleted files stay in
	// git's list, so only those that exist count.
	var only *avenv1.ResolvedPath
	for _, rel := range r.names()[p] {
		hit := r.inside(rel)
		if hit == nil {
			continue
		}
		if only != nil {
			return nil
		}
		only = hit
	}
	return only
}

// absolute resolves an absolute or "~/" path. A file may be anywhere (the
// Files calls open it all the same); a folder only in root, since it is
// shown in the worktree's file tree.
func (r *resolver) absolute(p string) *avenv1.ResolvedPath {
	full, err := resolvePath(p)
	if err != nil {
		return nil
	}
	fi, err := os.Stat(full)
	if err != nil {
		return nil
	}
	for _, base := range []string{r.root, r.real} {
		if rel, err := filepath.Rel(base, full); err == nil && within(base, full) {
			full = filepath.Join(r.root, rel)
			if fi.IsDir() && rel != "." {
				return r.inside(filepath.ToSlash(rel))
			}
			break
		}
	}
	if !fi.Mode().IsRegular() {
		return nil
	}
	return &avenv1.ResolvedPath{Path: full, Kind: avenv1.FileKind_FILE_KIND_FILE}
}

// relative resolves p from cwd, then from root.
func (r *resolver) relative(p string) *avenv1.ResolvedPath {
	if r.cwd != "" {
		if hit := r.inside(path.Join(r.cwd, p)); hit != nil {
			return hit
		}
	}
	return r.inside(p)
}

// inside resolves a path under root that stays there, symlinks included.
func (r *resolver) inside(rel string) *avenv1.ResolvedPath {
	rel, ok := cleanRel(rel)
	if !ok {
		return nil
	}
	real, err := filepath.EvalSymlinks(filepath.Join(r.real, filepath.FromSlash(rel)))
	if err != nil || !within(r.real, real) {
		return nil
	}
	fi, err := os.Stat(real)
	if err != nil {
		return nil
	}
	kind := avenv1.FileKind_FILE_KIND_FILE
	switch {
	case fi.IsDir():
		kind = avenv1.FileKind_FILE_KIND_DIR
	case !fi.Mode().IsRegular():
		return nil
	}
	return &avenv1.ResolvedPath{Path: filepath.Join(r.root, filepath.FromSlash(rel)), Kind: kind}
}

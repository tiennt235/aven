package projects

import (
	"context"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	maxFindDepth = 2
	maxFindRepos = 200
	// maxFindDirs bounds the folders one search opens.
	maxFindDirs = 5000
)

// FindRepositories lists the git repositories under req.path and the one
// that contains it. It changes nothing.
func (s *Service) FindRepositories(ctx context.Context, req *avenv1.FindRepositoriesRequest) (*avenv1.RepositoryList, error) {
	dir, err := ExpandHome(req.GetPath(), s.home())
	if err != nil {
		return nil, err
	}
	if fi, err := os.Stat(dir); err != nil || !fi.IsDir() {
		return nil, rpc.InvalidArgument("%s is not a directory", dir)
	}
	depth := min(int(req.GetDepth()), maxFindDepth)
	limit := int(req.GetLimit())
	if limit <= 0 || limit > maxFindRepos {
		limit = maxFindRepos
	}
	added, err := s.projectIDs(ctx)
	if err != nil {
		return nil, err
	}
	out := &avenv1.RepositoryList{Path: dir}
	if root, err := repoRoot(ctx, dir); err == nil {
		out.Containing = describeRepo(ctx, dir, root, added)
	} else if ctx.Err() != nil {
		return nil, ctx.Err()
	}

	var found []string
	opened := 0
	level := []string{dir}
	for d := 0; d < depth && !out.Truncated; d++ {
		var next []string
		for _, parent := range level {
			if opened++; opened > maxFindDirs {
				out.Truncated = true
				break
			}
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			entries, _ := os.ReadDir(parent) // unreadable folders are skipped
			for _, e := range entries {
				// A symlink is not a directory here, so loops cannot happen.
				if !e.IsDir() || strings.HasPrefix(e.Name(), ".") || e.Name() == "node_modules" {
					continue
				}
				p := filepath.Join(parent, e.Name())
				if _, err := os.Lstat(filepath.Join(p, ".git")); err == nil {
					found = append(found, p)
				} else {
					next = append(next, p)
				}
			}
		}
		level = next
	}
	sort.Strings(found)
	for _, p := range found {
		if len(out.Repositories) == limit {
			out.Truncated = true
			break
		}
		root, err := repoRoot(ctx, p)
		if err != nil {
			if ctx.Err() != nil {
				return nil, ctx.Err()
			}
			continue // a stray .git that is no repository
		}
		out.Repositories = append(out.Repositories, describeRepo(ctx, p, root, added))
	}
	return out, nil
}

func describeRepo(ctx context.Context, path, root string, added map[string]string) *avenv1.Repository {
	return &avenv1.Repository{Path: path, Root: root, OriginUrl: withoutCredentials(originURL(ctx, root)), ProjectId: added[root]}
}

// projectIDs maps each project's path to its id.
func (s *Service) projectIDs(ctx context.Context) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT path, id FROM projects`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var path, id string
		if err := rows.Scan(&path, &id); err != nil {
			return nil, err
		}
		out[path] = id
	}
	return out, rows.Err()
}

// withoutCredentials drops the user and password of an http(s) remote,
// where people keep access tokens.
func withoutCredentials(remote string) string {
	if !schemeRe.MatchString(remote) {
		return remote
	}
	u, err := url.Parse(remote)
	if err != nil {
		return "" // cannot tell what is in it
	}
	if u.User != nil && (u.Scheme == "http" || u.Scheme == "https") {
		u.User = nil
		return u.String()
	}
	return remote
}

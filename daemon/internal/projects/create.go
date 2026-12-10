package projects

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// fallbackIdentity is the git identity of the initial commit when the
// user's git has none. Passed with -c for that one command only.
var fallbackIdentity = map[string]string{"user.name": "Aven", "user.email": "aven@localhost"}

// ValidProjectName reports why name cannot be a project directory name, or
// "" when it can.
func ValidProjectName(name string) string {
	switch {
	case name == "":
		return "a name is required"
	case strings.TrimSpace(name) != name:
		return "the name cannot start or end with a space"
	case name == "." || name == "..":
		return fmt.Sprintf("%q is not a folder name", name)
	case strings.ContainsAny(name, `/\`):
		return "the name cannot contain / or \\"
	case strings.ContainsRune(name, 0):
		return "the name cannot contain a NUL byte"
	}
	return ""
}

// initRepo makes dir (an existing directory outside any repository) a git
// repository on branch main with one empty commit, using the user's git.
// On failure it removes the .git it created.
func initRepo(ctx context.Context, dir string) (err error) {
	if _, err := os.Lstat(filepath.Join(dir, ".git")); err == nil {
		return rpc.FailedPrecondition("%s already has a .git entry", dir)
	}
	if _, err := git(ctx, gitTimeout, dir, "init", "-q"); err != nil {
		return err
	}
	defer func() {
		if err != nil {
			_ = os.RemoveAll(filepath.Join(dir, ".git"))
		}
	}()
	// Works on every git version, unlike `init -b` (2.28+), and whatever
	// init.defaultBranch says.
	if _, err := git(ctx, gitTimeout, dir, "symbolic-ref", "HEAD", "refs/heads/main"); err != nil {
		return err
	}
	var args []string
	for _, key := range []string{"user.name", "user.email"} {
		if v, _ := git(ctx, gitTimeout, dir, "config", "--get", key); strings.TrimSpace(v) == "" {
			args = append(args, "-c", key+"="+fallbackIdentity[key])
		}
	}
	args = append(args, "commit", "-q", "--allow-empty", "-m", "Initial commit")
	if _, err := git(ctx, gitTimeout, dir, args...); err != nil {
		return rpc.FailedPrecondition("%v", err)
	}
	return nil
}

// CreateProject makes parent/<name> a new repository and adds it.
func (s *Service) CreateProject(ctx context.Context, req *avenv1.CreateProjectRequest) (*avenv1.Project, error) {
	name := req.GetName()
	if why := ValidProjectName(name); why != "" {
		return nil, rpc.InvalidArgument("%s", why)
	}
	parentSpec := req.GetParentDir()
	if strings.TrimSpace(parentSpec) == "" {
		st, err := s.ProjectSettings(ctx)
		if err != nil {
			return nil, err
		}
		parentSpec = st.GetProjectsDir()
	}
	parent, err := ExpandHome(parentSpec, s.home())
	if err != nil {
		return nil, err
	}
	dest := filepath.Join(parent, name)
	if _, err := os.Lstat(dest); err == nil {
		return nil, rpc.AlreadyExists("%s already exists", dest)
	}
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return nil, rpc.InvalidArgument("cannot create %s: %v", parent, err)
	}
	if err := os.Mkdir(dest, 0o755); err != nil {
		if errors.Is(err, os.ErrExist) {
			return nil, rpc.AlreadyExists("%s already exists", dest)
		}
		return nil, rpc.InvalidArgument("cannot create %s: %v", dest, err)
	}
	// A parent inside another repository would make the new folder part of
	// it; the new project gets its own repository either way.
	if err := initRepo(ctx, dest); err != nil {
		_ = os.RemoveAll(dest)
		return nil, err
	}
	p, err := s.AddProject(ctx, &avenv1.AddProjectRequest{Path: dest, Name: name})
	if err != nil {
		_ = os.RemoveAll(dest)
		return nil, err
	}
	return p, nil
}

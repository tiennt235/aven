// Package projects keeps the list of git repositories this daemon manages
// and their worktrees. It serves list/add/remove_project and
// list/create/remove_worktree, the worktree git calls (git_changes,
// git_diff, read_git_file, worktree_info, git_stage, git_unstage, git_discard,
// git_commit), and publishes project/worktree events.
//
// Git is the source of truth for worktrees: lists come from
// `git worktree list`, and the database only gives each worktree path a
// stable id, including worktrees made outside Aven.
package projects

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// ErrNotFound is returned for unknown project or worktree ids.
var ErrNotFound = errors.New("not found")

// SetupScript is the per-repo script run after a worktree is created,
// relative to the worktree.
const SetupScript = ".aven/setup.sh"

// statusWorkers bounds parallel `git status` runs in ListWorktrees.
const statusWorkers = 8

var worktreeName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)

// Options configures the service.
type Options struct {
	// WorktreeRoot is where new worktrees go: <root>/<project name>/<worktree name>.
	// A project whose name is already used there gets <project name>-<id suffix>.
	WorktreeRoot string
	// RunSetup starts the worktree's setup command in a terminal session
	// and returns the session id and a channel that receives its exit code
	// (-1 when the session is lost). It is called after CreateWorktree when
	// run_setup is set and the worktree has a setup script (see setupFor),
	// and must not wait for the script. Nil skips setup.
	RunSetup func(ctx context.Context, wt *avenv1.Worktree, cmd SetupCommand) (sessionID string, done <-chan int, err error)
	// HomeDir expands "~" in clone paths and the projects_dir setting.
	// Empty uses the user's home directory.
	HomeDir string
	// LogoDir keeps the logos set with update_project, one <project id>.png
	// each. Empty: logos cannot be set.
	LogoDir string
}

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	bus  *events.Bus
	opts Options
	// mu serializes changes (add/remove project, create/remove worktree)
	// so two calls cannot race on the same paths or branches.
	mu sync.Mutex
	// setups: setup runs of the worktrees this daemon created.
	setups setups
	// activity: latest activity per worktree (see activity.go).
	activity *activity
	// paths: worktree path -> id for TouchPath, refreshed every pathCacheTTL.
	pathMu  sync.Mutex
	paths   map[string]string
	pathsAt time.Time
}

var schema = []string{
	`CREATE TABLE projects (
		id TEXT PRIMARY KEY,
		name TEXT NOT NULL,
		path TEXT NOT NULL UNIQUE,
		default_base_branch TEXT NOT NULL,
		created_at INTEGER NOT NULL
	)`,
	`CREATE TABLE worktrees (
		id TEXT PRIMARY KEY,
		project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
		path TEXT NOT NULL UNIQUE,
		created_at INTEGER NOT NULL
	)`,
	// worktree_dir: directory under the worktree root holding the
	// project's worktrees, chosen once at add time (see worktreeDir).
	`ALTER TABLE projects ADD COLUMN worktree_dir TEXT NOT NULL DEFAULT ''`,
	// Projects added before the column existed: the oldest project with a
	// name keeps it, later ones get the id suffix.
	`UPDATE projects SET worktree_dir = CASE
		WHEN EXISTS (SELECT 1 FROM projects o WHERE o.name = projects.name
			AND (o.created_at < projects.created_at OR (o.created_at = projects.created_at AND o.id < projects.id)))
		THEN name || '-' || substr(id, -6)
		ELSE name END`,
	// Per-machine settings: projects_dir (where clone_project clones to).
	`CREATE TABLE project_settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	)`,
	// Project.setup_script: the setup script kept by Aven.
	`ALTER TABLE projects ADD COLUMN setup_script TEXT NOT NULL DEFAULT ''`,
	// Worktree.last_activity_*: latest recorded activity (unix ms, kind),
	// without the HEAD commit time, which comes from git on each list.
	`ALTER TABLE worktrees ADD COLUMN last_activity INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE worktrees ADD COLUMN last_activity_kind INTEGER NOT NULL DEFAULT 0`,
	// Project.sort_order and Worktree.sort_order: the user's sidebar order
	// (reorder_projects, reorder_worktrees); 0 when never placed.
	`ALTER TABLE projects ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE worktrees ADD COLUMN sort_order INTEGER NOT NULL DEFAULT 0`,
	// Project.icon_color: a monogram color picked in the app.
	`ALTER TABLE projects ADD COLUMN icon_color TEXT NOT NULL DEFAULT ''`,
}

// New migrates the projects schema and returns the service.
func New(ctx context.Context, db *store.DB, bus *events.Bus, opts Options) (*Service, error) {
	if err := db.Migrate(ctx, "projects", schema); err != nil {
		return nil, err
	}
	s := &Service{db: db, bus: bus, opts: opts}
	s.activity = newActivity(s.flushActivity)
	return s, nil
}

// Register serves the project and worktree calls on s.
func (s *Service) Register(srv *rpc.Server) {
	srv.Unary("list_projects", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list, err := s.ListProjects(ctx)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ProjectList{ProjectList: &avenv1.ProjectList{Projects: list}}}, nil
	})
	srv.Unary("add_project", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		p, err := s.AddProject(ctx, f.GetAddProject())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Project{Project: p}}, nil
	})
	srv.Unary("find_repositories", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		l, err := s.FindRepositories(ctx, f.GetFindRepositories())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_RepositoryList{RepositoryList: l}}, nil
	})
	srv.Unary("create_project", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		p, err := s.CreateProject(ctx, f.GetCreateProject())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Project{Project: p}}, nil
	})
	srv.Unary("remove_project", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.RemoveProject(ctx, f.GetRemoveProject())
	})
	srv.Unary("list_worktrees", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list, err := s.ListWorktrees(ctx, f.GetListWorktrees())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_WorktreeList{WorktreeList: &avenv1.WorktreeList{Worktrees: list}}}, nil
	})
	srv.Unary("create_worktree", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		wt, err := s.CreateWorktree(ctx, f.GetCreateWorktree())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Worktree{Worktree: wt}}, nil
	})
	srv.Unary("remove_worktree", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.RemoveWorktree(ctx, f.GetRemoveWorktree())
	})
	// Cancel cancels ctx, which kills git and removes the partial clone.
	srv.Stream("clone_project", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		return s.CloneProject(ctx, f.GetCloneProject(), func(e *avenv1.CloneEvent) error {
			return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_CloneEvent{CloneEvent: e}})
		})
	})
	srv.Unary("git_changes", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		c, err := s.GitChanges(ctx, f.GetGitChanges())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_GitChanges{GitChanges: c}}, nil
	})
	srv.Unary("git_diff", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		d, err := s.GitDiff(ctx, f.GetGitDiff())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_GitDiff{GitDiff: d}}, nil
	})
	srv.Unary("read_git_file", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		c, err := s.ReadGitFile(ctx, f.GetReadGitFile())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_FileChunk{FileChunk: c}}, nil
	})
	srv.Unary("worktree_info", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		i, err := s.WorktreeInfo(ctx, f.GetWorktreeInfo())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_WorktreeInfo{WorktreeInfo: i}}, nil
	})
	srv.Unary("git_stage", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.GitStage(ctx, f.GetGitStage())
	})
	srv.Unary("git_unstage", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.GitUnstage(ctx, f.GetGitUnstage())
	})
	srv.Unary("git_discard", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.GitDiscard(ctx, f.GetGitDiscard())
	})
	srv.Unary("git_commit", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r, err := s.GitCommit(ctx, f.GetGitCommit())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_GitCommitResult{GitCommitResult: r}}, nil
	})
	srv.Unary("get_project_setup", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.GetProjectSetup(ctx, f.GetGetProjectSetup())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ProjectSetup{ProjectSetup: st}}, nil
	})
	srv.Unary("set_project_setup_script", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.SetProjectSetupScript(ctx, f.GetSetProjectSetupScript())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ProjectSetup{ProjectSetup: st}}, nil
	})
	srv.Unary("reorder_projects", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.ReorderProjects(ctx, f.GetReorderProjects())
	})
	srv.Unary("reorder_worktrees", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.ReorderWorktrees(ctx, f.GetReorderWorktrees())
	})
	srv.Unary("update_project", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		p, err := s.UpdateProject(ctx, f.GetUpdateProject())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Project{Project: p}}, nil
	})
	srv.Unary("list_branches", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		b, err := s.ListBranches(ctx, f.GetListBranches())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_BranchList{BranchList: b}}, nil
	})
	srv.Unary("get_project_settings", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.ProjectSettings(ctx)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ProjectSettings{ProjectSettings: st}}, nil
	})
	srv.Unary("set_project_settings", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.SetProjectSettings(ctx, f.GetSetProjectSettings())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ProjectSettings{ProjectSettings: st}}, nil
	})
}

// WorktreePath returns the checkout directory of a worktree id, or
// ErrNotFound. Sessions and agents use it to pick their working directory.
// A worktree whose directory is gone is not found.
func (s *Service) WorktreePath(ctx context.Context, worktreeID string) (string, error) {
	var path string
	err := s.db.QueryRowContext(ctx, `SELECT path FROM worktrees WHERE id = ?`, worktreeID).Scan(&path)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	if err != nil {
		return "", err
	}
	if fi, err := os.Stat(path); err != nil || !fi.IsDir() {
		return "", ErrNotFound
	}
	return path, nil
}

// ProjectOf returns the project id of a worktree, or ErrNotFound, without
// asking git.
func (s *Service) ProjectOf(ctx context.Context, worktreeID string) (string, error) {
	var id string
	err := s.db.QueryRowContext(ctx, `SELECT project_id FROM worktrees WHERE id = ?`, worktreeID).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return "", ErrNotFound
	}
	return id, err
}

// ---- projects ----

// ListProjects returns all projects, oldest first.
func (s *Service) ListProjects(ctx context.Context) ([]*avenv1.Project, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, path, default_base_branch, created_at, setup_script, sort_order, icon_color FROM projects ORDER BY created_at, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []*avenv1.Project
	for rows.Next() {
		p := &avenv1.Project{}
		if err := rows.Scan(&p.Id, &p.Name, &p.Path, &p.DefaultBaseBranch, &p.CreatedAtUnixMs, &p.SetupScript, &p.SortOrder, &p.IconColor); err != nil {
			return nil, err
		}
		list = append(list, p)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, p := range list {
		p.OriginUrl = originURL(ctx, p.Path)
		p.Logo = s.readLogo(p.Id)
	}
	return list, nil
}

// originURL is the project's origin remote URL, or "" (no origin, or the
// checkout is gone).
func originURL(ctx context.Context, path string) string {
	u, err := git(ctx, gitTimeout, path, "config", "--get", "remote.origin.url")
	if err != nil {
		return ""
	}
	return strings.TrimSpace(u)
}

func (s *Service) project(ctx context.Context, id string) (*avenv1.Project, error) {
	p := &avenv1.Project{}
	err := s.db.QueryRowContext(ctx, `SELECT id, name, path, default_base_branch, created_at, setup_script, sort_order, icon_color FROM projects WHERE id = ?`, id).
		Scan(&p.Id, &p.Name, &p.Path, &p.DefaultBaseBranch, &p.CreatedAtUnixMs, &p.SetupScript, &p.SortOrder, &p.IconColor)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, rpc.NotFound("project %q not found", id)
	}
	if err != nil {
		return nil, err
	}
	p.OriginUrl = originURL(ctx, p.Path)
	p.Logo = s.readLogo(p.Id)
	return p, nil
}

// AddProject registers the repository containing req.path. Adding a repo
// that is already registered returns the existing project.
func (s *Service) AddProject(ctx context.Context, req *avenv1.AddProjectRequest) (*avenv1.Project, error) {
	if req.GetPath() == "" {
		return nil, rpc.InvalidArgument("path is required")
	}
	if !filepath.IsAbs(req.GetPath()) {
		return nil, rpc.InvalidArgument("path must be absolute: %q", req.GetPath())
	}
	if fi, err := os.Stat(req.GetPath()); err != nil || !fi.IsDir() {
		return nil, rpc.InvalidArgument("%s is not a directory", req.GetPath())
	}
	root, err := repoRoot(ctx, req.GetPath())
	var re *rpc.Error
	if err != nil && req.GetInitGit() && errors.As(err, &re) && re.Code == avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		if err = initRepo(ctx, req.GetPath()); err == nil {
			root, err = repoRoot(ctx, req.GetPath())
		}
	}
	if err != nil {
		return nil, err
	}
	name := req.GetName()
	if name == "" {
		name = filepath.Base(root)
	}
	// The name becomes a directory under the worktree root.
	if name == "." || name == ".." || strings.ContainsAny(name, `/\`) || strings.TrimSpace(name) != name {
		return nil, rpc.InvalidArgument("project name %q cannot be used as a directory name", name)
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	var id string
	err = s.db.QueryRowContext(ctx, `SELECT id FROM projects WHERE path = ?`, root).Scan(&id)
	if err == nil {
		return s.project(ctx, id)
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}

	p := &avenv1.Project{
		Id:                ids.New("prj"),
		Name:              name,
		Path:              root,
		DefaultBaseBranch: defaultBaseBranch(ctx, root),
		CreatedAtUnixMs:   time.Now().UnixMilli(),
		OriginUrl:         originURL(ctx, root),
	}
	dir, err := s.worktreeDir(ctx, p)
	if err != nil {
		return nil, err
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO projects(id, name, path, default_base_branch, created_at, worktree_dir) VALUES(?, ?, ?, ?, ?, ?)`,
		p.Id, p.Name, p.Path, p.DefaultBaseBranch, p.CreatedAtUnixMs, dir); err != nil {
		return nil, err
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_ProjectUpserted{ProjectUpserted: p}})
	return p, nil
}

// worktreeDir picks the directory under the worktree root for a new
// project: its name, unless another project already uses that name, or the
// directory holds worktrees of another repository (e.g. a project that was
// removed and its worktrees kept). Then <name>-<last 6 chars of id>.
func (s *Service) worktreeDir(ctx context.Context, p *avenv1.Project) (string, error) {
	var n int
	if err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM projects WHERE worktree_dir = ? OR name = ?`, p.Name, p.Name).Scan(&n); err != nil {
		return "", err
	}
	if n == 0 && !holdsOtherRepo(ctx, filepath.Join(s.opts.WorktreeRoot, p.Name), p.Path) {
		return p.Name, nil
	}
	return p.Name + "-" + p.Id[len(p.Id)-6:], nil
}

// holdsOtherRepo reports whether dir has a checkout (a subdirectory with a
// .git entry) belonging to a repository other than root.
func holdsOtherRepo(ctx context.Context, dir, root string) bool {
	if dir == "" || !filepath.IsAbs(dir) {
		return false
	}
	entries, err := os.ReadDir(dir)
	if err != nil {
		return false
	}
	for _, e := range entries {
		sub := filepath.Join(dir, e.Name())
		if _, err := os.Lstat(filepath.Join(sub, ".git")); !e.IsDir() || err != nil {
			continue
		}
		if r, err := repoRoot(ctx, sub); err == nil && r != root {
			return true
		}
	}
	return false
}

// repoRoot returns the main checkout of the repository containing dir,
// also when dir is inside a linked worktree.
func repoRoot(ctx context.Context, dir string) (string, error) {
	common, err := git(ctx, gitTimeout, dir, "rev-parse", "--path-format=absolute", "--git-common-dir")
	if err != nil {
		var ge *gitError
		if errors.As(err, &ge) {
			return "", rpc.FailedPrecondition("%s is not inside a git repository (%s)", dir, ge.stderr)
		}
		return "", err
	}
	if filepath.Base(common) == ".git" {
		return canonical(filepath.Dir(common)), nil
	}
	// Bare repo, or a checkout made with --separate-git-dir: the first
	// worktree entry is the main one.
	list, err := listGitWorktrees(ctx, dir)
	if err != nil {
		return "", err
	}
	if len(list) == 0 || list[0].bare {
		return "", rpc.InvalidArgument("%s is a bare repository; add a checkout instead", dir)
	}
	return canonical(list[0].path), nil
}

// defaultBaseBranch is origin's default branch, else the main checkout's
// current branch, else "main".
func defaultBaseBranch(ctx context.Context, root string) string {
	if ref, err := git(ctx, gitTimeout, root, "symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"); err == nil && ref != "" {
		return strings.TrimPrefix(ref, "origin/")
	}
	if ref, err := git(ctx, gitTimeout, root, "symbolic-ref", "--quiet", "--short", "HEAD"); err == nil && ref != "" {
		return ref
	}
	return "main"
}

// RemoveProject forgets a project and its worktree ids. Files are kept.
func (s *Service) RemoveProject(ctx context.Context, req *avenv1.RemoveProjectRequest) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if _, err := s.project(ctx, req.GetProjectId()); err != nil {
		return err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	rows, err := tx.QueryContext(ctx, `SELECT id FROM worktrees WHERE project_id = ? ORDER BY created_at, id`, req.GetProjectId())
	if err != nil {
		return err
	}
	var wtIDs []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		wtIDs = append(wtIDs, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM worktrees WHERE project_id = ?`, req.GetProjectId()); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM projects WHERE id = ?`, req.GetProjectId()); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	s.removeLogo(req.GetProjectId())
	for _, id := range wtIDs {
		s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_WorktreeRemoved{WorktreeRemoved: id}})
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_ProjectRemoved{ProjectRemoved: req.GetProjectId()}})
	return nil
}

// ---- worktrees ----

// ListWorktrees lists the worktrees of one project, or of all projects when
// project_id is empty. Worktrees whose directory is gone are skipped.
func (s *Service) ListWorktrees(ctx context.Context, req *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error) {
	var projects []*avenv1.Project
	if id := req.GetProjectId(); id != "" {
		p, err := s.project(ctx, id)
		if err != nil {
			return nil, err
		}
		projects = []*avenv1.Project{p}
	} else {
		var err error
		if projects, err = s.ListProjects(ctx); err != nil {
			return nil, err
		}
	}
	var all []*avenv1.Worktree
	for _, p := range projects {
		list, err := s.worktrees(ctx, p)
		if err != nil {
			return nil, fmt.Errorf("project %s: %w", p.Name, err)
		}
		all = append(all, list...)
	}
	if err := s.fillState(ctx, all); err != nil {
		return nil, err
	}
	return all, nil
}

// worktrees lists p's live worktrees with ids, without dirty state.
func (s *Service) worktrees(ctx context.Context, p *avenv1.Project) ([]*avenv1.Worktree, error) {
	entries, err := listGitWorktrees(ctx, p.Path)
	if err != nil {
		return nil, err
	}
	var list []*avenv1.Worktree
	for i, e := range entries {
		if e.bare || e.prunable {
			continue
		}
		if fi, err := os.Stat(e.path); err != nil || !fi.IsDir() {
			continue
		}
		wt, err := s.withID(ctx, p.Id, e)
		if err != nil {
			return nil, err
		}
		wt.IsMain = i == 0
		wt.Setup = s.setups.get(wt.Id)
		list = append(list, wt)
	}
	return list, nil
}

// withID returns e as a Worktree, giving its path an id the first time the
// path is seen.
func (s *Service) withID(ctx context.Context, projectID string, e gitWorktree) (*avenv1.Worktree, error) {
	wt := &avenv1.Worktree{
		ProjectId: projectID,
		Path:      canonical(e.path),
		Branch:    e.branch,
		HeadSha:   e.head,
	}
	// A path that moved to another project (re-cloned repo) keeps its id.
	_, err := s.db.ExecContext(ctx, `INSERT INTO worktrees(id, project_id, path, created_at) VALUES(?, ?, ?, ?)
		ON CONFLICT(path) DO UPDATE SET project_id = excluded.project_id`,
		ids.New("wt"), projectID, wt.Path, time.Now().UnixMilli())
	if err != nil {
		return nil, err
	}
	err = s.db.QueryRowContext(ctx, `SELECT id, created_at, sort_order FROM worktrees WHERE path = ?`, wt.Path).Scan(&wt.Id, &wt.CreatedAtUnixMs, &wt.SortOrder)
	return wt, err
}

// fillState sets Dirty and LastActivity on each worktree, running git in
// parallel.
func (s *Service) fillState(ctx context.Context, list []*avenv1.Worktree) error {
	sem := make(chan struct{}, statusWorkers)
	errs := make([]error, len(list))
	var wg sync.WaitGroup
	for i, wt := range list {
		wg.Add(1)
		go func() {
			defer wg.Done()
			sem <- struct{}{}
			defer func() { <-sem }()
			errs[i] = s.fillOne(ctx, wt)
		}()
	}
	wg.Wait()
	return errors.Join(errs...)
}

// fillOne sets Dirty and LastActivity on wt.
func (s *Service) fillOne(ctx context.Context, wt *avenv1.Worktree) error {
	var err error
	if wt.Dirty, err = isDirty(ctx, wt.Path); err != nil {
		return err
	}
	return s.fillActivity(ctx, wt, headCommitTime(ctx, wt.Path))
}

// isDirty reports uncommitted changes, tracked or untracked.
func isDirty(ctx context.Context, dir string) (bool, error) {
	// --no-optional-locks: a status refresh must not fight an agent's git
	// commands for the index lock.
	out, err := git(ctx, gitTimeout, dir, "--no-optional-locks", "status", "--porcelain")
	return out != "", err
}

// worktree finds a live worktree of p by id.
func (s *Service) worktree(ctx context.Context, p *avenv1.Project, id string) (*avenv1.Worktree, error) {
	list, err := s.worktrees(ctx, p)
	if err != nil {
		return nil, err
	}
	for _, wt := range list {
		if wt.Id == id {
			return wt, s.fillOne(ctx, wt)
		}
	}
	return nil, rpc.NotFound("worktree %q not found", id)
}

// CreateWorktree adds a worktree at <WorktreeRoot>/<project dir>/<name>. An
// existing branch is checked out; otherwise a new branch starts at base_ref.
func (s *Service) CreateWorktree(ctx context.Context, req *avenv1.CreateWorktreeRequest) (*avenv1.Worktree, error) {
	name := req.GetName()
	if !worktreeName.MatchString(name) {
		return nil, rpc.InvalidArgument("worktree name %q must start with a letter or digit and use only letters, digits, '.', '_' and '-'", name)
	}
	if s.opts.WorktreeRoot == "" {
		return nil, errors.New("projects: worktree root is not configured")
	}
	branch := req.GetBranch()
	if branch == "" {
		branch = name
	}
	if strings.HasPrefix(branch, "-") {
		return nil, rpc.InvalidArgument("invalid branch name %q", branch)
	}
	if strings.HasPrefix(req.GetBaseRef(), "-") {
		return nil, rpc.InvalidArgument("invalid base ref %q", req.GetBaseRef())
	}

	s.mu.Lock()
	defer s.mu.Unlock()
	p, err := s.project(ctx, req.GetProjectId())
	if err != nil {
		return nil, err
	}
	if ok, err := gitOK(ctx, p.Path, "check-ref-format", "--branch", branch); err != nil {
		return nil, err
	} else if !ok {
		return nil, rpc.InvalidArgument("invalid branch name %q", branch)
	}
	var dir string
	if err := s.db.QueryRowContext(ctx, `SELECT worktree_dir FROM projects WHERE id = ?`, p.Id).Scan(&dir); err != nil {
		return nil, err
	}
	path := filepath.Join(s.opts.WorktreeRoot, dir, name)
	if _, err := os.Lstat(path); err == nil {
		return nil, rpc.InvalidArgument("%s already exists", path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return nil, err
	}

	exists, err := gitOK(ctx, p.Path, "rev-parse", "--verify", "--quiet", "refs/heads/"+branch)
	if err != nil {
		return nil, err
	}
	if exists {
		_, err = git(ctx, gitSlowTimeout, p.Path, "worktree", "add", path, branch)
	} else {
		var base string
		if base, err = s.resolveBase(ctx, p, req.GetBaseRef()); err != nil {
			return nil, err
		}
		_, err = git(ctx, gitSlowTimeout, p.Path, "worktree", "add", "-b", branch, path, base)
	}
	if err != nil {
		return nil, err
	}

	wt, err := s.worktreeAt(ctx, p, path)
	if err != nil {
		return nil, err
	}
	// Setup starts before the first upsert, so clients see the worktree
	// with its setup already running.
	var setupErr error
	if req.GetRunSetup() && s.opts.RunSetup != nil {
		setupErr = s.startSetup(ctx, p, wt)
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_WorktreeUpserted{WorktreeUpserted: wt}})
	if setupErr != nil {
		return nil, fmt.Errorf("worktree %s was created, but starting its setup script failed: %w", wt.Path, setupErr)
	}
	return wt, nil
}

// resolveBase picks the start point of a new branch: ref (default: the
// project's base branch), falling back to origin/<ref> when only the
// remote-tracking branch exists, as in a fresh clone.
func (s *Service) resolveBase(ctx context.Context, p *avenv1.Project, ref string) (string, error) {
	if ref == "" {
		ref = p.DefaultBaseBranch
	}
	for _, cand := range []string{ref, "origin/" + ref} {
		ok, err := gitOK(ctx, p.Path, "rev-parse", "--verify", "--quiet", cand+"^{commit}")
		if err != nil {
			return "", err
		}
		if ok {
			return cand, nil
		}
	}
	return "", rpc.InvalidArgument("base ref %q not found in %s", ref, p.Path)
}

// worktreeAt returns the live worktree of p at path.
func (s *Service) worktreeAt(ctx context.Context, p *avenv1.Project, path string) (*avenv1.Worktree, error) {
	list, err := s.worktrees(ctx, p)
	if err != nil {
		return nil, err
	}
	want := canonical(path)
	for _, wt := range list {
		if wt.Path == want {
			return wt, s.fillOne(ctx, wt)
		}
	}
	return nil, fmt.Errorf("projects: git did not list the new worktree %s", path)
}

// RemoveWorktree deletes a linked worktree's directory and, if asked, its
// branch. The main checkout cannot be removed.
func (s *Service) RemoveWorktree(ctx context.Context, req *avenv1.RemoveWorktreeRequest) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	var projectID string
	err := s.db.QueryRowContext(ctx, `SELECT project_id FROM worktrees WHERE id = ?`, req.GetWorktreeId()).Scan(&projectID)
	if errors.Is(err, sql.ErrNoRows) {
		return rpc.NotFound("worktree %q not found", req.GetWorktreeId())
	}
	if err != nil {
		return err
	}
	p, err := s.project(ctx, projectID)
	if err != nil {
		return err
	}
	wt, err := s.worktree(ctx, p, req.GetWorktreeId())
	var rerr *rpc.Error
	if errors.As(err, &rerr) && rerr.Code == avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		// Known id, but git no longer lists it as live (directory deleted
		// by hand): drop git's stale record and forget the id.
		if _, err := git(ctx, gitTimeout, p.Path, "worktree", "prune"); err != nil {
			return err
		}
		return s.forgetWorktree(ctx, req.GetWorktreeId())
	}
	if err != nil {
		return err
	}
	if wt.IsMain {
		return rpc.InvalidArgument("%s is the main checkout of %s and cannot be removed", wt.Path, p.Name)
	}
	if wt.Dirty && !req.GetForce() {
		return rpc.InvalidArgument("worktree %s has uncommitted changes; commit or discard them, or remove with force", wt.Path)
	}

	args := []string{"worktree", "remove"}
	if req.GetForce() {
		args = append(args, "--force")
	}
	if _, err := git(ctx, gitSlowTimeout, p.Path, append(args, wt.Path)...); err != nil {
		return err
	}
	if err := s.forgetWorktree(ctx, wt.Id); err != nil {
		return err
	}

	if req.GetDeleteBranch() && wt.Branch != "" {
		flag := "-d"
		if req.GetForce() {
			flag = "-D"
		}
		if _, err := git(ctx, gitTimeout, p.Path, "branch", flag, wt.Branch); err != nil {
			return fmt.Errorf("worktree removed, but branch %s was kept: %w", wt.Branch, err)
		}
	}
	return nil
}

func (s *Service) forgetWorktree(ctx context.Context, id string) error {
	s.setups.forget(id)
	s.activity.forget(id)
	if _, err := s.db.ExecContext(ctx, `DELETE FROM worktrees WHERE id = ?`, id); err != nil {
		return err
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_WorktreeRemoved{WorktreeRemoved: id}})
	return nil
}

// BranchMerged reports whether the worktree's HEAD is contained in its
// project's base branch (or origin/<base>), i.e. removing it loses no
// commits. base is the ref it was checked against.
func (s *Service) BranchMerged(ctx context.Context, worktreeID string) (merged bool, base string, err error) {
	path, err := s.WorktreePath(ctx, worktreeID)
	if err != nil {
		return false, "", err
	}
	var projectID string
	if err := s.db.QueryRowContext(ctx, `SELECT project_id FROM worktrees WHERE id = ?`, worktreeID).Scan(&projectID); err != nil {
		return false, "", err
	}
	p, err := s.project(ctx, projectID)
	if err != nil {
		return false, "", err
	}
	base, err = s.resolveBase(ctx, p, "")
	if err != nil {
		return false, "", err
	}
	ok, err := gitOK(ctx, path, "merge-base", "--is-ancestor", "HEAD", base)
	return ok, base, err
}

package projects

import (
	"context"
	"database/sql"
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// SetupCommand is what RunSetup starts in the new worktree's terminal.
type SetupCommand struct {
	Argv []string
	// KEY=VALUE entries on top of the daemon's environment: AVEN_ROOT_PATH,
	// AVEN_WORKTREE_PATH, AVEN_WORKTREE_NAME, AVEN_BRANCH.
	Env []string
}

// maxRepoScript caps ProjectSetup.repo_script.
const maxRepoScript = 64 << 10

// maxStoredScript caps Project.setup_script.
const maxStoredScript = 256 << 10

// setupMarkers are the main-checkout files GetProjectSetup reports, in the
// order a suggested script lists their steps. ".env" is reported only when
// git ignores it.
var setupMarkers = []string{
	"pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lockb", "bun.lock",
	"go.mod", "pyproject.toml", "uv.lock", "requirements.txt", "Cargo.toml", "Gemfile",
	".env",
}

// setupRun is one worktree's setup, kept in memory for this daemon's life.
type setupRun struct {
	status  *avenv1.WorktreeSetup
	waiters []chan *avenv1.WorktreeSetup
}

// setups holds the setup runs of worktrees this daemon created.
type setups struct {
	mu   sync.Mutex
	runs map[string]*setupRun
}

func (st *setups) get(worktreeID string) *avenv1.WorktreeSetup {
	st.mu.Lock()
	defer st.mu.Unlock()
	if r := st.runs[worktreeID]; r != nil {
		return proto.Clone(r.status).(*avenv1.WorktreeSetup)
	}
	return nil
}

func (st *setups) set(worktreeID string, status *avenv1.WorktreeSetup) {
	st.mu.Lock()
	defer st.mu.Unlock()
	if st.runs == nil {
		st.runs = map[string]*setupRun{}
	}
	r := st.runs[worktreeID]
	if r == nil {
		r = &setupRun{}
		st.runs[worktreeID] = r
	}
	r.status = status
	if status.GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_RUNNING {
		for _, w := range r.waiters {
			w <- proto.Clone(status).(*avenv1.WorktreeSetup)
		}
		r.waiters = nil
	}
}

func (st *setups) forget(worktreeID string) {
	st.mu.Lock()
	defer st.mu.Unlock()
	r := st.runs[worktreeID]
	if r == nil {
		return
	}
	for _, w := range r.waiters {
		w <- &avenv1.WorktreeSetup{State: avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_FAILED, ExitCode: -1, Error: "worktree removed"}
	}
	delete(st.runs, worktreeID)
}

// SetupWait returns a channel that receives the final setup status once
// the worktree's running setup ends, or nil when no setup is running there.
// Agents started in a worktree wait on it.
func (s *Service) SetupWait(worktreeID string) <-chan *avenv1.WorktreeSetup {
	s.setups.mu.Lock()
	defer s.setups.mu.Unlock()
	r := s.setups.runs[worktreeID]
	if r == nil || r.status.GetState() != avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_RUNNING {
		return nil
	}
	ch := make(chan *avenv1.WorktreeSetup, 1)
	r.waiters = append(r.waiters, ch)
	return ch
}

// setupFor picks the script a new worktree at wtPath runs: its own
// .aven/setup.sh, else the project's stored script. The argv is nil with
// SETUP_SOURCE_NONE.
func setupFor(wtPath, stored string) (avenv1.SetupSource, []string) {
	script := filepath.Join(wtPath, filepath.FromSlash(SetupScript))
	if fi, err := os.Stat(script); err == nil && fi.Mode().IsRegular() {
		return avenv1.SetupSource_SETUP_SOURCE_REPO, []string{"/bin/sh", script}
	}
	if strings.TrimSpace(stored) != "" {
		// $0 names the script in sh's error messages.
		return avenv1.SetupSource_SETUP_SOURCE_STORED, []string{"/bin/sh", "-c", stored, "aven-setup"}
	}
	return avenv1.SetupSource_SETUP_SOURCE_NONE, nil
}

// setupEnv is the environment a setup script gets.
func setupEnv(p *avenv1.Project, wt *avenv1.Worktree) []string {
	return []string{
		"AVEN_ROOT_PATH=" + p.GetPath(),
		"AVEN_WORKTREE_PATH=" + wt.GetPath(),
		"AVEN_WORKTREE_NAME=" + filepath.Base(wt.GetPath()),
		"AVEN_BRANCH=" + wt.GetBranch(),
	}
}

// startSetup runs the new worktree's setup script, if it has one, and
// records its status on wt. The script runs in the background; its end
// publishes worktree_upserted with the final status.
func (s *Service) startSetup(ctx context.Context, p *avenv1.Project, wt *avenv1.Worktree) error {
	stored, err := s.storedScript(ctx, p.Id)
	if err != nil {
		return err
	}
	source, argv := setupFor(wt.Path, stored)
	status := &avenv1.WorktreeSetup{Source: source}
	if argv == nil {
		status.State = avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_NONE
		s.setups.set(wt.Id, status)
		wt.Setup = s.setups.get(wt.Id)
		return nil
	}
	sessionID, done, err := s.opts.RunSetup(ctx, wt, SetupCommand{Argv: argv, Env: setupEnv(p, wt)})
	if err != nil {
		status.State, status.ExitCode, status.Error = avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_FAILED, -1, err.Error()
		s.setups.set(wt.Id, status)
		wt.Setup = s.setups.get(wt.Id)
		return err
	}
	status.State, status.SessionId = avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_RUNNING, sessionID
	s.setups.set(wt.Id, status)
	wt.Setup = s.setups.get(wt.Id)
	go s.followSetup(wt.Id, status, done)
	return nil
}

// followSetup records the end of the running setup status of worktree
// wtID when done gives its exit code, and publishes the worktree.
func (s *Service) followSetup(wtID string, status *avenv1.WorktreeSetup, done <-chan int) {
	code := <-done
	final := proto.Clone(status).(*avenv1.WorktreeSetup)
	final.ExitCode = int32(code)
	final.State = avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_SUCCEEDED
	if code != 0 {
		final.State = avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_FAILED
	}
	if s.setups.get(wtID) == nil {
		return // the worktree was removed meanwhile
	}
	s.setups.set(wtID, final)
	s.publishWorktree(context.Background(), wtID)
}

func (s *Service) publishWorktree(ctx context.Context, wtID string) {
	var projectID, path string
	if err := s.db.QueryRowContext(ctx, `SELECT project_id, path FROM worktrees WHERE id = ?`, wtID).Scan(&projectID, &path); err != nil {
		return
	}
	p, err := s.project(ctx, projectID)
	if err != nil {
		return
	}
	if cur, err := s.worktreeAt(ctx, p, path); err == nil {
		s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_WorktreeUpserted{WorktreeUpserted: cur}})
	}
}

// HandoffSetups returns the setup runs this daemon knows, protobuf-encoded
// by worktree id, for the daemon that replaces it by exec.
func (s *Service) HandoffSetups() map[string][]byte {
	s.setups.mu.Lock()
	defer s.setups.mu.Unlock()
	out := map[string][]byte{}
	for id, r := range s.setups.runs {
		if b, err := proto.Marshal(r.status); err == nil {
			out[id] = b
		}
	}
	return out
}

// ResumeSetups takes over the setup runs of a hand-off. A running one is
// followed again: wait returns the exit code of its (carried over)
// terminal session, or nil when that session is unknown, and the run then
// counts as failed. Call it before serving.
func (s *Service) ResumeSetups(runs map[string][]byte, wait func(sessionID string) <-chan int) (lost []string) {
	for id, b := range runs {
		st := &avenv1.WorktreeSetup{}
		if err := proto.Unmarshal(b, st); err != nil {
			lost = append(lost, "the setup status of worktree "+id)
			continue
		}
		running := st.GetState() == avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_RUNNING
		var done <-chan int
		if running {
			if done = wait(st.GetSessionId()); done == nil {
				st.State, st.ExitCode, st.Error = avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_FAILED, -1, "its terminal was lost in the background service upgrade"
				lost = append(lost, "the setup run of worktree "+id)
				running = false
			}
		}
		s.setups.set(id, st)
		if running {
			go s.followSetup(id, st, done)
		}
	}
	return lost
}

func (s *Service) storedScript(ctx context.Context, projectID string) (string, error) {
	var script string
	err := s.db.QueryRowContext(ctx, `SELECT setup_script FROM projects WHERE id = ?`, projectID).Scan(&script)
	if errors.Is(err, sql.ErrNoRows) {
		return "", rpc.NotFound("project %q not found", projectID)
	}
	return script, err
}

// GetProjectSetup reports the setup a new worktree of the project gets and
// the marker files in its main checkout.
func (s *Service) GetProjectSetup(ctx context.Context, req *avenv1.GetProjectSetupRequest) (*avenv1.ProjectSetup, error) {
	p, err := s.project(ctx, req.GetProjectId())
	if err != nil {
		return nil, err
	}
	out := &avenv1.ProjectSetup{ProjectId: p.Id, StoredScript: p.SetupScript}
	source, _ := setupFor(p.Path, p.SetupScript)
	out.Source = source
	if source == avenv1.SetupSource_SETUP_SOURCE_REPO {
		out.RepoScript = readHead(filepath.Join(p.Path, filepath.FromSlash(SetupScript)), maxRepoScript)
	}
	for _, m := range setupMarkers {
		fi, err := os.Stat(filepath.Join(p.Path, m))
		if err != nil || fi.IsDir() {
			continue
		}
		if m == ".env" {
			// Copied only when git ignores it: a committed .env is already
			// in every worktree.
			if ok, _ := gitOK(ctx, p.Path, "check-ignore", "-q", "--", ".env"); !ok {
				continue
			}
		}
		out.Markers = append(out.Markers, m)
	}
	return out, nil
}

// SetProjectSetupScript stores the project's setup script in Aven.
func (s *Service) SetProjectSetupScript(ctx context.Context, req *avenv1.SetProjectSetupScriptRequest) (*avenv1.ProjectSetup, error) {
	script := req.GetScript()
	if len(script) > maxStoredScript {
		return nil, rpc.InvalidArgument("setup script is %d bytes; the limit is %d", len(script), maxStoredScript)
	}
	if strings.TrimSpace(script) == "" {
		script = ""
	}
	s.mu.Lock()
	res, err := s.db.ExecContext(ctx, `UPDATE projects SET setup_script = ? WHERE id = ?`, script, req.GetProjectId())
	s.mu.Unlock()
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, rpc.NotFound("project %q not found", req.GetProjectId())
	}
	p, err := s.project(ctx, req.GetProjectId())
	if err != nil {
		return nil, err
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_ProjectUpserted{ProjectUpserted: p}})
	return s.GetProjectSetup(ctx, &avenv1.GetProjectSetupRequest{ProjectId: p.Id})
}

// readHead returns up to max bytes of the file, or "" when unreadable.
func readHead(path string, max int64) string {
	f, err := os.Open(path)
	if err != nil {
		return ""
	}
	defer f.Close()
	b, err := io.ReadAll(io.LimitReader(f, max))
	if err != nil {
		return ""
	}
	return string(b)
}

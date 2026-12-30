// Package agents runs coding-agent CLIs (Claude Code, Codex, Gemini, any
// shell command) in terminal sessions inside worktrees, and tracks their
// status. It serves list_agent_kinds, list/start/stop/restart_agent and
// report_agent_hook, get/set_agent_settings, and publishes agent events.
//
// Status comes from the CLI's own hooks where it has them (Claude Code
// hooks, Codex notify), which call `avend hook <event>` (RunHook); other
// kinds are WORKING while they produce output and IDLE when quiet.
//
// Aven never calls model APIs or handles model keys: it starts the CLI the
// user already logged in to.
package agents

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"maps"
	"math"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// Terminals is the part of *sessions.Manager agents use. Tests pass a fake.
type Terminals interface {
	Create(ctx context.Context, opts sessions.CreateOptions) (*avenv1.Session, error)
	Write(id string, data []byte) error
	Kill(id string) error
	// Forget drops a session; restart_agent drops the ended one it replaces.
	Forget(id string) error
	// CloseWhenExited: stop_agent's session closes once it has exited.
	CloseWhenExited(id string) error
	// KeepWhenExited: one another agent stopped stays instead.
	KeepWhenExited(id string) error
	Watch(ctx context.Context, id string, afterSeq uint64) (<-chan sessions.Output, error)
}

// Options configures the service.
type Options struct {
	// AvendPath is the daemon's own executable, used in hook commands
	// (`<AvendPath> hook <Event>`).
	AvendPath string
	// SocketPath is passed to hooks so they reach this daemon.
	SocketPath string
	// DataDir holds per-agent files (Claude Code settings) under
	// agents/<id>/. Empty means paths.DataDir().
	DataDir string
	// ProfilesDir holds agent profiles as <name>.yaml. Empty means
	// <DataDir>/profiles.
	ProfilesDir string
	// Worktrees creates worktrees for profiles with new_worktree. Nil
	// makes such profiles fail to start.
	Worktrees Worktrees
	// Setups reports worktree setup runs: an agent started in a worktree
	// whose setup is running waits for it. Nil: agents never wait.
	Setups Setups
	// Resume is the state of the daemon this process replaced by exec
	// (upgrade_daemon): its live agents keep running in their sessions,
	// which the terminals took over. Nil after an ordinary start.
	Resume *HandoffState
}

// Setups is the part of *projects.Service that reports setup runs.
type Setups interface {
	// SetupWait returns a channel that receives the final status of the
	// worktree's running setup, or nil when none is running.
	SetupWait(worktreeID string) <-chan *avenv1.WorktreeSetup
}

// setupWaitDetail is the status detail of an agent waiting for setup.
const setupWaitDetail = "Waiting for setup…"

// pendingStart is an agent's launch held back until its worktree's setup
// ends (or start_agent_now).
type pendingStart struct {
	k          kindDef
	l          *launch
	cols, rows uint32
}

// Worktrees is the part of *projects.Service agents use.
type Worktrees interface {
	CreateWorktree(ctx context.Context, req *avenv1.CreateWorktreeRequest) (*avenv1.Worktree, error)
	ListWorktrees(ctx context.Context, req *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error)
}

// idleAfter is how long without output before an output-tracked agent
// counts as IDLE.
const idleAfter = 2 * time.Second

// startWaitAfter is how long a STARTING agent may be quiet, with no hook
// report yet, before it counts as waiting on the user (e.g. Claude Code's
// folder-trust prompt, shown before any hook fires).
const startWaitAfter = 3 * time.Second

// startWaitDetail is the status detail for that case.
const startWaitDetail = "Waiting for input in the terminal"

// Service is safe for concurrent use.
type Service struct {
	db    *store.DB
	bus   *events.Bus
	terms Terminals
	opts  Options
	kinds kindCache

	idleAfter      time.Duration // idleAfter; shorter in tests
	startWait      time.Duration // startWaitAfter; shorter in tests
	interruptEvery time.Duration // interruptCheck; shorter in tests
	mu             sync.Mutex    // serialises read-modify-write of agent rows

	flagMu   sync.Mutex
	stopping map[string]bool // agent ids ended by stop_agent
	hooked   map[string]bool // agent ids that have reported a hook
	// failed: agent ids a StopFailure hook set to ERROR while the CLI
	// still runs; later hooks and the session's exit may still move them.
	failed map[string]bool
	// eliciting: agent ids waiting on an MCP elicitation (Elicitation hook,
	// no ElicitationResult yet).
	eliciting map[string]bool
	// turns: running turns of agents whose status comes from hooks
	// (interrupt.go).
	turns map[string]turn
	// chatTurns: each agent's turn as the board hooks see it.
	chatTurns map[string]chatTurn
	// pending: launches of agents waiting for setup, or whose setup failed.
	pending map[string]*pendingStart

	spoolMu sync.Mutex // one ReplaySpool at a time
	// botMu: one machine-wide agent (a bot) per profile; held from the
	// check to the row's insert or claim, so two starts cannot both pass.
	botMu sync.Mutex
	now   func() time.Time
	// shuttingDown: the daemon is stopping (Shutdown), so sessions that end
	// now end with it and are not the agents' own exits.
	shuttingDown atomic.Bool
	// The user's board (UseBoard); nil: no board hooks.
	board        Board
	boardAllowed func(context.Context) bool
	// lost: what a hand-off could not keep (Resume), one line each.
	lost []string
}

var migrations = []string{
	`CREATE TABLE agents (
		id TEXT PRIMARY KEY,
		kind TEXT NOT NULL,
		worktree_id TEXT NOT NULL,
		session_id TEXT NOT NULL DEFAULT '',
		status INTEGER NOT NULL,
		status_detail TEXT NOT NULL DEFAULT '',
		prompt TEXT NOT NULL DEFAULT '',
		started_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL,
		transcript_path TEXT NOT NULL DEFAULT ''
	)`,
	`CREATE INDEX agents_worktree ON agents(worktree_id)`,
	`ALTER TABLE agents ADD COLUMN profile TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN instant INTEGER NOT NULL DEFAULT 0`,
	`ALTER TABLE agents ADD COLUMN cwd TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN skip_permissions INTEGER NOT NULL DEFAULT 0`,
	// Per-machine settings: skip_permissions (0/1; no row: the default).
	`CREATE TABLE agent_settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
	`ALTER TABLE agents ADD COLUMN running_subagents INTEGER NOT NULL DEFAULT 0`,
	// JSON list: StartAgentRequest.argv, run again by restart_agent.
	`ALTER TABLE agents ADD COLUMN argv TEXT NOT NULL DEFAULT '[]'`,
	`ALTER TABLE agents ADD COLUMN cli_session_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN ended_by_restart INTEGER NOT NULL DEFAULT 0`,
	// Agent.setup_wait (AgentSetupWait).
	`ALTER TABLE agents ADD COLUMN setup_wait INTEGER NOT NULL DEFAULT 0`,
	// Agent.parent_agent_id: the agent that started it through `aven`.
	`ALTER TABLE agents ADD COLUMN parent_agent_id TEXT NOT NULL DEFAULT ''`,
	// Agent.name, title, last_message, ended_on_purpose.
	`ALTER TABLE agents ADD COLUMN name TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN title TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN last_message TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN ended_on_purpose INTEGER NOT NULL DEFAULT 0`,
	// Agent.stopped_by_agent_id, stopped_at_unix_ms.
	`ALTER TABLE agents ADD COLUMN stopped_by_agent_id TEXT NOT NULL DEFAULT ''`,
	`ALTER TABLE agents ADD COLUMN stopped_at INTEGER NOT NULL DEFAULT 0`,
}

// endedByRestartDetail is the status detail of agents a daemon restart ended.
const endedByRestartDetail = "ended by restart"

// New migrates the agents schema and returns the service. Agents that were
// live when a previous daemon stopped lost their session with it; they are
// marked ERROR "ended by restart" with ended_by_restart set (only those of
// the latest restart), so clients can offer to resume them. They are not
// restarted automatically.
func New(ctx context.Context, db *store.DB, bus *events.Bus, terms Terminals, opts Options) (*Service, error) {
	if opts.DataDir == "" {
		d, err := paths.DataDir()
		if err != nil {
			return nil, err
		}
		opts.DataDir = d
	}
	if opts.ProfilesDir == "" {
		opts.ProfilesDir = filepath.Join(opts.DataDir, "profiles")
	}
	if err := db.Migrate(ctx, "agents", migrations); err != nil {
		return nil, err
	}
	s := &Service{db: db, bus: bus, terms: terms, opts: opts, idleAfter: idleAfter, startWait: startWaitAfter, interruptEvery: interruptCheck, now: time.Now,
		stopping: map[string]bool{}, hooked: map[string]bool{}, failed: map[string]bool{}, eliciting: map[string]bool{}, turns: map[string]turn{}, chatTurns: map[string]chatTurn{},
		pending: map[string]*pendingStart{}}
	// After a hand-off the agents it kept are live, and their marks of an
	// earlier restart stay as they were.
	h := opts.Resume
	if h == nil {
		h = &HandoffState{}
	}
	kept := slices.Sorted(maps.Keys(h.Live))
	held := make([]string, 0, len(h.Pending))
	for _, p := range h.Pending {
		held = append(held, p.AgentID)
	}
	if h == opts.Resume {
		kept = append(kept, held...)
	} else if _, err := db.ExecContext(ctx, `UPDATE agents SET ended_by_restart = 0 WHERE ended_by_restart != 0`); err != nil {
		return nil, fmt.Errorf("agents: recover: %w", err)
	}
	notKept, notKeptArgs := excluded(kept)
	_, err := db.ExecContext(ctx, `UPDATE agents SET status = ?, status_detail = ?, ended_by_restart = 1, running_subagents = 0, updated_at = ?
		WHERE status IN (?, ?, ?, ?)`+notKept,
		append([]any{avenv1.AgentStatus_AGENT_STATUS_ERROR, endedByRestartDetail, s.now().UnixMilli(),
			avenv1.AgentStatus_AGENT_STATUS_STARTING, avenv1.AgentStatus_AGENT_STATUS_WORKING,
			avenv1.AgentStatus_AGENT_STATUS_IDLE, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT}, notKeptArgs...)...)
	if err != nil {
		return nil, fmt.Errorf("agents: recover: %w", err)
	}
	// Launches held back for setup were in the old daemon's memory: those
	// agents (just marked ended above, or failed) no longer wait, unless a
	// hand-off carried their launch over.
	notHeld, notHeldArgs := excluded(held)
	if _, err := db.ExecContext(ctx, `UPDATE agents SET setup_wait = 0 WHERE setup_wait != 0`+notHeld, notHeldArgs...); err != nil {
		return nil, fmt.Errorf("agents: recover: %w", err)
	}
	s.restoreFlags(h)
	// Events hooks spooled while no daemon ran. Agents live then have just
	// been marked ERROR above (unless a hand-off kept them), so this drops
	// theirs and clears the file.
	s.ReplaySpool(ctx)
	if opts.Resume != nil {
		s.lost = s.resume(ctx, opts.Resume)
	}
	return s, nil
}

// Lost names what the hand-off this service resumed from could not keep.
func (s *Service) Lost() []string { return slices.Clone(s.lost) }

// Register serves the agent calls on s.
func (s *Service) Register(srv *rpc.Server) {
	srv.Unary("list_agent_kinds", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentKindList{AgentKindList: &avenv1.AgentKindList{Kinds: s.kinds.list(ctx)}}}, nil
	})
	srv.Unary("list_agents", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetListAgents()
		list, err := s.List(ctx, req.GetWorktreeId(), req.GetInstant())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentList{AgentList: &avenv1.AgentList{Agents: list}}}, nil
	})
	srv.Unary("start_agent", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a, err := s.Start(ctx, f.GetStartAgent())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Agent{Agent: a}}, nil
	})
	srv.Unary("start_agent_now", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a, err := s.StartNow(ctx, f.GetStartAgentNow())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Agent{Agent: a}}, nil
	})
	srv.Unary("restart_agent", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		a, err := s.Restart(ctx, f.GetRestartAgent())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Agent{Agent: a}}, nil
	})
	srv.Unary("get_agent_settings", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.Settings(ctx)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentSettings{AgentSettings: st}}, nil
	})
	srv.Unary("set_agent_settings", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.SetSettings(ctx, f.GetSetAgentSettings())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentSettings{AgentSettings: st}}, nil
	})
	srv.Unary("stop_agent", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.Stop(ctx, f.GetStopAgent().GetAgentId())
	})
	// Inline: hook reports from one agent are applied in the order sent.
	srv.UnaryInline("report_agent_hook", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r := f.GetReportAgentHook()
		// Events spooled while the daemon was unreachable come first.
		s.ReplaySpool(ctx)
		out, err := s.hookReply(ctx, r)
		if err != nil || out == nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentHookReply{AgentHookReply: out}}, nil
	})

	srv.Unary("list_agent_profiles", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list, err := s.ListProfiles()
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentProfileList{AgentProfileList: list}}, nil
	})
	srv.Unary("list_profile_templates", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentProfileList{AgentProfileList: ProfileTemplates()}}, nil
	})
	srv.Unary("save_agent_profile", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r := f.GetSaveAgentProfile()
		p, err := s.SaveProfile(r.GetProfile(), r.GetCreate())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentProfile{AgentProfile: p}}, nil
	})
	srv.Unary("delete_agent_profile", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.DeleteProfile(f.GetDeleteAgentProfile().GetName())
	})
	srv.Unary("preview_agent_profile", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r := f.GetPreviewAgentProfile()
		pv, err := s.PreviewProfile(ctx, r.GetName(), r.GetPrompt())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentProfilePreview{AgentProfilePreview: pv}}, nil
	})
	srv.Unary("list_skill_choices", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list := s.SkillChoices(f.GetListSkillChoices().GetProjectPaths())
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SkillChoiceList{SkillChoiceList: list}}, nil
	})
	srv.Unary("get_agent_memory", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		m, err := s.Memory(f.GetGetAgentMemory().GetName())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentMemory{AgentMemory: m}}, nil
	})
	srv.Unary("set_agent_memory", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r := f.GetSetAgentMemory()
		m, err := s.SetMemory(r.GetName(), r.GetContent())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentMemory{AgentMemory: m}}, nil
	})
}

// List returns agents, newest first; all of them when worktreeID is empty.
// instantOnly keeps only instant agents.
func (s *Service) List(ctx context.Context, worktreeID string, instantOnly bool) ([]*avenv1.Agent, error) {
	q := `SELECT ` + agentCols + ` FROM agents WHERE 1=1`
	var args []any
	if worktreeID != "" {
		q += ` AND worktree_id = ?`
		args = append(args, worktreeID)
	}
	if instantOnly {
		q += ` AND instant = 1`
	}
	rows, err := s.db.QueryContext(ctx, q+` ORDER BY started_at DESC, id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	list := []*avenv1.Agent{}
	for rows.Next() {
		a, err := scanAgent(rows)
		if err != nil {
			return nil, err
		}
		list = append(list, a)
	}
	return list, rows.Err()
}

// Get returns one agent, or an rpc NOT_FOUND error.
func (s *Service) Get(ctx context.Context, id string) (*avenv1.Agent, error) {
	a, err := scanAgent(s.db.QueryRowContext(ctx, `SELECT `+agentCols+` FROM agents WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, rpc.NotFound("agent %q not found", id)
	}
	return a, err
}

// Start runs an agent CLI in a new terminal session in the worktree. With
// a profile, the profile's kind and settings apply, and a profile with
// new_worktree runs in a new worktree branched from the chosen one. An
// instant agent has no worktree and runs in req.cwd (default: home).
func (s *Service) Start(ctx context.Context, req *avenv1.StartAgentRequest) (*avenv1.Agent, error) {
	var prof *avenv1.AgentProfile
	kind := req.GetKind()
	if req.GetProfile() != "" {
		var err error
		if prof, err = s.Profile(req.GetProfile()); err != nil {
			return nil, err
		}
		kind = prof.GetKind()
	}
	k, ok := findKind(kind)
	if !ok {
		return nil, rpc.InvalidArgument("unknown agent kind %q", kind)
	}
	switch {
	case req.GetInstant() && req.GetWorktreeId() != "":
		return nil, rpc.InvalidArgument("an instant agent cannot have a worktree")
	case req.GetInstant() && prof.GetNewWorktree():
		return nil, rpc.InvalidArgument("profile %s creates a worktree, which an instant agent has none to branch from", prof.GetName())
	case !req.GetInstant() && req.GetWorktreeId() == "":
		return nil, rpc.InvalidArgument("worktree_id is required (or set instant)")
	}
	if k.id == KindShell && len(req.GetArgv()) == 0 && len(prof.GetExtraArgs()) == 0 {
		return nil, rpc.InvalidArgument("kind shell needs argv")
	}
	if !s.kinds.installed(ctx, k.id) {
		return nil, rpc.InvalidArgument("%s is not installed (%q not found on PATH)", k.name, k.command)
	}
	// A profile started machine-wide is a bot: one runs per profile at a time.
	if req.GetInstant() && prof != nil {
		s.botMu.Lock()
		defer s.botMu.Unlock()
		if err := s.botFree(ctx, prof.GetName(), ""); err != nil {
			return nil, err
		}
	}

	now := s.now().UnixMilli()
	a := &avenv1.Agent{
		Id:              ids.New("agt"),
		Kind:            k.id,
		WorktreeId:      req.GetWorktreeId(),
		Status:          avenv1.AgentStatus_AGENT_STATUS_STARTING,
		Prompt:          req.GetPrompt(),
		StartedAtUnixMs: now,
		UpdatedAtUnixMs: now,
		Profile:         prof.GetName(),
		Instant:         req.GetInstant(),
		Argv:            req.GetArgv(),
		Resumable:       canResume(k.id),
		ParentAgentId:   req.GetParentAgentId(),
		Name:            clip(req.GetName()),
	}
	a.Title = a.Name
	if a.Title == "" {
		a.Title = promptTitle(req.GetPrompt())
	}
	cwd := ""
	if a.Instant {
		cwd = req.GetCwd()
	}
	skip, err := s.wantSkip(ctx, k, prof, req)
	if err != nil {
		return nil, err
	}
	l, err := s.compile(k, prof, a.Id, req, skip)
	if err != nil {
		return nil, rpc.InvalidArgument("%v", err)
	}
	l.parentSession = req.GetParentSessionId()
	l.autoClose = l.parentSession != "" && !req.GetKeep()
	// Stored with the agent: what it runs unattended is visible, and a
	// later restart of it can start it the same way.
	a.SkipPermissions = l.skip
	if prof.GetNewWorktree() {
		wt, err := s.newWorktree(ctx, prof.GetName(), req.GetWorktreeId())
		if err != nil {
			return nil, err
		}
		a.WorktreeId = wt.GetId()
	}
	if err := writeLaunch(l); err != nil {
		s.cleanup(a.Id)
		return nil, err
	}
	// The worktree's setup (install dependencies, copy .env) is running:
	// the CLI starts once it has exited 0.
	var wait <-chan *avenv1.WorktreeSetup
	if !a.Instant && s.opts.Setups != nil {
		wait = s.opts.Setups.SetupWait(a.WorktreeId)
	}
	if wait != nil {
		a.SetupWait, a.StatusDetail = avenv1.AgentSetupWait_AGENT_SETUP_WAIT_WAITING, setupWaitDetail
		s.setPending(a.Id, &pendingStart{k: k, l: l, cols: req.GetCols(), rows: req.GetRows()})
	}
	// The row exists before the process starts so early hooks find it.
	if err := s.insert(ctx, a); err != nil {
		s.takePending(a.Id)
		s.cleanup(a.Id)
		return nil, err
	}
	if wait != nil {
		go s.awaitSetup(a.Id, wait)
		return a, nil
	}
	return s.run(ctx, a, k, l, cwd, req.GetCols(), req.GetRows(), nil)
}

// awaitSetup starts the waiting agent id once its worktree's setup has
// exited 0. A failed setup leaves it unstarted, ERROR with setup_wait
// FAILED, for the user to start anyway (StartNow) or not.
func (s *Service) awaitSetup(id string, wait <-chan *avenv1.WorktreeSetup) {
	st := <-wait
	ctx := context.Background()
	if st.GetState() == avenv1.WorktreeSetupState_WORKTREE_SETUP_STATE_SUCCEEDED {
		p := s.takePending(id)
		if p == nil {
			return // started already (start_agent_now) or stopped
		}
		if _, err := s.launchPending(ctx, id, p); err != nil {
			slog.Warn("agents: start after setup", "agent", id, "err", err)
		}
		return
	}
	detail := "Setup failed"
	switch {
	case st.GetError() != "":
		detail += ": " + st.GetError()
	case st.GetExitCode() >= 0:
		detail += fmt.Sprintf(" (exit code %d)", st.GetExitCode())
	}
	s.update(ctx, id, func(a *avenv1.Agent) {
		if a.SetupWait != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_WAITING || a.SessionId != "" {
			return
		}
		a.SetupWait = avenv1.AgentSetupWait_AGENT_SETUP_WAIT_FAILED
		a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_ERROR, detail+"; not started"
	})
}

// StartNow starts an agent that waits for setup, or did not start because
// setup failed, at once.
func (s *Service) StartNow(ctx context.Context, req *avenv1.StartAgentNowRequest) (*avenv1.Agent, error) {
	a, err := s.Get(ctx, req.GetAgentId())
	if err != nil {
		return nil, err
	}
	if a.SetupWait == avenv1.AgentSetupWait_AGENT_SETUP_WAIT_UNSPECIFIED {
		return nil, rpc.FailedPrecondition("agent %s is not waiting for setup", a.Id)
	}
	p := s.takePending(a.Id)
	if p == nil {
		return nil, rpc.FailedPrecondition("agent %s is starting already, or its launch was lost with a daemon restart; start a new agent", a.Id)
	}
	if req.GetCols() != 0 {
		p.cols, p.rows = req.GetCols(), req.GetRows()
	}
	return s.launchPending(ctx, a.Id, p)
}

// launchPending runs a held-back launch.
func (s *Service) launchPending(ctx context.Context, id string, p *pendingStart) (*avenv1.Agent, error) {
	a, err := s.update(ctx, id, func(a *avenv1.Agent) {
		a.SetupWait = avenv1.AgentSetupWait_AGENT_SETUP_WAIT_UNSPECIFIED
		a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_STARTING, ""
		a.StartedAtUnixMs = s.now().UnixMilli()
	})
	if err != nil {
		return nil, err
	}
	return s.run(ctx, a, p.k, p.l, "", p.cols, p.rows, nil)
}

func (s *Service) setPending(id string, p *pendingStart) {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	s.pending[id] = p
}

// takePending returns id's held-back launch and forgets it; nil if none.
func (s *Service) takePending(id string) *pendingStart {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	p := s.pending[id]
	delete(s.pending, id)
	return p
}

// run starts the stored agent a's launch l in a new terminal session and
// follows it. Start and Restart share it. edit, when set, is applied with
// the new session id in the same update.
func (s *Service) run(ctx context.Context, a *avenv1.Agent, k kindDef, l *launch, cwd string, cols, rows uint32, edit func(*avenv1.Agent)) (*avenv1.Agent, error) {
	sess, err := s.terms.Create(ctx, sessions.CreateOptions{
		WorktreeID: a.WorktreeId,
		Cwd:        cwd,
		Instant:    a.Instant,
		Argv:       l.argv,
		Env:        l.env,
		Cols:       clamp16(cols),
		Rows:       clamp16(rows),
		Title:      k.name,
		AgentID:    a.Id,
		// Only the first start has a parent: a restart takes the ended
		// tab's place.
		ParentSessionID: l.parentSession,
		AutoClose:       l.autoClose,
	})
	if err != nil {
		s.update(context.WithoutCancel(ctx), a.Id, func(a *avenv1.Agent) {
			a.Status = avenv1.AgentStatus_AGENT_STATUS_ERROR
			a.StatusDetail = "failed to start: " + err.Error()
		})
		s.cleanup(a.Id)
		if errors.Is(err, sessions.ErrNotFound) {
			return nil, rpc.NotFound("%v", err)
		}
		return nil, err
	}
	a, err = s.update(ctx, a.Id, func(a *avenv1.Agent) {
		a.SessionId, a.Cwd = sess.GetId(), sess.GetCwd()
		if edit != nil {
			edit(a)
		}
	})
	if err != nil {
		return nil, err
	}
	out, err := s.terms.Watch(context.Background(), sess.GetId(), 0)
	if err != nil {
		// Without output we never learn the exit; don't leave it STARTING.
		_ = s.terms.Kill(sess.GetId())
		s.finish(context.WithoutCancel(ctx), a.Id, sess.GetId(), "cannot watch terminal: "+err.Error(), avenv1.AgentStatus_AGENT_STATUS_ERROR, false)
		return nil, err
	}
	go s.track(a.Id, sess.GetId(), !k.hooks, out)
	return a, nil
}

// newWorktree creates "<profile>-<4 random chars>" in the project of
// fromID, branched from fromID's branch (its commit when detached).
func (s *Service) newWorktree(ctx context.Context, profile, fromID string) (*avenv1.Worktree, error) {
	if s.opts.Worktrees == nil {
		return nil, rpc.InvalidArgument("profile %s needs a new worktree, which this daemon cannot create", profile)
	}
	all, err := s.opts.Worktrees.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{})
	if err != nil {
		return nil, err
	}
	i := slices.IndexFunc(all, func(w *avenv1.Worktree) bool { return w.GetId() == fromID })
	if i < 0 {
		return nil, rpc.NotFound("worktree %q not found", fromID)
	}
	from := all[i]
	base := from.GetBranch()
	if base == "" {
		base = from.GetHeadSha()
	}
	// ids.New's suffix is random base32; four characters are enough to
	// tell sibling worktrees apart.
	suffix := strings.TrimPrefix(ids.New("w"), "w_")[:4]
	return s.opts.Worktrees.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{
		ProjectId: from.GetProjectId(),
		Name:      profile + "-" + suffix,
		BaseRef:   base,
		RunSetup:  true,
	})
}

func writeLaunch(l *launch) error {
	for _, d := range l.dirs {
		if err := os.MkdirAll(d, 0o700); err != nil {
			return err
		}
	}
	if err := writeLaunchFiles(l.files); err != nil {
		return err
	}
	for path, target := range l.links {
		if err := linkDir(path, target); err != nil {
			return err
		}
	}
	return nil
}

// linkDir makes path a symlink to the folder target, or a copy of it
// where symlinks are not allowed (Windows without developer mode).
func linkDir(path, target string) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	_ = os.RemoveAll(path) // a restart lays the plugin out again
	if err := os.Symlink(target, path); err == nil {
		return nil
	}
	return os.CopyFS(path, os.DirFS(target))
}

func writeLaunchFiles(files map[string]string) error {
	for path, content := range files {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return err
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			return err
		}
	}
	return nil
}

// Stop ends the agent's session. The agent then ends DONE "stopped",
// whatever exit code the kill produced, and its tab closes.
func (s *Service) Stop(ctx context.Context, id string) error { return s.StopBy(ctx, id, "") }

// StopBy is Stop for agent by, when another agent stops this one: that is
// recorded (Agent.stopped_by_agent_id) and the ended session is kept, so
// the user finds the tab where it was. by empty: the user, or the agent
// itself.
func (s *Service) StopBy(ctx context.Context, id, by string) error {
	a, err := s.Get(ctx, id)
	if err != nil {
		return err
	}
	if a.SessionId == "" {
		// Waiting for setup, or not started after it failed: it never runs.
		if a.SetupWait != avenv1.AgentSetupWait_AGENT_SETUP_WAIT_UNSPECIFIED && s.takePending(id) != nil {
			s.cleanup(id)
			_, err := s.update(ctx, id, func(a *avenv1.Agent) {
				a.SetupWait = avenv1.AgentSetupWait_AGENT_SETUP_WAIT_UNSPECIFIED
				a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_DONE, "stopped"
				a.EndedOnPurpose = true
				s.setStoppedBy(a, by)
			})
			return err
		}
		return nil
	}
	if !s.live(a) {
		return nil
	}
	s.setStopping(id, true)
	if by == "" {
		// Stopped on purpose: its tab closes in every client (Session.ended_by).
		_ = s.terms.CloseWhenExited(a.SessionId)
	} else {
		_ = s.terms.KeepWhenExited(a.SessionId)
		// Before the kill, so clients have it when they see the end.
		if _, err := s.update(ctx, id, func(a *avenv1.Agent) { s.setStoppedBy(a, by) }); err != nil {
			s.setStopping(id, false)
			return err
		}
	}
	if err := s.terms.Kill(a.SessionId); err != nil && !errors.Is(err, sessions.ErrNotFound) {
		s.setStopping(id, false)
		if by != "" {
			_, _ = s.update(ctx, id, func(a *avenv1.Agent) { s.setStoppedBy(a, "") })
		}
		return err
	}
	return nil
}

// setStoppedBy records the agent that stopped a, and when; by empty clears it.
func (s *Service) setStoppedBy(a *avenv1.Agent, by string) {
	a.StoppedByAgentId, a.StoppedAtUnixMs = by, 0
	if by != "" {
		a.StoppedAtUnixMs = s.now().UnixMilli()
	}
}

// Shutdown is called when the daemon stops, before its terminal sessions
// are closed. Their agents then keep their live status in the database,
// instead of "exited with code 129" from the SIGHUP, so the next daemon
// marks them "ended by restart" and clients offer to resume them, as after
// a crash.
func (s *Service) Shutdown() { s.shuttingDown.Store(true) }

// track follows an agent's session output until it exits. With activity
// set, output moves the agent to WORKING and idleAfter of quiet to IDLE.
// Any kind still STARTING after startWait of quiet, with no hook report,
// is NEEDS_INPUT: the CLI is most likely asking something before it starts.
// Without activity (hooks drive the status) a running turn is checked for
// an interrupt, which no hook reports (interrupt.go).
//
// Every change is for session sess only: once restart_agent has given the
// agent a new session, the old one's output and exit leave it alone.
func (s *Service) track(id, sess string, activity bool, out <-chan sessions.Output) {
	ctx := context.Background()
	idle := time.NewTimer(time.Hour)
	idle.Stop()
	defer idle.Stop()
	startWait := time.NewTimer(s.startWait)
	defer startWait.Stop()
	// Hooks do not say when the user interrupts a turn.
	var check <-chan time.Time
	var turns turnWatch
	if !activity {
		t := time.NewTicker(s.interruptEvery)
		defer t.Stop()
		check = t.C
	}
	for {
		select {
		case o, ok := <-out:
			if (!ok || o.Exited) && s.shuttingDown.Load() {
				return // ended by the daemon's shutdown: see Shutdown
			}
			if !ok {
				// The session was forgotten (its tab closed) or this
				// watcher was dropped. A forgotten one was closed on purpose.
				stopped := s.takeStopping(id)
				s.finish(ctx, id, sess, "terminal session lost", avenv1.AgentStatus_AGENT_STATUS_ERROR, stopped || s.forgotten(sess))
				return
			}
			if o.Exited {
				// Closed on purpose through kill_session (the app's Stop,
				// `aven terminal close`: Session.ended_by CLOSED) ends it on
				// purpose too, whatever its exit code.
				if s.takeStopping(id) {
					s.finish(ctx, id, sess, "stopped", avenv1.AgentStatus_AGENT_STATUS_DONE, true)
				} else if s.closedOnPurpose(sess) {
					s.finish(ctx, id, sess, "closed", avenv1.AgentStatus_AGENT_STATUS_DONE, true)
				} else if o.ExitCode == 0 {
					s.finish(ctx, id, sess, "", avenv1.AgentStatus_AGENT_STATUS_DONE, false)
				} else {
					s.finish(ctx, id, sess, fmt.Sprintf("exited with code %d", o.ExitCode), avenv1.AgentStatus_AGENT_STATUS_ERROR, false)
				}
				return
			}
			if len(o.Data) > 0 {
				startWait.Reset(s.startWait)
			}
			if activity && len(o.Data) > 0 {
				s.setStatus(ctx, id, sess, avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
				idle.Reset(s.idleAfter)
			}
		case <-startWait.C:
			s.update(ctx, id, func(a *avenv1.Agent) {
				if a.SessionId == sess && a.Status == avenv1.AgentStatus_AGENT_STATUS_STARTING && !s.hasHooked(id) {
					a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, startWaitDetail
				}
			})
		case <-check:
			s.checkInterrupt(ctx, id, sess, &turns)
		case <-idle.C:
			s.setStatus(ctx, id, sess, avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
		}
	}
}

func (s *Service) setStopping(id string, on bool) {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	if on {
		s.stopping[id] = true
	} else {
		delete(s.stopping, id)
	}
}

// sessionGetter is the part of sessions.Manager that says how a session
// ended; test fakes may leave it out.
type sessionGetter interface {
	Get(id string) (*avenv1.Session, error)
}

// forgotten reports whether session id is gone from the terminals (its
// tab was closed), as opposed to only this watcher being dropped.
func (s *Service) forgotten(id string) bool {
	g, ok := s.terms.(sessionGetter)
	if !ok {
		return false
	}
	_, err := g.Get(id)
	return errors.Is(err, sessions.ErrNotFound)
}

// closedOnPurpose reports whether exited session id was closed on purpose:
// ended_by CLOSED (kill_session, `aven terminal close`), or already
// forgotten.
func (s *Service) closedOnPurpose(id string) bool {
	g, ok := s.terms.(sessionGetter)
	if !ok {
		return false
	}
	ses, err := g.Get(id)
	if errors.Is(err, sessions.ErrNotFound) {
		return true
	}
	return err == nil && ses.GetEndedBy() == avenv1.SessionEndReason_SESSION_END_REASON_CLOSED
}

// takeStopping reports whether stop_agent ended id, and forgets it.
func (s *Service) takeStopping(id string) bool {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	on := s.stopping[id]
	delete(s.stopping, id)
	return on
}

func (s *Service) markHooked(id string) {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	s.hooked[id] = true
}

func (s *Service) hasHooked(id string) bool {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	return s.hooked[id]
}

// finish ends the agent's run in session sessionID. A session the agent
// has moved on from (restart_agent replaced it) changes nothing. Its files
// and flags go in the same update that makes it final, under s.mu, so a
// restart that follows never loses the next session's.
//
// onPurpose: someone ended it (stop_agent, its terminal closed), so clients
// do not announce the end as news (Agent.ended_on_purpose).
func (s *Service) finish(ctx context.Context, id, sessionID, detail string, st avenv1.AgentStatus, onPurpose bool) {
	s.update(ctx, id, func(a *avenv1.Agent) {
		if a.SessionId != sessionID {
			return
		}
		// An exit error after a StopFailure keeps the failure's text.
		if s.live(a) && !(a.Status == avenv1.AgentStatus_AGENT_STATUS_ERROR && st == a.Status) {
			// A clean exit after a finished turn keeps the turn's summary.
			if !(st == avenv1.AgentStatus_AGENT_STATUS_DONE && detail == "" && a.Status == avenv1.AgentStatus_AGENT_STATUS_IDLE) {
				a.StatusDetail = detail
			}
			a.Status = st
			a.EndedOnPurpose = onPurpose
		}
		a.RunningSubagents = 0
		s.flagMu.Lock()
		delete(s.hooked, id)
		delete(s.failed, id)
		delete(s.eliciting, id)
		delete(s.turns, id)
		delete(s.chatTurns, id)
		s.flagMu.Unlock()
		s.cleanup(id)
	})
}

// live reports whether a's CLI may still be running: its status is not
// final, or it is an ERROR a StopFailure hook set.
// botFree returns an ALREADY_EXISTS error naming the running bot of
// profile (a live machine-wide agent started from it), other than except.
// The caller holds botMu.
func (s *Service) botFree(ctx context.Context, profile, except string) error {
	var id string
	rows, err := s.db.QueryContext(ctx, `SELECT `+agentCols+` FROM agents WHERE instant = 1 AND profile = ? AND id != ?`, profile, except)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		a, err := scanAgent(rows)
		if err != nil {
			return err
		}
		if s.live(a) {
			id = a.Id
			break
		}
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if id != "" {
		return rpc.AlreadyExists("template %s already runs on this machine as agent %s; open it, or stop it before starting another", profile, id)
	}
	return nil
}

func (s *Service) live(a *avenv1.Agent) bool {
	return !isFinal(a.Status) || a.Status == avenv1.AgentStatus_AGENT_STATUS_ERROR && s.hookFailed(a.Id)
}

func (s *Service) hookFailed(id string) bool {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	return s.failed[id]
}

func (s *Service) setHookFailed(id string, on bool) {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	if on {
		s.failed[id] = true
	} else {
		delete(s.failed, id)
	}
}

// setEliciting records whether id waits on an MCP elicitation and returns
// whether it did before.
func (s *Service) setEliciting(id string, on bool) bool {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	was := s.eliciting[id]
	if on {
		s.eliciting[id] = true
	} else {
		delete(s.eliciting, id)
	}
	return was
}

// cleanup removes per-agent files once the CLI no longer needs them.
func (s *Service) cleanup(id string) { _ = os.RemoveAll(s.agentDir(id)) }

// setStatus changes a live agent's status in session sess; finished agents,
// and sessions the agent has moved on from, keep theirs.
func (s *Service) setStatus(ctx context.Context, id, sess string, st avenv1.AgentStatus, detail string) (*avenv1.Agent, error) {
	return s.update(ctx, id, func(a *avenv1.Agent) {
		if a.SessionId == sess && !isFinal(a.Status) {
			a.Status, a.StatusDetail = st, detail
		}
	})
}

// update applies fn to the stored agent and, when anything changed, saves
// it and publishes agent_upserted. Identical updates publish nothing.
func (s *Service) update(ctx context.Context, id string, fn func(*avenv1.Agent)) (*avenv1.Agent, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	old, err := s.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	a := proto.Clone(old).(*avenv1.Agent)
	fn(a)
	if proto.Equal(a, old) {
		return a, nil
	}
	a.UpdatedAtUnixMs = s.now().UnixMilli()
	_, err = s.db.ExecContext(ctx, `UPDATE agents SET session_id = ?, status = ?, status_detail = ?,
		updated_at = ?, transcript_path = ?, cwd = ?, running_subagents = ?, started_at = ?, skip_permissions = ?,
		cli_session_id = ?, ended_by_restart = ?, setup_wait = ?, title = ?, last_message = ?, ended_on_purpose = ?,
		stopped_by_agent_id = ?, stopped_at = ? WHERE id = ?`,
		a.SessionId, a.Status, a.StatusDetail, a.UpdatedAtUnixMs, a.TranscriptPath, a.Cwd, a.RunningSubagents, a.StartedAtUnixMs,
		a.SkipPermissions, a.CliSessionId, a.EndedByRestart, a.SetupWait, a.Title, a.LastMessage, a.EndedOnPurpose,
		a.StoppedByAgentId, a.StoppedAtUnixMs, a.Id)
	if err != nil {
		return nil, err
	}
	s.publish(a)
	return a, nil
}

func (s *Service) insert(ctx context.Context, a *avenv1.Agent) error {
	argv, err := json.Marshal(nonNil(a.Argv))
	if err != nil {
		return err
	}
	_, err = s.db.ExecContext(ctx, `INSERT INTO agents(`+agentCols+`) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		a.Id, a.Kind, a.WorktreeId, a.SessionId, a.Status, a.StatusDetail, a.Prompt,
		a.StartedAtUnixMs, a.UpdatedAtUnixMs, a.TranscriptPath, a.Profile, a.Instant, a.Cwd, a.SkipPermissions, a.RunningSubagents,
		string(argv), a.CliSessionId, a.EndedByRestart, a.SetupWait, a.ParentAgentId, a.Name, a.Title, a.LastMessage, a.EndedOnPurpose,
		a.StoppedByAgentId, a.StoppedAtUnixMs)
	if err == nil {
		s.publish(a)
	}
	return err
}

func (s *Service) publish(a *avenv1.Agent) {
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentUpserted{AgentUpserted: proto.Clone(a).(*avenv1.Agent)}})
}

const agentCols = `id, kind, worktree_id, session_id, status, status_detail, prompt, started_at, updated_at, transcript_path, profile, instant, cwd, skip_permissions, running_subagents, argv, cli_session_id, ended_by_restart, setup_wait, parent_agent_id, name, title, last_message, ended_on_purpose, stopped_by_agent_id, stopped_at`

func scanAgent(r interface{ Scan(...any) error }) (*avenv1.Agent, error) {
	a := &avenv1.Agent{}
	var st int32
	var argv string
	var wait int32
	err := r.Scan(&a.Id, &a.Kind, &a.WorktreeId, &a.SessionId, &st, &a.StatusDetail, &a.Prompt,
		&a.StartedAtUnixMs, &a.UpdatedAtUnixMs, &a.TranscriptPath, &a.Profile, &a.Instant, &a.Cwd, &a.SkipPermissions, &a.RunningSubagents,
		&argv, &a.CliSessionId, &a.EndedByRestart, &wait, &a.ParentAgentId, &a.Name, &a.Title, &a.LastMessage, &a.EndedOnPurpose,
		&a.StoppedByAgentId, &a.StoppedAtUnixMs)
	if err != nil {
		return nil, err
	}
	a.Status = avenv1.AgentStatus(st)
	a.SetupWait = avenv1.AgentSetupWait(wait)
	if err := json.Unmarshal([]byte(argv), &a.Argv); err != nil {
		return nil, fmt.Errorf("agent %s: argv: %w", a.Id, err)
	}
	if len(a.Argv) == 0 {
		a.Argv = nil // as an agent built in memory has it
	}
	a.Resumable = canResume(a.Kind)
	return a, nil
}

func nonNil(v []string) []string {
	if v == nil {
		return []string{}
	}
	return v
}

func isFinal(st avenv1.AgentStatus) bool {
	return st == avenv1.AgentStatus_AGENT_STATUS_DONE || st == avenv1.AgentStatus_AGENT_STATUS_ERROR
}

func clamp16(v uint32) uint16 { return uint16(min(v, math.MaxUint16)) }

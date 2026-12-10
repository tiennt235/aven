// Package orchestration lets agents drive Aven through the `aven` CLI
// (docs/agent-cli.md): every action that changes something arrives as one
// agent_command, so policy, limits and the action log live here. It also
// keeps worker dispatches and the messages between coordinators and
// workers, and types a notice into the recipient's terminal when one
// arrives.
package orchestration

import (
	"context"
	"database/sql"
	"errors"
	"log/slog"
	"os"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/skills"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// Projects is what the service needs of projects.Service.
type Projects interface {
	ListProjects(ctx context.Context) ([]*avenv1.Project, error)
	ListWorktrees(ctx context.Context, req *avenv1.ListWorktreesRequest) ([]*avenv1.Worktree, error)
	CreateWorktree(ctx context.Context, req *avenv1.CreateWorktreeRequest) (*avenv1.Worktree, error)
	RemoveWorktree(ctx context.Context, req *avenv1.RemoveWorktreeRequest) error
	BranchMerged(ctx context.Context, worktreeID string) (bool, string, error)
}

// Agents is what the service needs of agents.Service.
type Agents interface {
	Start(ctx context.Context, req *avenv1.StartAgentRequest) (*avenv1.Agent, error)
	Stop(ctx context.Context, id string) error
	Get(ctx context.Context, id string) (*avenv1.Agent, error)
	Profile(name string) (*avenv1.AgentProfile, error)
}

// Terminals is what the service needs of sessions.Manager.
type Terminals interface {
	Get(id string) (*avenv1.Session, error)
	Write(id string, data []byte) error
	Kill(id string) error
	Notice(id, text string) error
}

// Defaults of the per-machine settings.
const (
	DefaultMinFreeMemory = 2 << 30
	MaxDepth             = 2
	maxWorkersCap        = 64
)

// Options configure a Service.
type Options struct {
	// Remote: this daemon runs on a remote machine (avend serve --remote);
	// agents may not change anything until the user allows it there.
	Remote bool
	// FreeMemory reports the machine's available memory; nil reads the OS
	// (stats.AvailableMemory). ok false skips the memory check.
	FreeMemory func() (uint64, bool)
	// EnterDelay is the pause between typed text and its Enter; default
	// 150 ms.
	EnterDelay time.Duration
	// SkillDirs: where install_agent_skill writes; zero resolves from
	// the home directory and environment.
	SkillDirs skills.Dirs
	Log       *slog.Logger
	Now        func() time.Time
}

// Service is safe for concurrent use.
type Service struct {
	db    *store.DB
	bus   *events.Bus
	proj  Projects
	ag    Agents
	terms Terminals
	opts  Options

	mu sync.Mutex // serialises dispatch and message state changes

	noticeMu sync.Mutex
	// noticed: per recipient party, the newest message rowid a notice
	// covered; a new notice goes out only for newer messages.
	noticed map[string]int64
}

var migrations = []string{
	`CREATE TABLE dispatches (
		id TEXT PRIMARY KEY,
		coordinator_agent_id TEXT NOT NULL,
		coordinator_session_id TEXT NOT NULL,
		worker_agent_id TEXT NOT NULL,
		worktree_id TEXT NOT NULL,
		task_title TEXT NOT NULL,
		spec TEXT NOT NULL,
		status INTEGER NOT NULL,
		summary TEXT NOT NULL DEFAULT '',
		report_path TEXT NOT NULL DEFAULT '',
		depth INTEGER NOT NULL,
		created_at INTEGER NOT NULL,
		updated_at INTEGER NOT NULL
	)`,
	`CREATE INDEX dispatches_worker ON dispatches(worker_agent_id)`,
	`CREATE TABLE orchestration_messages (
		id TEXT PRIMARY KEY,
		dispatch_id TEXT NOT NULL,
		type INTEGER NOT NULL,
		from_agent_id TEXT NOT NULL,
		from_session_id TEXT NOT NULL,
		to_agent_id TEXT NOT NULL,
		to_session_id TEXT NOT NULL,
		subject TEXT NOT NULL,
		body TEXT NOT NULL,
		reply_to TEXT NOT NULL,
		report_path TEXT NOT NULL,
		read INTEGER NOT NULL DEFAULT 0,
		created_at INTEGER NOT NULL
	)`,
	`CREATE TABLE orchestration_settings (key TEXT PRIMARY KEY, value INTEGER NOT NULL)`,
	// Every agent command: who, what, on what, and how it ended.
	`CREATE TABLE agent_actions (
		at INTEGER NOT NULL,
		caller_agent_id TEXT NOT NULL,
		caller_session_id TEXT NOT NULL,
		command TEXT NOT NULL,
		target TEXT NOT NULL,
		error TEXT NOT NULL
	)`,
}

// New migrates the schema and returns the service. Call Run to deliver
// notices and follow workers.
func New(ctx context.Context, db *store.DB, bus *events.Bus, proj Projects, ag Agents, terms Terminals, opts Options) (*Service, error) {
	if err := db.Migrate(ctx, "orchestration", migrations); err != nil {
		return nil, err
	}
	if opts.Log == nil {
		opts.Log = slog.New(slog.DiscardHandler)
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.SkillDirs == (skills.Dirs{}) {
		home, _ := os.UserHomeDir()
		opts.SkillDirs = skills.DirsFromEnv(home)
	}
	if opts.EnterDelay == 0 {
		opts.EnterDelay = 150 * time.Millisecond
	}
	return &Service{db: db, bus: bus, proj: proj, ag: ag, terms: terms, opts: opts, noticed: map[string]int64{}}, nil
}

// Register adds the orchestration calls to srv.
func (s *Service) Register(srv *rpc.Server) {
	srv.Unary("agent_command", func(ctx context.Context, req *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return s.Command(ctx, req.GetAgentCommand())
	})
	srv.Unary("list_dispatches", func(ctx context.Context, req *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list, err := s.ListDispatches(ctx, req.GetListDispatches().GetCoordinator())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_DispatchList{DispatchList: &avenv1.DispatchList{Dispatches: list}}}, nil
	})
	srv.Unary("stop_dispatch", func(ctx context.Context, req *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		d, err := s.StopDispatch(ctx, req.GetStopDispatch().GetDispatchId(), "Stopped from Aven")
		if err != nil {
			return nil, err
		}
		return dispatchFrame(d), nil
	})
	srv.Unary("list_orchestration_messages", func(ctx context.Context, req *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r := req.GetListOrchestrationMessages()
		list, err := s.ListMessages(ctx, r.GetParty(), int(r.GetLimit()))
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_OrchestrationMessageList{OrchestrationMessageList: &avenv1.OrchestrationMessageList{Messages: list}}}, nil
	})
	srv.Unary("mark_orchestration_messages_read", func(ctx context.Context, req *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.MarkRead(ctx, req.GetMarkOrchestrationMessagesRead().GetMessageIds())
	})
	srv.Unary("get_agent_skills", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentSkills{AgentSkills: skills.State(s.opts.SkillDirs)}}, nil
	})
	// Only from the user's click in Settings › Agents: agents have no
	// command for it.
	srv.Unary("install_agent_skill", func(_ context.Context, req *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r := req.GetInstallAgentSkill()
		if r.GetTarget() == avenv1.AgentSkillTarget_AGENT_SKILL_TARGET_UNSPECIFIED {
			return nil, rpc.InvalidArgument("install_agent_skill needs a target")
		}
		if err := skills.Install(s.opts.SkillDirs, r.GetTarget(), r.GetRemove()); err != nil {
			return nil, rpc.FailedPrecondition("%v", err)
		}
		s.opts.Log.Info("agent skill", "target", r.GetTarget().String(), "remove", r.GetRemove())
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentSkills{AgentSkills: skills.State(s.opts.SkillDirs)}}, nil
	})
	srv.Unary("get_orchestration_settings", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.Settings(ctx)
		if err != nil {
			return nil, err
		}
		return settingsFrame(st), nil
	})
	srv.Unary("set_orchestration_settings", func(ctx context.Context, req *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.SetSettings(ctx, req.GetSetOrchestrationSettings())
		if err != nil {
			return nil, err
		}
		return settingsFrame(st), nil
	})
}

func settingsFrame(st *avenv1.OrchestrationSettings) *avenv1.ServerFrame {
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_OrchestrationSettings{OrchestrationSettings: st}}
}

func dispatchFrame(d *avenv1.Dispatch) *avenv1.ServerFrame {
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Dispatch{Dispatch: d}}
}

// Settings returns this machine's orchestration settings.
func (s *Service) Settings(ctx context.Context) (*avenv1.OrchestrationSettings, error) {
	st := &avenv1.OrchestrationSettings{
		AllowAgentActions:  !s.opts.Remote,
		MinFreeMemoryBytes: DefaultMinFreeMemory,
		MaxDepth:           MaxDepth,
		Remote:             s.opts.Remote,
	}
	rows, err := s.db.QueryContext(ctx, `SELECT key, value FROM orchestration_settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		var v int64
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		switch k {
		case "allow_agent_actions":
			st.AllowAgentActions = v != 0
		case "max_workers":
			st.MaxWorkers = uint32(v)
		case "min_free_memory_bytes":
			st.MinFreeMemoryBytes = uint64(v)
		}
	}
	return st, rows.Err()
}

// SetSettings changes the fields set in req.
func (s *Service) SetSettings(ctx context.Context, req *avenv1.SetOrchestrationSettingsRequest) (*avenv1.OrchestrationSettings, error) {
	set := func(k string, v int64) error {
		_, err := s.db.ExecContext(ctx, `INSERT INTO orchestration_settings(key, value) VALUES(?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value`, k, v)
		return err
	}
	if req.MaxWorkers != nil && req.GetMaxWorkers() > maxWorkersCap {
		return nil, rpc.InvalidArgument("max_workers is at most %d (0: no cap)", maxWorkersCap)
	}
	if req.AllowAgentActions != nil {
		v := int64(0)
		if req.GetAllowAgentActions() {
			v = 1
		}
		if err := set("allow_agent_actions", v); err != nil {
			return nil, err
		}
	}
	if req.MaxWorkers != nil {
		if err := set("max_workers", int64(req.GetMaxWorkers())); err != nil {
			return nil, err
		}
	}
	if req.MinFreeMemoryBytes != nil {
		if err := set("min_free_memory_bytes", int64(req.GetMinFreeMemoryBytes())); err != nil {
			return nil, err
		}
	}
	st, err := s.Settings(ctx)
	if err != nil {
		return nil, err
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_OrchestrationSettingsChanged{OrchestrationSettingsChanged: st}})
	return st, nil
}

// logAction records one agent command (slog and agent_actions).
func (s *Service) logAction(ctx context.Context, c *caller, command, target string, err error) {
	msg := ""
	if err != nil {
		msg = err.Error()
	}
	s.opts.Log.Info("agent command", "agent", c.agentID, "session", c.sessionID, "command", command, "target", target, "err", msg)
	_, _ = s.db.ExecContext(context.WithoutCancel(ctx), `INSERT INTO agent_actions(at, caller_agent_id, caller_session_id, command, target, error) VALUES(?, ?, ?, ?, ?, ?)`,
		s.opts.Now().UnixMilli(), c.agentID, c.sessionID, command, target, msg)
}

var errNoRows = sql.ErrNoRows

func isNoRows(err error) bool { return errors.Is(err, errNoRows) }

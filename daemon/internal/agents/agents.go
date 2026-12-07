// Package agents runs coding-agent CLIs (Claude Code, Codex, Gemini, any
// shell command) in terminal sessions inside worktrees, and tracks their
// status. It serves list_agent_kinds, list/start/stop_agent and
// report_agent_hook, and publishes agent events.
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
	"errors"
	"fmt"
	"math"
	"os"
	"sync"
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

	idleAfter time.Duration // idleAfter; shorter in tests
	startWait time.Duration // startWaitAfter; shorter in tests
	mu        sync.Mutex    // serialises read-modify-write of agent rows

	flagMu   sync.Mutex
	stopping map[string]bool // agent ids ended by stop_agent
	hooked   map[string]bool // agent ids that have reported a hook
	now      func() time.Time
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
}

// New migrates the agents schema and returns the service. Agents that were
// live when a previous daemon stopped lost their session with it; they are
// marked ERROR.
func New(ctx context.Context, db *store.DB, bus *events.Bus, terms Terminals, opts Options) (*Service, error) {
	if opts.DataDir == "" {
		d, err := paths.DataDir()
		if err != nil {
			return nil, err
		}
		opts.DataDir = d
	}
	if err := db.Migrate(ctx, "agents", migrations); err != nil {
		return nil, err
	}
	s := &Service{db: db, bus: bus, terms: terms, opts: opts, idleAfter: idleAfter, startWait: startWaitAfter, now: time.Now,
		stopping: map[string]bool{}, hooked: map[string]bool{}}
	_, err := db.ExecContext(ctx, `UPDATE agents SET status = ?, status_detail = 'daemon restarted', updated_at = ?
		WHERE status IN (?, ?, ?, ?)`,
		avenv1.AgentStatus_AGENT_STATUS_ERROR, s.now().UnixMilli(),
		avenv1.AgentStatus_AGENT_STATUS_STARTING, avenv1.AgentStatus_AGENT_STATUS_WORKING,
		avenv1.AgentStatus_AGENT_STATUS_IDLE, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT)
	if err != nil {
		return nil, fmt.Errorf("agents: recover: %w", err)
	}
	return s, nil
}

// Register serves the agent calls on s.
func (s *Service) Register(srv *rpc.Server) {
	srv.Unary("list_agent_kinds", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AgentKindList{AgentKindList: &avenv1.AgentKindList{Kinds: s.kinds.list(ctx)}}}, nil
	})
	srv.Unary("list_agents", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list, err := s.List(ctx, f.GetListAgents().GetWorktreeId())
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
	srv.Unary("stop_agent", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.Stop(ctx, f.GetStopAgent().GetAgentId())
	})
	// Inline: hook reports from one agent are applied in the order sent.
	srv.UnaryInline("report_agent_hook", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r := f.GetReportAgentHook()
		return nil, s.ReportHook(ctx, r.GetAgentId(), r.GetEvent(), r.GetPayloadJson())
	})
}

// List returns agents, newest first; all of them when worktreeID is empty.
func (s *Service) List(ctx context.Context, worktreeID string) ([]*avenv1.Agent, error) {
	q := `SELECT ` + agentCols + ` FROM agents`
	var args []any
	if worktreeID != "" {
		q += ` WHERE worktree_id = ?`
		args = append(args, worktreeID)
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

// Start runs an agent CLI in a new terminal session in the worktree.
func (s *Service) Start(ctx context.Context, req *avenv1.StartAgentRequest) (*avenv1.Agent, error) {
	k, ok := findKind(req.GetKind())
	if !ok {
		return nil, rpc.InvalidArgument("unknown agent kind %q", req.GetKind())
	}
	if req.GetWorktreeId() == "" {
		return nil, rpc.InvalidArgument("worktree_id is required")
	}
	if k.id == KindShell && len(req.GetArgv()) == 0 {
		return nil, rpc.InvalidArgument("kind shell needs argv")
	}
	if !s.kinds.installed(ctx, k.id) {
		return nil, rpc.InvalidArgument("%s is not installed (%q not found on PATH)", k.name, k.command)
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
	}
	argv, err := s.buildArgv(k, a.Id, req)
	if err != nil {
		return nil, err
	}
	// The row exists before the process starts so early hooks find it.
	if err := s.insert(ctx, a); err != nil {
		return nil, err
	}
	sess, err := s.terms.Create(ctx, sessions.CreateOptions{
		WorktreeID: a.WorktreeId,
		Argv:       argv,
		Env:        []string{"AVEN_AGENT_ID=" + a.Id, "AVEN_SOCKET=" + s.opts.SocketPath},
		Cols:       clamp16(req.GetCols()),
		Rows:       clamp16(req.GetRows()),
		Title:      k.name,
		AgentID:    a.Id,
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
	a, err = s.update(ctx, a.Id, func(a *avenv1.Agent) { a.SessionId = sess.GetId() })
	if err != nil {
		return nil, err
	}
	out, err := s.terms.Watch(context.Background(), sess.GetId(), 0)
	if err != nil {
		// Without output we never learn the exit; don't leave it STARTING.
		_ = s.terms.Kill(sess.GetId())
		s.finish(context.WithoutCancel(ctx), a.Id, "cannot watch terminal: "+err.Error(), avenv1.AgentStatus_AGENT_STATUS_ERROR)
		return nil, err
	}
	go s.track(a.Id, !k.hooks, out)
	return a, nil
}

// Stop ends the agent's session. The agent then ends DONE "stopped",
// whatever exit code the kill produced.
func (s *Service) Stop(ctx context.Context, id string) error {
	a, err := s.Get(ctx, id)
	if err != nil {
		return err
	}
	if a.SessionId == "" || isFinal(a.Status) {
		return nil
	}
	s.setStopping(id, true)
	if err := s.terms.Kill(a.SessionId); err != nil && !errors.Is(err, sessions.ErrNotFound) {
		s.setStopping(id, false)
		return err
	}
	return nil
}

// track follows an agent's session output until it exits. With activity
// set, output moves the agent to WORKING and idleAfter of quiet to IDLE.
// Any kind still STARTING after startWait of quiet, with no hook report,
// is NEEDS_INPUT: the CLI is most likely asking something before it starts.
func (s *Service) track(id string, activity bool, out <-chan sessions.Output) {
	ctx := context.Background()
	idle := time.NewTimer(time.Hour)
	idle.Stop()
	defer idle.Stop()
	startWait := time.NewTimer(s.startWait)
	defer startWait.Stop()
	for {
		select {
		case o, ok := <-out:
			if !ok {
				s.takeStopping(id)
				s.finish(ctx, id, "terminal session lost", avenv1.AgentStatus_AGENT_STATUS_ERROR)
				return
			}
			if o.Exited {
				if s.takeStopping(id) {
					s.finish(ctx, id, "stopped", avenv1.AgentStatus_AGENT_STATUS_DONE)
				} else if o.ExitCode == 0 {
					s.finish(ctx, id, "", avenv1.AgentStatus_AGENT_STATUS_DONE)
				} else {
					s.finish(ctx, id, fmt.Sprintf("exited with code %d", o.ExitCode), avenv1.AgentStatus_AGENT_STATUS_ERROR)
				}
				return
			}
			if len(o.Data) > 0 {
				startWait.Reset(s.startWait)
			}
			if activity && len(o.Data) > 0 {
				s.setStatus(ctx, id, avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
				idle.Reset(s.idleAfter)
			}
		case <-startWait.C:
			s.update(ctx, id, func(a *avenv1.Agent) {
				if a.Status == avenv1.AgentStatus_AGENT_STATUS_STARTING && !s.hasHooked(id) {
					a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, startWaitDetail
				}
			})
		case <-idle.C:
			s.setStatus(ctx, id, avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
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

func (s *Service) finish(ctx context.Context, id, detail string, st avenv1.AgentStatus) {
	s.update(ctx, id, func(a *avenv1.Agent) {
		if !isFinal(a.Status) {
			a.Status, a.StatusDetail = st, detail
		}
	})
	s.flagMu.Lock()
	delete(s.hooked, id)
	s.flagMu.Unlock()
	s.cleanup(id)
}

// cleanup removes per-agent files once the CLI no longer needs them.
func (s *Service) cleanup(id string) { _ = os.RemoveAll(s.agentDir(id)) }

// setStatus changes a live agent's status; finished agents keep theirs.
func (s *Service) setStatus(ctx context.Context, id string, st avenv1.AgentStatus, detail string) (*avenv1.Agent, error) {
	return s.update(ctx, id, func(a *avenv1.Agent) {
		if !isFinal(a.Status) {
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
		updated_at = ?, transcript_path = ? WHERE id = ?`,
		a.SessionId, a.Status, a.StatusDetail, a.UpdatedAtUnixMs, a.TranscriptPath, a.Id)
	if err != nil {
		return nil, err
	}
	s.publish(a)
	return a, nil
}

func (s *Service) insert(ctx context.Context, a *avenv1.Agent) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO agents(`+agentCols+`) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		a.Id, a.Kind, a.WorktreeId, a.SessionId, a.Status, a.StatusDetail, a.Prompt,
		a.StartedAtUnixMs, a.UpdatedAtUnixMs, a.TranscriptPath)
	if err == nil {
		s.publish(a)
	}
	return err
}

func (s *Service) publish(a *avenv1.Agent) {
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentUpserted{AgentUpserted: proto.Clone(a).(*avenv1.Agent)}})
}

const agentCols = `id, kind, worktree_id, session_id, status, status_detail, prompt, started_at, updated_at, transcript_path`

func scanAgent(r interface{ Scan(...any) error }) (*avenv1.Agent, error) {
	a := &avenv1.Agent{}
	var st int32
	err := r.Scan(&a.Id, &a.Kind, &a.WorktreeId, &a.SessionId, &st, &a.StatusDetail, &a.Prompt,
		&a.StartedAtUnixMs, &a.UpdatedAtUnixMs, &a.TranscriptPath)
	a.Status = avenv1.AgentStatus(st)
	return a, err
}

func isFinal(st avenv1.AgentStatus) bool {
	return st == avenv1.AgentStatus_AGENT_STATUS_DONE || st == avenv1.AgentStatus_AGENT_STATUS_ERROR
}

func clamp16(v uint32) uint16 { return uint16(min(v, math.MaxUint16)) }

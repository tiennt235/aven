package orchestration

import (
	"context"
	"crypto/rand"
	"fmt"
	"strings"
	"time"
	"unicode"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

var sleep = time.Sleep

const dispatchCols = `id, coordinator_agent_id, coordinator_session_id, worker_agent_id, worktree_id, task_title, spec, status, summary, report_path, depth, created_at, updated_at`

func scanDispatch(r interface{ Scan(...any) error }) (*avenv1.Dispatch, error) {
	d := &avenv1.Dispatch{}
	var st int32
	err := r.Scan(&d.Id, &d.CoordinatorAgentId, &d.CoordinatorSessionId, &d.WorkerAgentId, &d.WorktreeId, &d.TaskTitle, &d.Spec,
		&st, &d.Summary, &d.ReportPath, &d.Depth, &d.CreatedAtUnixMs, &d.UpdatedAtUnixMs)
	d.Status = avenv1.DispatchStatus(st)
	return d, err
}

// ListDispatches returns dispatches, newest first; coordinator (an agent
// or session id) filters.
func (s *Service) ListDispatches(ctx context.Context, coordinator string) ([]*avenv1.Dispatch, error) {
	q := `SELECT ` + dispatchCols + ` FROM dispatches`
	var args []any
	if coordinator != "" {
		q += ` WHERE coordinator_agent_id = ? OR (coordinator_agent_id = '' AND coordinator_session_id = ?)`
		args = append(args, coordinator, coordinator)
	}
	rows, err := s.db.QueryContext(ctx, q+` ORDER BY created_at DESC, id`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*avenv1.Dispatch
	for rows.Next() {
		d, err := scanDispatch(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Service) dispatch(ctx context.Context, id string) (*avenv1.Dispatch, error) {
	d, err := scanDispatch(s.db.QueryRowContext(ctx, `SELECT `+dispatchCols+` FROM dispatches WHERE id = ?`, id))
	if isNoRows(err) {
		return nil, rpc.NotFound("dispatch %q not found", id)
	}
	return d, err
}

// dispatchOfWorker returns the newest dispatch the agent works on.
func (s *Service) dispatchOfWorker(ctx context.Context, agentID string) (*avenv1.Dispatch, error) {
	if agentID == "" {
		return nil, rpc.NotFound("not a worker")
	}
	d, err := scanDispatch(s.db.QueryRowContext(ctx, `SELECT `+dispatchCols+` FROM dispatches WHERE worker_agent_id = ? ORDER BY created_at DESC LIMIT 1`, agentID))
	if isNoRows(err) {
		return nil, rpc.NotFound("agent %s is not a worker of any coordinator", agentID)
	}
	return d, err
}

func (s *Service) insertDispatch(ctx context.Context, d *avenv1.Dispatch) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO dispatches(`+dispatchCols+`) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		d.Id, d.CoordinatorAgentId, d.CoordinatorSessionId, d.WorkerAgentId, d.WorktreeId, d.TaskTitle, d.Spec,
		d.Status, d.Summary, d.ReportPath, d.Depth, d.CreatedAtUnixMs, d.UpdatedAtUnixMs)
	if err == nil {
		s.publishDispatch(d)
	}
	return err
}

// settle moves a RUNNING dispatch to st; false when it was not running.
func (s *Service) settle(ctx context.Context, id string, st avenv1.DispatchStatus, summary, report string) (*avenv1.Dispatch, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	d, err := s.dispatch(ctx, id)
	if err != nil {
		return nil, false, err
	}
	if d.Status != avenv1.DispatchStatus_DISPATCH_STATUS_RUNNING {
		return d, false, nil
	}
	d.Status, d.Summary, d.ReportPath, d.UpdatedAtUnixMs = st, summary, report, s.opts.Now().UnixMilli()
	if _, err := s.db.ExecContext(ctx, `UPDATE dispatches SET status = ?, summary = ?, report_path = ?, updated_at = ? WHERE id = ?`,
		d.Status, d.Summary, d.ReportPath, d.UpdatedAtUnixMs, d.Id); err != nil {
		return nil, false, err
	}
	s.publishDispatch(d)
	return d, true, nil
}

func (s *Service) publishDispatch(d *avenv1.Dispatch) {
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_DispatchUpserted{DispatchUpserted: proto.Clone(d).(*avenv1.Dispatch)}})
}

// depthOf is how many agents started agentID's agent, one above the
// other: 0 for an agent the user started (or no agent), 1 for one an
// agent started, and so on. It follows Agent.parent_agent_id, which both
// worker-start and agent start set, so neither can nest past MaxDepth.
func (s *Service) depthOf(ctx context.Context, agentID string) uint32 {
	var depth uint32
	seen := map[string]bool{}
	for id := agentID; id != "" && !seen[id]; depth++ {
		seen[id] = true
		a, err := s.ag.Get(ctx, id)
		if err != nil {
			break
		}
		id = a.GetParentAgentId()
	}
	if depth > 0 {
		depth-- // the loop counted the agent itself
	}
	return depth
}

// running counts what the caller has running: the live agents it started
// (workers and agent start alike) when it is an agent, else its RUNNING
// dispatches.
func (s *Service) running(ctx context.Context, c *caller) (int, error) {
	n := 0
	if c.agentID != "" {
		list, err := s.ag.List(ctx, "", false)
		if err != nil {
			return 0, err
		}
		for _, a := range list {
			if a.GetParentAgentId() == c.agentID && liveAgent(a) {
				n++
			}
		}
		return n, nil
	}
	list, err := s.ListDispatches(ctx, c.party())
	if err != nil {
		return 0, err
	}
	for _, d := range list {
		if d.GetStatus() == avenv1.DispatchStatus_DISPATCH_STATUS_RUNNING {
			n++
		}
	}
	return n, nil
}

// checkStart applies the limits to a new agent the caller starts (worker
// or agent start) and returns its depth. Call it with startMu held, and
// record the new agent before unlocking.
func (s *Service) checkStart(ctx context.Context, c *caller, st *avenv1.OrchestrationSettings) (uint32, error) {
	depth := s.depthOf(ctx, c.agentID) + 1
	if depth > MaxDepth {
		return 0, rpc.FailedPrecondition("not starting an agent: agents may be nested %d deep at most, and this one would be %d", MaxDepth, depth)
	}
	if limit := st.GetMaxWorkers(); limit > 0 {
		n, err := s.running(ctx, c)
		if err != nil {
			return 0, err
		}
		if n >= int(limit) {
			return 0, rpc.FailedPrecondition("not starting an agent: %d of at most %d are running (Settings › Agents)", n, limit)
		}
	}
	if err := s.checkMemory(st, "an agent"); err != nil {
		return 0, err
	}
	return depth, nil
}

// checkMemory refuses a start (what: "an agent", "a terminal") while the
// machine's free memory is below the setting.
func (s *Service) checkMemory(st *avenv1.OrchestrationSettings, what string) error {
	if min := st.GetMinFreeMemoryBytes(); min > 0 {
		if free, ok := s.freeMemory(); ok && free < min {
			return rpc.FailedPrecondition("not starting %s: %s free, below the %s threshold (Settings › Agents)", what, FormatGB(free), FormatGB(min))
		}
	}
	return nil
}

// WorkerStart creates (or picks) the worktree, starts the worker agent
// with the preamble and spec, and records the dispatch.
func (s *Service) WorkerStart(ctx context.Context, c *caller, r *avenv1.WorkerStart, st *avenv1.OrchestrationSettings) (*avenv1.Dispatch, error) {
	title := strings.TrimSpace(r.GetTaskTitle())
	if title == "" {
		return nil, rpc.InvalidArgument("a worker needs --task-title")
	}
	if strings.TrimSpace(r.GetSpec()) == "" {
		return nil, rpc.InvalidArgument("a worker needs a spec (--spec-file or --spec)")
	}
	s.startMu.Lock()
	defer s.startMu.Unlock()
	depth, err := s.checkStart(ctx, c, st)
	if err != nil {
		return nil, err
	}

	kind, profile := agents.KindClaudeCode, ""
	if a := r.GetAgent(); a != "" {
		switch {
		case agents.IsKind(a):
			kind = a
		default:
			if _, err := s.ag.Profile(a); err != nil {
				return nil, rpc.InvalidArgument("--agent %q is neither an agent kind (claude-code, codex, gemini) nor a profile", a)
			}
			kind, profile = "", a
		}
	}
	if kind == agents.KindShell {
		return nil, rpc.InvalidArgument("a worker runs an agent CLI, not kind shell")
	}

	var wt *avenv1.Worktree
	created := false
	switch sel := r.GetWorktree(); sel {
	case "", "new":
		pid, err := s.resolveProject(ctx, c, r.GetProjectId())
		if err != nil {
			return nil, err
		}
		name := r.GetName()
		if name == "" {
			name = slug(title) + "-" + randSuffix()
		}
		wt, err = s.proj.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{ProjectId: pid, Name: name, BaseRef: r.GetBaseBranch(), RunSetup: true})
		if err != nil {
			return nil, err
		}
		created = true
	default:
		var err error
		if wt, err = s.resolveWorktree(ctx, c, sel); err != nil {
			return nil, err
		}
	}

	now := s.opts.Now().UnixMilli()
	d := &avenv1.Dispatch{
		Id:                   ids.New("dsp"),
		CoordinatorAgentId:   c.agentID,
		CoordinatorSessionId: c.sessionID,
		WorktreeId:           wt.GetId(),
		TaskTitle:            title,
		Spec:                 r.GetSpec(),
		Status:               avenv1.DispatchStatus_DISPATCH_STATUS_RUNNING,
		Depth:                depth,
		CreatedAtUnixMs:      now,
		UpdatedAtUnixMs:      now,
	}
	a, err := s.ag.Start(ctx, &avenv1.StartAgentRequest{
		WorktreeId:    wt.GetId(),
		Kind:          kind,
		Profile:       profile,
		Prompt:        Preamble(d, depth < MaxDepth) + r.GetSpec(),
		Name:          title,
		ParentAgentId: c.agentID, ParentSessionId: c.sessionID, Keep: r.GetKeep(),
	})
	if err != nil {
		if created {
			// Nothing ran in it yet: do not leave an empty worktree behind.
			_ = s.proj.RemoveWorktree(context.WithoutCancel(ctx), &avenv1.RemoveWorktreeRequest{WorktreeId: wt.GetId(), Force: true, DeleteBranch: true})
		}
		return nil, err
	}
	d.WorkerAgentId = a.GetId()
	if err := s.insertDispatch(ctx, d); err != nil {
		return nil, err
	}
	return d, nil
}

// StopDispatch stops a dispatch's worker and marks it STOPPED.
func (s *Service) StopDispatch(ctx context.Context, id, why string) (*avenv1.Dispatch, error) {
	d, _, err := s.settle(ctx, id, avenv1.DispatchStatus_DISPATCH_STATUS_STOPPED, why, "")
	if err != nil {
		return nil, err
	}
	// Stopping an agent that already ended does nothing.
	return d, s.ag.Stop(ctx, d.GetWorkerAgentId())
}

// Preamble is put before a worker's spec: who it works for and how it
// reports. nest: the worker may start workers of its own.
func Preamble(d *avenv1.Dispatch, nest bool) string {
	var b strings.Builder
	fmt.Fprintf(&b, "You are a worker agent that another agent started through Aven.\n")
	fmt.Fprintf(&b, "Task: %s\nDispatch: %s\n\n", d.GetTaskTitle(), d.GetId())
	b.WriteString("Report through the `aven` command (run `aven skills get orchestration` for the guide):\n")
	b.WriteString("- When finished, run exactly once: aven orchestration worker-done --summary \"<what you did, what you found, what is left>\" [--report <path>] [--failed]\n")
	b.WriteString("- Blocked on a decision only your coordinator can make: aven orchestration ask --question \"<question>\", then end your turn. Aven types a notice into this terminal when the answer arrives; read it with aven orchestration check.\n")
	b.WriteString("- After worker-done, stop: do not start other work.\n")
	if !nest {
		b.WriteString("- You may not start workers of your own.\n")
	}
	b.WriteString("\n=== TASK ===\n")
	return b.String()
}

// slug turns a title into a worktree name: lower case, a-z0-9 and '-',
// at most 32 characters.
func slug(title string) string {
	var b strings.Builder
	dash := false
	for _, r := range strings.ToLower(title) {
		if r < 128 && (unicode.IsLetter(r) || unicode.IsDigit(r)) {
			b.WriteRune(r)
			dash = false
		} else if !dash && b.Len() > 0 {
			b.WriteByte('-')
			dash = true
		}
		if b.Len() >= 32 {
			break
		}
	}
	out := strings.Trim(b.String(), "-")
	if out == "" {
		return "worker"
	}
	return out
}

func randSuffix() string {
	const alphabet = "0123456789abcdefghjkmnpqrstvwxyz"
	var b [4]byte
	_, _ = rand.Read(b[:])
	for i := range b {
		b[i] = alphabet[b[i]&31]
	}
	return string(b[:])
}

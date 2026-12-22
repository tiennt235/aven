package agents

import (
	"context"
	"fmt"
	"log/slog"
	"maps"
	"slices"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// HandoffState is what a daemon that replaces this one by exec
// (upgrade_daemon) needs to keep its agents: the rows are in the database;
// this is the memory around them.
type HandoffState struct {
	// Live maps the agents whose CLI was running to their session id. The
	// new daemon follows those sessions again instead of marking the
	// agents "ended by restart".
	Live      map[string]string `json:"live,omitempty"`
	Stopping  []string          `json:"stopping,omitempty"`
	Hooked    []string          `json:"hooked,omitempty"`
	Failed    []string          `json:"failed,omitempty"`
	Eliciting []string          `json:"eliciting,omitempty"`
	// Pending are launches held back for a worktree's setup.
	Pending []HandoffPending `json:"pending,omitempty"`
}

// HandoffPending is one held-back launch.
type HandoffPending struct {
	AgentID    string   `json:"agent_id"`
	Kind       string   `json:"kind"`
	WorktreeID string   `json:"worktree_id"`
	Argv       []string `json:"argv"`
	Env        []string `json:"env,omitempty"`
	Skip       bool     `json:"skip,omitempty"`
	Cols       uint32   `json:"cols,omitempty"`
	Rows       uint32   `json:"rows,omitempty"`
}

// Handoff returns the agents' state for a hand-off. Call it after Shutdown
// and once no more calls are served, so nothing changes after.
func (s *Service) Handoff(ctx context.Context) (*HandoffState, error) {
	list, err := s.List(ctx, "", false)
	if err != nil {
		return nil, err
	}
	st := &HandoffState{Live: map[string]string{}}
	for _, a := range list {
		if a.SessionId != "" && s.live(a) {
			st.Live[a.Id] = a.SessionId
		}
	}
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	keys := func(m map[string]bool) []string { return slices.Sorted(maps.Keys(m)) }
	st.Stopping, st.Hooked, st.Failed, st.Eliciting = keys(s.stopping), keys(s.hooked), keys(s.failed), keys(s.eliciting)
	for _, id := range slices.Sorted(maps.Keys(s.pending)) {
		p := s.pending[id]
		wt := ""
		for _, a := range list {
			if a.Id == id {
				wt = a.WorktreeId
			}
		}
		st.Pending = append(st.Pending, HandoffPending{AgentID: id, Kind: p.k.id, WorktreeID: wt, Argv: p.l.argv, Env: p.l.env, Skip: p.l.skip, Cols: p.cols, Rows: p.rows})
	}
	return st, nil
}

// excluded returns " AND id NOT IN (?, ...)" and its args for ids.
func excluded(ids []string) (string, []any) {
	if len(ids) == 0 {
		return "", nil
	}
	args := make([]any, len(ids))
	for i, id := range ids {
		args[i] = id
	}
	return " AND id NOT IN (" + strings.TrimSuffix(strings.Repeat("?, ", len(ids)), ", ") + ")", args
}

// restoreFlags puts the flags of a hand-off back, before spooled hooks are
// replayed.
func (s *Service) restoreFlags(h *HandoffState) {
	s.flagMu.Lock()
	defer s.flagMu.Unlock()
	for _, f := range []struct {
		ids []string
		m   map[string]bool
	}{{h.Stopping, s.stopping}, {h.Hooked, s.hooked}, {h.Failed, s.failed}, {h.Eliciting, s.eliciting}} {
		for _, id := range f.ids {
			f.m[id] = true
		}
	}
}

// resume follows the sessions of the agents a hand-off kept, and re-arms
// launches waiting for setup. What it cannot keep is returned, one line
// each, and the agent is marked as after a restart.
func (s *Service) resume(ctx context.Context, h *HandoffState) (lost []string) {
	for _, id := range slices.Sorted(maps.Keys(h.Live)) {
		sess := h.Live[id]
		a, err := s.Get(ctx, id)
		if err != nil || a.SessionId != sess {
			continue // gone, or moved on: nothing to follow
		}
		k, _ := findKind(a.Kind)
		// From the newest output on: the buffered output is not new activity.
		var after uint64
		if t, ok := s.terms.(interface {
			Tail(id string, maxBytes int) (sessions.Output, error)
		}); ok {
			if o, err := t.Tail(sess, 1); err == nil {
				after = o.Seq
			}
		}
		out, err := s.terms.Watch(context.Background(), sess, after)
		if err != nil {
			lost = append(lost, fmt.Sprintf("agent %s: its terminal was not carried over", agentLabel(a)))
			s.update(ctx, id, func(a *avenv1.Agent) {
				if a.SessionId == sess && s.live(a) {
					a.Status, a.StatusDetail, a.EndedByRestart, a.RunningSubagents = avenv1.AgentStatus_AGENT_STATUS_ERROR, endedByRestartDetail, true, 0
				}
			})
			continue
		}
		if k.hooks && busy(a.Status) {
			s.noteTurn(a, a.Status) // interrupted during the hand-off, or before
		}
		go s.track(id, sess, !k.hooks, out)
	}
	for _, p := range h.Pending {
		k, ok := findKind(p.Kind)
		if !ok {
			lost = append(lost, fmt.Sprintf("agent %s: its launch after setup (unknown kind %q)", p.AgentID, p.Kind))
			continue
		}
		s.setPending(p.AgentID, &pendingStart{k: k, l: &launch{argv: p.Argv, env: p.Env, skip: p.Skip}, cols: p.Cols, rows: p.Rows})
		var wait <-chan *avenv1.WorktreeSetup
		if s.opts.Setups != nil {
			wait = s.opts.Setups.SetupWait(p.WorktreeID)
		}
		if wait == nil {
			// The setup's state was not carried over: let the user start it.
			s.update(ctx, p.AgentID, func(a *avenv1.Agent) {
				if a.SetupWait == avenv1.AgentSetupWait_AGENT_SETUP_WAIT_WAITING && a.SessionId == "" {
					a.SetupWait = avenv1.AgentSetupWait_AGENT_SETUP_WAIT_FAILED
					a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_ERROR, "Setup's result was lost in the background service upgrade; not started"
				}
			})
			lost = append(lost, fmt.Sprintf("agent %s: whether its worktree setup succeeded (start it by hand)", p.AgentID))
			continue
		}
		go s.awaitSetup(p.AgentID, wait)
	}
	if len(lost) > 0 {
		slog.Warn("agents: hand-off", "lost", lost)
	}
	return lost
}

func agentLabel(a *avenv1.Agent) string {
	if k, ok := findKind(a.Kind); ok {
		return k.name + " (" + a.Id + ")"
	}
	return a.Id
}

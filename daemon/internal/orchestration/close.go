package orchestration

import (
	"context"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// What closing or stopping through the `aven` CLI may touch: the caller
// itself, and terminals, agents and dispatches it opened or started,
// directly or through its children (docs/agent-cli.md, Close only your
// own). The UI and paired devices close anything through their own calls.

var (
	errTerminalNotYours = rpc.PermissionDenied("this terminal was not opened by you; close it in Aven")
	errStoppedTabStays  = rpc.FailedPrecondition("an agent stopped this agent; its tab stays until the user closes or resumes it in Aven")
	errAgentNotYours    = rpc.PermissionDenied("this agent was not started by you; stop it in Aven")
)

// maxOwnerSteps bounds the walk up the parent chain.
const maxOwnerSteps = 256

// owns reports whether the caller is the session or agent given (either
// may be empty), or one of its ancestors: along a session's parent
// terminal and its agent, an agent's starting agent and terminal, and the
// coordinator of a worker's dispatch.
func (s *Service) owns(ctx context.Context, c *caller, sessionID, agentID string) bool {
	type node struct {
		agent bool
		id    string
	}
	var todo []node
	push := func(agent bool, id string) {
		if id != "" {
			todo = append(todo, node{agent, id})
		}
	}
	push(false, sessionID)
	push(true, agentID)
	seen := map[node]bool{}
	for steps := 0; len(todo) > 0 && steps < maxOwnerSteps; steps++ {
		n := todo[len(todo)-1]
		todo = todo[:len(todo)-1]
		if seen[n] {
			continue
		}
		seen[n] = true
		if !n.agent {
			if n.id == c.sessionID {
				return true
			}
			ss, err := s.terms.Get(n.id)
			if err != nil {
				continue
			}
			push(false, ss.GetParentSessionId())
			push(true, ss.GetAgentId())
			continue
		}
		if c.agentID != "" && n.id == c.agentID {
			return true
		}
		a, err := s.ag.Get(ctx, n.id)
		if err != nil {
			continue
		}
		push(true, a.GetParentAgentId())
		push(false, a.GetSessionId())
		if d, err := s.dispatchOfWorker(ctx, n.id); err == nil {
			if coordinatorOf(d).is(c) {
				return true
			}
			push(true, d.GetCoordinatorAgentId())
			push(false, d.GetCoordinatorSessionId())
		}
	}
	return false
}

// closeSession ends a terminal for `aven terminal close`. An agent's
// terminal stops the agent (DONE "stopped", a worker's dispatch STOPPED)
// rather than killing its CLI.
func (s *Service) closeSession(ctx context.Context, c *caller, id string) error {
	ss, err := s.terms.Get(id)
	if err != nil {
		return err
	}
	if ss.GetAgentId() != "" {
		if a, err := s.ag.Get(ctx, ss.GetAgentId()); err == nil && a.GetSessionId() == id {
			if liveAgent(a) {
				return s.stopAgent(ctx, c, a)
			}
			if a.GetStoppedByAgentId() != "" && c.agentID != "" {
				return errStoppedTabStays
			}
		}
	}
	self := id == c.sessionID
	s.closeOnExit(ss)
	return s.afterReply(self, func(context.Context) error { return s.terms.Kill(id) })
}

// stopAgent stops an agent for `aven agent stop`; a running worker's
// dispatch becomes STOPPED, not FAILED. See endAgent for its tab.
func (s *Service) stopAgent(ctx context.Context, c *caller, a *avenv1.Agent) error {
	if d, err := s.dispatchOfWorker(ctx, a.GetId()); err == nil && d.GetStatus() == avenv1.DispatchStatus_DISPATCH_STATUS_RUNNING {
		_, err := s.stopDispatch(ctx, c, d)
		return err
	}
	return s.endAgent(c, a)
}

// endAgent stops a. One another agent stops keeps its tab, with who
// stopped it, for the user to resume or close (Agent.stopped_by_agent_id).
// One that stops itself, or that a terminal without an agent (the user at
// a shell) stops, closes its tab.
func (s *Service) endAgent(c *caller, a *avenv1.Agent) error {
	id, self := a.GetId(), a.GetId() == c.agentID
	if c.agentID != "" && !self {
		// Stopping an agent that already ended does nothing.
		return s.ag.StopBy(context.Background(), id, c.agentID)
	}
	if ss, err := s.terms.Get(a.GetSessionId()); err == nil {
		s.closeOnExit(ss)
	}
	return s.afterReply(self, func(ctx context.Context) error { return s.ag.Stop(ctx, id) })
}

// stopDispatch settles d STOPPED and stops its worker.
func (s *Service) stopDispatch(ctx context.Context, c *caller, d *avenv1.Dispatch) (*avenv1.Dispatch, error) {
	d, _, err := s.settle(ctx, d.GetId(), avenv1.DispatchStatus_DISPATCH_STATUS_STOPPED, "Stopped by "+c.party(), "")
	if err != nil {
		return nil, err
	}
	a, err := s.ag.Get(ctx, d.GetWorkerAgentId())
	if err != nil {
		return d, err
	}
	return d, s.endAgent(c, a)
}

// closeOnExit: a terminal the caller closes or stops on purpose goes away
// once it has exited, whatever its exit code (ended_by CLOSED), --keep or
// not. A process that ends on its own keeps its exit bar, and an agent
// another agent stopped keeps its tab (endAgent).
func (s *Service) closeOnExit(ss *avenv1.Session) {
	_ = s.terms.CloseWhenExited(ss.GetId())
}

// afterReply runs end now, or, when it ends the caller's own terminal,
// after SelfCloseDelay: the reply has to reach the `aven` process inside
// that terminal before its PTY goes.
func (s *Service) afterReply(self bool, end func(context.Context) error) error {
	if !self {
		return end(context.Background())
	}
	time.AfterFunc(s.opts.SelfCloseDelay, func() {
		if err := end(context.Background()); err != nil {
			s.opts.Log.Warn("orchestration: closing the caller's own terminal", "err", err)
		}
	})
	return nil
}

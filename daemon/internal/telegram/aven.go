package telegram

import (
	"context"
	"fmt"
	"path/filepath"
	"sort"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/assistant"
)

// The bridge's calls into Aven, all through the daemon's handlers as the
// Telegram origin. These are the only calls it makes (docs/specs/
// telegram.md §7), plus the assistant's send in ask.go.

func (s *Service) do(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	if s.call == nil {
		return nil, fmt.Errorf("telegram: not registered")
	}
	return s.call.CallAs(ctx, Origin, f)
}

func (s *Service) listAgents(ctx context.Context) ([]*avenv1.Agent, error) {
	f, err := s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgents{ListAgents: &avenv1.ListAgentsRequest{}}})
	if err != nil {
		return nil, err
	}
	return f.GetAgentList().GetAgents(), nil
}

func (s *Service) listProjects(ctx context.Context) ([]*avenv1.Project, error) {
	f, err := s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
	if err != nil {
		return nil, err
	}
	return f.GetProjectList().GetProjects(), nil
}

func (s *Service) listWorktrees(ctx context.Context, projectID string) ([]*avenv1.Worktree, error) {
	f, err := s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListWorktrees{ListWorktrees: &avenv1.ListWorktreesRequest{ProjectId: projectID}}})
	if err != nil {
		return nil, err
	}
	return f.GetWorktreeList().GetWorktrees(), nil
}

// readTail returns the session's last n lines as the user sees them (the
// rendered screen; stripped raw output from a daemon that cannot render),
// secrets scrubbed.
func (s *Service) readTail(ctx context.Context, sessionID string, n int) (string, error) {
	f, err := s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionTail{ReadSessionTail: &avenv1.ReadSessionTailRequest{
		SessionId: sessionID, MaxBytes: 256 << 10, Screen: true, ScrollbackLines: uint32(max(n, 0)),
	}}})
	if err != nil {
		return "", err
	}
	return scrub(tailLines(assistant.SessionText(f.GetSessionOutput()), n)), nil
}

func (s *Service) write(ctx context.Context, sessionID string, data []byte) error {
	_, err := s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteSession{WriteSession: &avenv1.WriteSessionRequest{SessionId: sessionID, Data: data}}})
	return err
}

// typeText types text into the session, and Enter when enter is set. The
// daemon that owns the terminal writes the Enter on its own after a pause
// (sessions.Manager.Submit): agent TUIs fold a CR that arrives with the
// text into a paste.
func (s *Service) typeText(ctx context.Context, sessionID, text string, enter bool) error {
	if !enter {
		if text == "" {
			return nil
		}
		return s.write(ctx, sessionID, []byte(text))
	}
	_, err := s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteSession{WriteSession: &avenv1.WriteSessionRequest{
		SessionId: sessionID, Data: []byte(text + "\r"), Submit: true,
	}}})
	return err
}

func (s *Service) stopAgent(ctx context.Context, id string) error {
	_, err := s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: id}}})
	if err == nil {
		s.record(ctx, avenv1.InteractionVerb_INTERACTION_VERB_STOPPED, "", id)
	}
	return err
}

// record notes what the paired user did to a session or agent through the
// bridge, for the project graph. Never the text.
func (s *Service) record(ctx context.Context, verb avenv1.InteractionVerb, sessionID, agentID string) {
	s.opts.Interactions.Record(ctx, &avenv1.Interaction{
		Source: avenv1.InteractionSource_INTERACTION_SOURCE_TELEGRAM, Verb: verb, TargetSessionId: sessionID, TargetAgentId: agentID,
	})
}

// newWorktreeAgent makes a worktree and starts Claude Code in it.
func (s *Service) newWorktreeAgent(ctx context.Context, projectID, name, prompt string) (*avenv1.Worktree, *avenv1.Agent, error) {
	f, err := s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateWorktree{CreateWorktree: &avenv1.CreateWorktreeRequest{ProjectId: projectID, Name: name, Branch: name}}})
	if err != nil {
		return nil, nil, err
	}
	wt := f.GetWorktree()
	f, err = s.do(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{WorktreeId: wt.GetId(), Kind: "claude-code", Prompt: prompt, Cols: 120, Rows: 40}}})
	if err != nil {
		return wt, nil, err
	}
	s.record(ctx, avenv1.InteractionVerb_INTERACTION_VERB_OPENED, f.GetAgent().GetSessionId(), f.GetAgent().GetId())
	return wt, f.GetAgent(), nil
}

// ---- names

// world is a snapshot of projects, worktrees and agents for naming.
type world struct {
	projects  []*avenv1.Project
	worktrees map[string]*avenv1.Worktree
	agents    []*avenv1.Agent
}

func (s *Service) world(ctx context.Context) (*world, error) {
	ps, err := s.listProjects(ctx)
	if err != nil {
		return nil, err
	}
	wts, err := s.listWorktrees(ctx, "")
	if err != nil {
		return nil, err
	}
	as, err := s.listAgents(ctx)
	if err != nil {
		return nil, err
	}
	w := &world{projects: ps, worktrees: map[string]*avenv1.Worktree{}, agents: as}
	for _, wt := range wts {
		w.worktrees[wt.GetId()] = wt
	}
	return w, nil
}

func (w *world) project(id string) *avenv1.Project {
	for _, p := range w.projects {
		if p.GetId() == id {
			return p
		}
	}
	return nil
}

// findProject matches an id or a name (case ignored).
func (w *world) findProject(sel string) *avenv1.Project {
	for _, p := range w.projects {
		if p.GetId() == sel {
			return p
		}
	}
	for _, p := range w.projects {
		if strings.EqualFold(p.GetName(), sel) {
			return p
		}
	}
	return nil
}

// agentProject is the project of the agent's worktree, or nil.
func (w *world) agentProject(a *avenv1.Agent) *avenv1.Project {
	if wt := w.worktrees[a.GetWorktreeId()]; wt != nil {
		return w.project(wt.GetProjectId())
	}
	return nil
}

func worktreeLabel(wt *avenv1.Worktree) string {
	if wt == nil {
		return ""
	}
	if b := wt.GetBranch(); b != "" {
		return b
	}
	return filepath.Base(wt.GetPath())
}

// machineWidePlace names where an agent with no worktree runs: "bot" for one
// started from a template (the app lists it under Bots), else other.
func machineWidePlace(a *avenv1.Agent, other string) string {
	if a.GetInstant() && a.GetProfile() != "" {
		return "bot"
	}
	return other
}

func agentName(a *avenv1.Agent) string {
	if p := a.GetProfile(); p != "" {
		return p
	}
	return a.GetKind()
}

// shortID is the end of an agent's id, enough to name it in commands.
func shortID(id string) string {
	_, rest, ok := strings.Cut(id, "_")
	if !ok {
		rest = id
	}
	if len(rest) > 5 {
		rest = rest[len(rest)-5:]
	}
	return rest
}

func live(a *avenv1.Agent) bool {
	switch a.GetStatus() {
	case avenv1.AgentStatus_AGENT_STATUS_DONE, avenv1.AgentStatus_AGENT_STATUS_ERROR:
		return false
	}
	return true
}

// findAgent names one agent by its id, the end of its id, its worktree, or
// its profile or kind; live agents first. An ambiguous name lists the
// candidates in the error.
func (w *world) findAgent(sel, projectID string) (*avenv1.Agent, error) {
	sel = strings.TrimSpace(sel)
	if sel == "" {
		return nil, fmt.Errorf("name an agent: its id (see /agents), its worktree, or its profile")
	}
	in := func(a *avenv1.Agent) bool {
		if projectID == "" {
			return true
		}
		p := w.agentProject(a)
		return p != nil && p.GetId() == projectID
	}
	tests := []func(a *avenv1.Agent) bool{
		func(a *avenv1.Agent) bool { return a.GetId() == sel },
		func(a *avenv1.Agent) bool { return len(sel) >= 4 && strings.HasSuffix(a.GetId(), strings.ToLower(sel)) },
		func(a *avenv1.Agent) bool {
			wt := w.worktrees[a.GetWorktreeId()]
			return wt != nil && (strings.EqualFold(worktreeLabel(wt), sel) || strings.EqualFold(filepath.Base(wt.GetPath()), sel))
		},
		func(a *avenv1.Agent) bool {
			return strings.EqualFold(agentName(a), sel) || strings.EqualFold(a.GetKind(), sel)
		},
	}
	for _, t := range tests {
		for _, scope := range []func(*avenv1.Agent) bool{func(a *avenv1.Agent) bool { return in(a) && live(a) }, in} {
			var hits []*avenv1.Agent
			for _, a := range w.agents {
				if scope(a) && t(a) {
					hits = append(hits, a)
				}
			}
			if len(hits) == 1 {
				return hits[0], nil
			}
			if len(hits) > 1 {
				var names []string
				for _, a := range hits {
					names = append(names, shortID(a.GetId())+" ("+agentName(a)+" on "+worktreeLabel(w.worktrees[a.GetWorktreeId()])+")")
				}
				sort.Strings(names)
				return nil, fmt.Errorf("%q matches %d agents: %s. Use the id", sel, len(hits), strings.Join(names, ", "))
			}
		}
	}
	return nil, fmt.Errorf("no agent %q here; /agents lists them", sel)
}

func stateWord(st avenv1.AgentStatus) string {
	switch st {
	case avenv1.AgentStatus_AGENT_STATUS_STARTING:
		return "starting"
	case avenv1.AgentStatus_AGENT_STATUS_WORKING:
		return "working"
	case avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT:
		return "needs input"
	case avenv1.AgentStatus_AGENT_STATUS_IDLE:
		return "idle"
	case avenv1.AgentStatus_AGENT_STATUS_DONE:
		return "done"
	case avenv1.AgentStatus_AGENT_STATUS_ERROR:
		return "error"
	}
	return "unknown"
}

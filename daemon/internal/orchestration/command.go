package orchestration

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/board"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/stats"
)

// caller is who runs a command, resolved against the daemon's state.
type caller struct {
	sessionID string
	agentID   string
	// worktreeID of the caller's terminal; empty for instant terminals.
	worktreeID string
	// user: the person, through `aven` run outside an Aven terminal. No
	// session, agent or worktree.
	user bool
}

// party is the address messages to this caller use: its agent when it is
// one (stable across restarts), else its session. Empty for the user,
// whose messages are marked to_user instead.
func (c *caller) party() string {
	if c.agentID != "" {
		return c.agentID
	}
	return c.sessionID
}

// errUserNeedsTerminal: what the user caller may not do from outside a
// terminal (docs/agent-cli.md, Outside an Aven terminal).
var errUserNeedsTerminal = rpc.PermissionDenied("outside an Aven terminal aven may only send, reply, check and list orchestration messages, use the board and read; run this inside an Aven terminal, or use the app")

// resolveCaller checks who the CLI says runs the command. A terminal or
// agent identity is believed only with that terminal's AVEN_SESSION_TOKEN;
// a wrong or missing token is refused, never taken for the user. Terminals
// handed over from a daemon before tokens have none (legacy): for them the
// claim is believed as before, until they end.
func (s *Service) resolveCaller(ctx context.Context, in *avenv1.AgentCaller) (*caller, error) {
	sid, aid, token := in.GetSessionId(), in.GetAgentId(), in.GetSessionToken()
	if in.GetUser() {
		if sid != "" || aid != "" || token != "" {
			return nil, rpc.InvalidArgument("a user caller names no terminal, agent or token")
		}
		// Paired devices have the app's own calls; the user caller is
		// the CLI on this machine.
		if !rpc.IsLocal(ctx) {
			return nil, rpc.PermissionDenied("the user caller is local only")
		}
		return &caller{user: true}, nil
	}
	if sid == "" && aid == "" {
		return nil, rpc.InvalidArgument("run aven inside an Aven terminal (AVEN_SESSION_ID is not set), or update aven: outside a terminal it acts as the user")
	}
	c := &caller{sessionID: sid, agentID: aid}
	if c.sessionID == "" {
		// An agent claim alone: its terminal holds the token.
		a, err := s.ag.Get(ctx, c.agentID)
		if err != nil {
			return nil, err
		}
		if a.GetSessionId() == "" {
			return nil, rpc.PermissionDenied("agent %s has no terminal to vouch for it", c.agentID)
		}
		c.sessionID = a.GetSessionId()
	}
	if _, err := s.terms.Authenticate(c.sessionID, token); err != nil {
		if errors.Is(err, sessions.ErrBadToken) || errors.Is(err, sessions.ErrNotFound) || isNotFound(err) {
			return nil, rpc.PermissionDenied("not believed to be terminal %s: AVEN_SESSION_TOKEN is missing or does not match it. Run aven from that terminal, or unset AVEN_SESSION_ID and AVEN_AGENT_ID to act as the user", c.sessionID)
		}
		return nil, err
	}
	sess, err := s.terms.Get(c.sessionID)
	if err != nil {
		return nil, err
	}
	c.worktreeID = sess.GetWorktreeId()
	switch {
	case c.agentID == "":
		c.agentID = sess.GetAgentId()
	case sess.GetAgentId() != c.agentID:
		// The terminal says who runs in it; a caller claiming another
		// agent there is not believed.
		return nil, rpc.InvalidArgument("AVEN_AGENT_ID %s does not match the agent of terminal %s", c.agentID, c.sessionID)
	}
	if c.agentID != "" {
		a, err := s.ag.Get(ctx, c.agentID)
		if err != nil {
			return nil, err
		}
		c.worktreeID = a.GetWorktreeId()
	}
	return c, nil
}

func isNotFound(err error) bool {
	var re *rpc.Error
	return errors.As(err, &re) && re.Code == avenv1.ErrorCode_ERROR_CODE_NOT_FOUND
}

// Command runs one agent command.
func (s *Service) Command(ctx context.Context, req *avenv1.AgentCommandRequest) (*avenv1.ServerFrame, error) {
	c, err := s.resolveCaller(ctx, req.GetCaller())
	if err != nil {
		return nil, err
	}
	name, target := describe(req)
	f, err := s.command(ctx, c, req)
	s.logAction(ctx, c, name, target, err)
	if err == nil {
		s.opts.Interactions.Record(ctx, s.interaction(ctx, c, req, f))
	}
	return f, err
}

// interaction is what a successful command did to another terminal, agent
// or dispatch, for the project graph; nil for commands that act on none
// (lists, checks, worktrees) or only on the caller itself.
func (s *Service) interaction(ctx context.Context, c *caller, req *avenv1.AgentCommandRequest, f *avenv1.ServerFrame) *avenv1.Interaction {
	it := &avenv1.Interaction{
		Source: avenv1.InteractionSource_INTERACTION_SOURCE_AGENT, CallerSessionId: c.sessionID, CallerAgentId: c.agentID, CallerWorktreeId: c.worktreeID,
	}
	if c.user {
		it.Source = avenv1.InteractionSource_INTERACTION_SOURCE_USER
	}
	switch cmd := req.GetCommand().(type) {
	case *avenv1.AgentCommandRequest_OpenTerminal:
		it.Verb, it.TargetSessionId, it.Preview = avenv1.InteractionVerb_INTERACTION_VERB_OPENED, f.GetSession().GetId(), f.GetSession().GetTitle()
	case *avenv1.AgentCommandRequest_StartAgent:
		it.Verb, it.TargetAgentId, it.TargetSessionId = avenv1.InteractionVerb_INTERACTION_VERB_OPENED, f.GetAgent().GetId(), f.GetAgent().GetSessionId()
	case *avenv1.AgentCommandRequest_WorkerStart:
		d := f.GetDispatch()
		it.Verb, it.TargetDispatchId, it.TargetAgentId, it.TargetWorktreeId, it.Preview = avenv1.InteractionVerb_INTERACTION_VERB_OPENED, d.GetId(), d.GetWorkerAgentId(), d.GetWorktreeId(), d.GetTaskTitle()
		if a, err := s.ag.Get(ctx, d.GetWorkerAgentId()); err == nil {
			it.TargetSessionId = a.GetSessionId()
		}
	case *avenv1.AgentCommandRequest_TerminalSend:
		// Never the typed text: it may hold anything.
		it.Verb = avenv1.InteractionVerb_INTERACTION_VERB_TYPED
		it.TargetSessionId, it.TargetAgentId = targetOf(cmd.TerminalSend.GetSessionId(), c)
	case *avenv1.AgentCommandRequest_KillSession:
		it.Verb = avenv1.InteractionVerb_INTERACTION_VERB_CLOSED
		it.TargetSessionId, it.TargetAgentId = targetOf(cmd.KillSession.GetSessionId(), c)
	case *avenv1.AgentCommandRequest_StopAgent:
		it.Verb = avenv1.InteractionVerb_INTERACTION_VERB_STOPPED
		it.TargetSessionId, it.TargetAgentId = targetOf(cmd.StopAgent.GetAgentId(), c)
	case *avenv1.AgentCommandRequest_StopDispatch:
		d := f.GetDispatch()
		it.Verb, it.TargetDispatchId, it.TargetAgentId, it.TargetWorktreeId, it.Preview = avenv1.InteractionVerb_INTERACTION_VERB_STOPPED, d.GetId(), d.GetWorkerAgentId(), d.GetWorktreeId(), d.GetTaskTitle()
	case *avenv1.AgentCommandRequest_SendMessage:
		m := f.GetOrchestrationMessage()
		it.Verb, it.MessageType, it.MessageId, it.Preview = avenv1.InteractionVerb_INTERACTION_VERB_MESSAGED, m.GetType(), m.GetId(), m.GetSubject()
		it.TargetAgentId, it.TargetSessionId, it.TargetDispatchId = m.GetToAgentId(), m.GetToSessionId(), m.GetDispatchId()
	default:
		return nil
	}
	if it.GetTargetSessionId() == "" && it.GetTargetAgentId() == "" && it.GetTargetDispatchId() == "" {
		return nil
	}
	// The caller acting on itself (aven terminal close current) is not an
	// edge between two nodes.
	if (it.GetTargetSessionId() != "" && it.GetTargetSessionId() == c.sessionID) || (it.GetTargetAgentId() != "" && it.GetTargetAgentId() == c.agentID) {
		return nil
	}
	return it
}

// targetOf reads a session selector as the CLI gave it (a session id, an
// agent id, or empty/"current" for the caller) without failing: the
// command already resolved it, and the target may be gone by now.
func targetOf(sel string, c *caller) (sessionID, agentID string) {
	switch {
	case sel == "" || sel == "current":
		return c.sessionID, c.agentID
	case strings.HasPrefix(sel, "agt_"):
		return "", sel
	}
	return sel, ""
}

func describe(req *avenv1.AgentCommandRequest) (name, target string) {
	switch cmd := req.GetCommand().(type) {
	case *avenv1.AgentCommandRequest_AddProject:
		return "add_project", cmd.AddProject.GetPath()
	case *avenv1.AgentCommandRequest_CreateWorktree:
		return "create_worktree", cmd.CreateWorktree.GetProjectId() + "/" + cmd.CreateWorktree.GetName()
	case *avenv1.AgentCommandRequest_RemoveWorktree:
		return "remove_worktree", cmd.RemoveWorktree.GetWorktreeId()
	case *avenv1.AgentCommandRequest_StartAgent:
		return "start_agent", cmd.StartAgent.GetWorktreeId()
	case *avenv1.AgentCommandRequest_StopAgent:
		return "stop_agent", cmd.StopAgent.GetAgentId()
	case *avenv1.AgentCommandRequest_TerminalSend:
		return "terminal_send", cmd.TerminalSend.GetSessionId()
	case *avenv1.AgentCommandRequest_KillSession:
		return "kill_session", cmd.KillSession.GetSessionId()
	case *avenv1.AgentCommandRequest_OpenTerminal:
		return "open_terminal", cmd.OpenTerminal.GetWorktreeId()
	case *avenv1.AgentCommandRequest_WorkerStart:
		return "worker_start", cmd.WorkerStart.GetTaskTitle()
	case *avenv1.AgentCommandRequest_SendMessage:
		return "send_message", cmd.SendMessage.GetType().String() + " " + cmd.SendMessage.GetTo()
	case *avenv1.AgentCommandRequest_CheckMessages:
		return "check_messages", ""
	case *avenv1.AgentCommandRequest_ListDispatches:
		return "list_dispatches", ""
	case *avenv1.AgentCommandRequest_StopDispatch:
		return "stop_dispatch", cmd.StopDispatch.GetDispatchId()
	case *avenv1.AgentCommandRequest_AddBoardItem:
		return "add_board_item", cmd.AddBoardItem.GetTitle()
	case *avenv1.AgentCommandRequest_CloseBoardItem:
		return "close_board_item", cmd.CloseBoardItem.GetItemId()
	case *avenv1.AgentCommandRequest_AnswerBoardItem:
		return "answer_board_item", cmd.AnswerBoardItem.GetItemId()
	case *avenv1.AgentCommandRequest_DismissBoardItem:
		return "dismiss_board_item", cmd.DismissBoardItem.GetItemId()
	}
	return "unknown", ""
}

func (s *Service) command(ctx context.Context, c *caller, req *avenv1.AgentCommandRequest) (*avenv1.ServerFrame, error) {
	switch cmd := req.GetCommand().(type) {
	case *avenv1.AgentCommandRequest_SendMessage:
		m, err := s.Send(ctx, c, cmd.SendMessage)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_OrchestrationMessage{OrchestrationMessage: m}}, nil
	case *avenv1.AgentCommandRequest_CheckMessages:
		list, err := s.Check(ctx, c, cmd.CheckMessages)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_OrchestrationMessageList{OrchestrationMessageList: &avenv1.OrchestrationMessageList{Messages: list}}}, nil
	case *avenv1.AgentCommandRequest_ListDispatches:
		who := c.party()
		if cmd.ListDispatches.GetAll() {
			who = ""
		} else if cmd.ListDispatches.GetCoordinator() != "" {
			who = cmd.ListDispatches.GetCoordinator()
		}
		list, err := s.ListDispatches(ctx, who)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_DispatchList{DispatchList: &avenv1.DispatchList{Dispatches: list}}}, nil
	case nil:
		return nil, rpc.InvalidArgument("agent_command needs a command")
	}
	if c.user {
		// The board is the user's own.
		if f, ok, err := s.boardCommand(ctx, c, req); ok {
			return f, err
		}
		return nil, errUserNeedsTerminal
	}

	// Everything below changes something: the machine's switch decides.
	st, err := s.Settings(ctx)
	if err != nil {
		return nil, err
	}
	if !st.GetAllowAgentActions() {
		where := "this computer"
		if s.opts.Remote {
			where = "this remote machine"
		}
		return nil, rpc.FailedPrecondition("agents may not change anything in Aven on %s: turn on \"Let agents start worktrees and agents\" in Settings › Agents", where)
	}
	if f, ok, err := s.boardCommand(ctx, c, req); ok {
		return f, err
	}

	switch cmd := req.GetCommand().(type) {
	case *avenv1.AgentCommandRequest_AddProject:
		r := cmd.AddProject
		if r.GetInitGit() {
			return nil, rpc.InvalidArgument("aven project add takes an existing git repository; make a new one in Aven")
		}
		p, err := s.proj.AddProject(ctx, &avenv1.AddProjectRequest{Path: r.GetPath(), Name: r.GetName()})
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Project{Project: p}}, nil

	case *avenv1.AgentCommandRequest_CreateWorktree:
		r := cmd.CreateWorktree
		pid, err := s.resolveProject(ctx, c, r.GetProjectId())
		if err != nil {
			return nil, err
		}
		if r.GetName() == "" {
			return nil, rpc.InvalidArgument("a new worktree needs a name")
		}
		wt, err := s.proj.CreateWorktree(ctx, &avenv1.CreateWorktreeRequest{
			ProjectId: pid, Name: r.GetName(), Branch: r.GetBranch(), BaseRef: r.GetBaseRef(), RunSetup: r.GetRunSetup(),
		})
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Worktree{Worktree: wt}}, nil

	case *avenv1.AgentCommandRequest_RemoveWorktree:
		return nil, s.removeWorktree(ctx, c, cmd.RemoveWorktree)

	case *avenv1.AgentCommandRequest_StartAgent:
		r := cmd.StartAgent
		// What an agent runs unattended is the user's choice (the machine's
		// Settings › Agents and its profiles), never the calling agent's.
		if len(r.GetArgv()) > 0 || r.SkipPermissions != nil || r.GetInstant() || r.GetCwd() != "" {
			return nil, rpc.InvalidArgument("aven agent start takes a worktree, a kind or profile and a prompt; arguments, permission prompts and instant agents are set in Aven")
		}
		wt, err := s.resolveWorktree(ctx, c, r.GetWorktreeId())
		if err != nil {
			return nil, err
		}
		s.startMu.Lock()
		defer s.startMu.Unlock()
		if _, err := s.checkStart(ctx, c, st); err != nil {
			return nil, err
		}
		a, err := s.ag.Start(ctx, &avenv1.StartAgentRequest{
			WorktreeId: wt.GetId(), Kind: r.GetKind(), Profile: r.GetProfile(), Prompt: r.GetPrompt(),
			Cols: r.GetCols(), Rows: r.GetRows(), ParentAgentId: c.agentID, ParentSessionId: c.sessionID, Keep: r.GetKeep(),
		})
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Agent{Agent: a}}, nil

	case *avenv1.AgentCommandRequest_StopAgent:
		id := cmd.StopAgent.GetAgentId()
		if strings.TrimSpace(id) == "" {
			return nil, errNoAgentNamed
		}
		if id == "current" {
			if c.agentID == "" {
				return nil, rpc.InvalidArgument("this terminal runs no agent Aven started: name the agent, or close the terminal with aven terminal close current")
			}
			id = c.agentID
		}
		a, err := s.ag.Get(ctx, id)
		if err != nil {
			return nil, err
		}
		if !s.owns(ctx, c, "", id) {
			return nil, errAgentNotYours
		}
		return nil, s.stopAgent(ctx, c, a)

	case *avenv1.AgentCommandRequest_OpenTerminal:
		sess, err := s.openTerminal(ctx, c, cmd.OpenTerminal, st)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Session{Session: sess}}, nil

	case *avenv1.AgentCommandRequest_TerminalSend:
		r := cmd.TerminalSend
		id, err := s.resolveSession(ctx, c, r.GetSessionId())
		if err != nil {
			return nil, err
		}
		return nil, s.typeText(id, r.GetText(), r.GetEnter())

	case *avenv1.AgentCommandRequest_KillSession:
		id, err := s.resolveSession(ctx, c, cmd.KillSession.GetSessionId())
		if err != nil {
			return nil, err
		}
		if !s.owns(ctx, c, id, "") {
			return nil, errTerminalNotYours
		}
		return nil, s.closeSession(ctx, c, id)

	case *avenv1.AgentCommandRequest_WorkerStart:
		d, err := s.WorkerStart(ctx, c, cmd.WorkerStart, st)
		if err != nil {
			return nil, err
		}
		return dispatchFrame(d), nil

	case *avenv1.AgentCommandRequest_StopDispatch:
		d, err := s.dispatch(ctx, cmd.StopDispatch.GetDispatchId())
		if err != nil {
			return nil, err
		}
		if !coordinatorOf(d).is(c) && !s.owns(ctx, c, "", d.GetWorkerAgentId()) {
			return nil, rpc.PermissionDenied("dispatch %s was not started by you; stop it in Aven", d.GetId())
		}
		if d, err = s.stopDispatch(ctx, c, d); err != nil {
			return nil, err
		}
		return dispatchFrame(d), nil
	}
	return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, "unknown agent command")
}

// boardCommand runs a command on the user's board; ok is false for any
// other command.
func (s *Service) boardCommand(ctx context.Context, c *caller, req *avenv1.AgentCommandRequest) (f *avenv1.ServerFrame, ok bool, err error) {
	switch req.GetCommand().(type) {
	case *avenv1.AgentCommandRequest_AddBoardItem, *avenv1.AgentCommandRequest_CloseBoardItem, *avenv1.AgentCommandRequest_AnswerBoardItem,
		*avenv1.AgentCommandRequest_DismissBoardItem:
	default:
		return nil, false, nil
	}
	if s.opts.Board == nil {
		return nil, true, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, "this daemon has no board")
	}
	who := board.Caller{AgentID: c.agentID, SessionID: c.sessionID, WorktreeID: c.worktreeID}
	if !c.user {
		who.Owns = func(sessionID, agentID string) bool { return s.owns(ctx, c, sessionID, agentID) }
	}
	var it *avenv1.BoardItem
	switch cmd := req.GetCommand().(type) {
	case *avenv1.AgentCommandRequest_AddBoardItem:
		r := proto.Clone(cmd.AddBoardItem).(*avenv1.AddBoardItemRequest)
		// A terminal in no worktree (and the user outside one) has no project
		// to default to: the item belongs to none.
		if r.GetNoProject() || (r.GetProjectId() == "" && c.worktreeID == "") {
			r.ProjectId = ""
		} else if r.ProjectId, err = s.resolveProject(ctx, c, r.GetProjectId()); err != nil {
			return nil, true, err
		}
		it, err = s.opts.Board.Add(ctx, who, r)
	case *avenv1.AgentCommandRequest_CloseBoardItem:
		it, err = s.opts.Board.Close(ctx, who, cmd.CloseBoardItem)
	case *avenv1.AgentCommandRequest_AnswerBoardItem:
		it, err = s.opts.Board.Answer(ctx, who, cmd.AnswerBoardItem)
	case *avenv1.AgentCommandRequest_DismissBoardItem:
		it, err = s.opts.Board.Dismiss(ctx, who, cmd.DismissBoardItem.GetItemId())
	}
	if err != nil {
		return nil, true, err
	}
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_BoardItem{BoardItem: it}}, true, nil
}

// openTerminal starts a shell in a worktree for an agent (`aven terminal
// open`), with the caller's terminal as its parent, and types the command
// into it when one is given.
func (s *Service) openTerminal(ctx context.Context, c *caller, r *avenv1.OpenTerminal, st *avenv1.OrchestrationSettings) (*avenv1.Session, error) {
	wt, err := s.resolveWorktree(ctx, c, r.GetWorktreeId())
	if err != nil {
		return nil, err
	}
	cwd, err := insideWorktree(wt.GetPath(), r.GetCwd())
	if err != nil {
		return nil, err
	}
	if strings.ContainsAny(r.GetCommand(), "\r\n") {
		return nil, rpc.InvalidArgument("--cmd is one line; put several commands in a script")
	}
	if len(r.GetTitle()) > 200 {
		return nil, rpc.InvalidArgument("--title is longer than 200 bytes")
	}
	s.startMu.Lock()
	defer s.startMu.Unlock()
	if err := s.checkMemory(st, "a terminal"); err != nil {
		return nil, err
	}
	if c.sessionID != "" {
		n := 0
		for _, ss := range s.terms.List("") {
			if ss.GetParentSessionId() == c.sessionID && ss.GetAgentId() == "" && ss.GetState() != avenv1.SessionState_SESSION_STATE_EXITED {
				n++
			}
		}
		if n >= MaxOpenTerminals {
			return nil, rpc.FailedPrecondition("not opening a terminal: this terminal already has %d open (at most %d); close one with aven terminal close", n, MaxOpenTerminals)
		}
	}
	sess, err := s.terms.Create(ctx, sessions.CreateOptions{
		WorktreeID: wt.GetId(), Cwd: cwd, Cols: clampSize(r.GetCols()), Rows: clampSize(r.GetRows()),
		Title: r.GetTitle(), ParentSessionID: c.sessionID, AutoClose: !r.GetKeep(), Log: true,
	})
	if err != nil {
		return nil, err
	}
	if cmd := r.GetCommand(); cmd != "" {
		// The PTY holds the line until the shell reads it.
		if err := s.terms.Submit(sess.GetId(), []byte(cmd)); err != nil {
			return nil, err
		}
	}
	return sess, nil
}

// insideWorktree resolves --cwd against the worktree root (relative paths
// are inside it) and refuses a directory outside it, symlinks followed.
// Empty stays empty: the worktree root.
func insideWorktree(root, dir string) (string, error) {
	if dir == "" {
		return "", nil
	}
	if !filepath.IsAbs(dir) {
		dir = filepath.Join(root, dir)
	}
	dir = filepath.Clean(dir)
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		realRoot = filepath.Clean(root)
	}
	real, err := filepath.EvalSymlinks(dir)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return "", rpc.InvalidArgument("--cwd %s does not exist", dir)
		}
		return "", rpc.InvalidArgument("--cwd %s: %v", dir, err)
	}
	if real != realRoot && !strings.HasPrefix(real, realRoot+string(filepath.Separator)) {
		return "", rpc.InvalidArgument("--cwd %s is outside the worktree %s", dir, root)
	}
	if fi, err := os.Stat(real); err != nil || !fi.IsDir() {
		return "", rpc.InvalidArgument("--cwd %s is not a directory", dir)
	}
	return dir, nil
}

// clampSize keeps a terminal size from the CLI in range; 0 is the default.
func clampSize(v uint32) uint16 {
	if v > 1000 {
		return 1000
	}
	return uint16(v)
}

func (s *Service) removeWorktree(ctx context.Context, c *caller, r *avenv1.AgentRemoveWorktree) error {
	if r.GetWorktreeId() == "" || r.GetWorktreeId() == "current" {
		return rpc.InvalidArgument("name the worktree to remove; an agent cannot remove its own")
	}
	wt, err := s.resolveWorktree(ctx, c, r.GetWorktreeId())
	if err != nil {
		return err
	}
	if wt.GetId() == c.worktreeID {
		return rpc.InvalidArgument("%s is the caller's own worktree; an agent cannot remove it", wt.GetPath())
	}
	if wt.GetIsMain() {
		return rpc.InvalidArgument("%s is a project's main checkout and cannot be removed", wt.GetPath())
	}
	if d, err := s.dispatchOfWorker(ctx, c.agentID); err == nil && s.worktreeOfParty(ctx, coordinatorOf(d)) == wt.GetId() {
		return rpc.InvalidArgument("%s is the caller's coordinator's worktree; an agent cannot remove it", wt.GetPath())
	}
	// Even with --force: what runs there is the user's to close, in Aven.
	open := 0
	for _, ss := range s.terms.List(wt.GetId()) {
		if ss.GetState() != avenv1.SessionState_SESSION_STATE_EXITED {
			open++
		}
	}
	if open > 0 {
		return rpc.FailedPrecondition("worktree %s has %d open terminal(s); close them in Aven to remove it", wt.GetPath(), open)
	}
	agentsThere, err := s.ag.List(ctx, wt.GetId(), false)
	if err != nil {
		return err
	}
	for _, a := range agentsThere {
		if liveAgent(a) {
			return rpc.FailedPrecondition("agent %s is running in worktree %s; stop it in Aven to remove the worktree", a.GetId(), wt.GetPath())
		}
	}
	if !r.GetForce() {
		if wt.GetDirty() {
			return rpc.FailedPrecondition("worktree %s has uncommitted changes; pass --force to remove it anyway", wt.GetPath())
		}
		merged, base, err := s.proj.BranchMerged(ctx, wt.GetId())
		if err != nil {
			return err
		}
		if !merged {
			return rpc.FailedPrecondition("branch %s of %s has commits not in %s; pass --force to remove it anyway", wt.GetBranch(), wt.GetPath(), base)
		}
	}
	return s.proj.RemoveWorktree(ctx, &avenv1.RemoveWorktreeRequest{WorktreeId: wt.GetId(), Force: r.GetForce(), DeleteBranch: r.GetDeleteBranch()})
}

// worktreeOfParty is the worktree of an agent or session, or "".
func (s *Service) worktreeOfParty(ctx context.Context, r recipient) string {
	if r.agentID != "" {
		if a, err := s.ag.Get(ctx, r.agentID); err == nil {
			return a.GetWorktreeId()
		}
	}
	if r.sessionID != "" {
		if ss, err := s.terms.Get(r.sessionID); err == nil {
			return ss.GetWorktreeId()
		}
	}
	return ""
}

// typeText writes text, and Enter when enter is set: Submit writes the
// Enter on its own after a pause, since agent TUIs fold a CR that arrives
// with the text into a paste.
func (s *Service) typeText(sessionID, text string, enter bool) error {
	if enter {
		return s.terms.Submit(sessionID, []byte(text))
	}
	return s.terms.Write(sessionID, []byte(text))
}

// resolveProject: an id, name or path; empty is the caller's project.
func (s *Service) resolveProject(ctx context.Context, c *caller, sel string) (string, error) {
	if sel == "" {
		if c.worktreeID == "" {
			return "", rpc.InvalidArgument("the caller's terminal has no worktree: pass --project")
		}
		wt, err := s.resolveWorktree(ctx, c, c.worktreeID)
		if err != nil {
			return "", err
		}
		return wt.GetProjectId(), nil
	}
	list, err := s.proj.ListProjects(ctx)
	if err != nil {
		return "", err
	}
	p, err := MatchProject(list, sel)
	if err != nil {
		return "", err
	}
	return p.GetId(), nil
}

// resolveWorktree: id, directory name, branch or path; empty or "current"
// is the caller's.
func (s *Service) resolveWorktree(ctx context.Context, c *caller, sel string) (*avenv1.Worktree, error) {
	if sel == "" || sel == "current" {
		if c.worktreeID == "" {
			return nil, rpc.InvalidArgument("the caller's terminal has no worktree: pass --worktree")
		}
		sel = c.worktreeID
	}
	list, err := s.proj.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{})
	if err != nil {
		return nil, err
	}
	return MatchWorktree(list, sel)
}

// Empty selectors are refused: only the literal "current" means the caller,
// so a script whose variable came out empty cannot close its own terminal.
var (
	errNoTerminalNamed = rpc.InvalidArgument("name a terminal: an id, an agent id, or current")
	errNoAgentNamed    = rpc.InvalidArgument("name an agent: an id, or current")
)

// resolveSession: a session id, an agent id (its terminal) or "current".
func (s *Service) resolveSession(ctx context.Context, c *caller, sel string) (string, error) {
	switch {
	case strings.TrimSpace(sel) == "":
		return "", errNoTerminalNamed
	case sel == "current":
		if c.sessionID == "" {
			return "", rpc.InvalidArgument("no terminal named")
		}
		return c.sessionID, nil
	case strings.HasPrefix(sel, "agt_"):
		a, err := s.ag.Get(ctx, sel)
		if err != nil {
			return "", err
		}
		if a.GetSessionId() == "" {
			return "", rpc.FailedPrecondition("agent %s has no terminal yet", sel)
		}
		return a.GetSessionId(), nil
	}
	if _, err := s.terms.Get(sel); err != nil {
		return "", err
	}
	return sel, nil
}

// MatchProject finds a project by id, name, or an absolute path in its main
// checkout (the deepest match).
func MatchProject(list []*avenv1.Project, sel string) (*avenv1.Project, error) {
	for _, p := range list {
		if p.GetId() == sel {
			return p, nil
		}
	}
	if filepath.IsAbs(sel) {
		var best *avenv1.Project
		clean := filepath.Clean(sel)
		for _, p := range list {
			dir := p.GetPath()
			if (clean == dir || strings.HasPrefix(clean, dir+string(filepath.Separator))) && (best == nil || len(dir) > len(best.GetPath())) {
				best = p
			}
		}
		if best != nil {
			return best, nil
		}
		return nil, rpc.NotFound("no project contains %s: add it with aven project add <path>", sel)
	}
	var found []*avenv1.Project
	for _, p := range list {
		if strings.EqualFold(p.GetName(), sel) {
			found = append(found, p)
		}
	}
	switch len(found) {
	case 1:
		return found[0], nil
	case 0:
		return nil, rpc.NotFound("no project %q (id, name or absolute path)", sel)
	}
	return nil, rpc.InvalidArgument("%d projects are named %q: use the id", len(found), sel)
}

// MatchWorktree finds a worktree by id, directory name, branch, or a path
// inside it (the deepest match).
func MatchWorktree(list []*avenv1.Worktree, sel string) (*avenv1.Worktree, error) {
	for _, wt := range list {
		if wt.GetId() == sel {
			return wt, nil
		}
	}
	if filepath.IsAbs(sel) {
		var best *avenv1.Worktree
		clean := filepath.Clean(sel)
		for _, wt := range list {
			p := wt.GetPath()
			if (clean == p || strings.HasPrefix(clean, p+string(filepath.Separator))) && (best == nil || len(p) > len(best.GetPath())) {
				best = wt
			}
		}
		if best != nil {
			return best, nil
		}
		return nil, rpc.NotFound("no worktree contains %s", sel)
	}
	var found []*avenv1.Worktree
	for _, wt := range list {
		if filepath.Base(wt.GetPath()) == sel || wt.GetBranch() == sel {
			found = append(found, wt)
		}
	}
	switch len(found) {
	case 1:
		return found[0], nil
	case 0:
		return nil, rpc.NotFound("no worktree %q (id, directory name, branch or path)", sel)
	}
	return nil, rpc.InvalidArgument("%d worktrees match %q: use the id", len(found), sel)
}

func (s *Service) freeMemory() (uint64, bool) {
	if s.opts.FreeMemory != nil {
		return s.opts.FreeMemory()
	}
	return stats.AvailableMemory()
}

// FormatGB prints bytes as "1.4 GB".
func FormatGB(b uint64) string { return fmt.Sprintf("%.1f GB", float64(b)/(1<<30)) }

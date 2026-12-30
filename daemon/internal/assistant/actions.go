package assistant

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Action tools (spec §3) never act. Each validates its arguments against
// live state (the worktree, profile, agent or machine exists), stores a
// pending action with the exact parameters and the machine, and tells the
// model it waits for the user. Run (resolve_assistant_action) executes the
// stored parameters through the same handler a client would call, as the
// client that clicked; the CLI is not involved again. This is the guard
// against instructions injected into tool results: whatever the model is
// made to propose, nothing changes without a click on a card that shows it.

const (
	maxInputTextChars = 10000
	maxTitleChars     = 256
	maxBodyChars      = 60000
	// actionTimeout bounds one action's handler (a worktree or PR creation
	// talks to git and GitHub).
	actionTimeout = 5 * time.Minute
)

// proposal is what an action tool validated: where it runs, the card's
// title, and the parameters that are stored and later executed.
type proposal struct {
	machine target
	title   string
	params  any
}

const proposedNote = "Nothing has run. The user sees a card with these exact parameters and decides with Run or Dismiss. Do not propose it again; tell the user in one line what you proposed."

// proposedOut is an action tool's result; ToolCall sends the action event.
type proposedOut struct {
	Status   string `json:"status"`
	ActionID string `json:"action_id"`
	Title    string `json:"title"`
	Machine  string `json:"machine"`
	Note     string `json:"note,omitempty"`

	action *avenv1.AssistantAction
}

// linkOut is open_in_app's result; ToolCall puts the link on the call.
type linkOut struct {
	Link  string `json:"link"`
	Label string `json:"label,omitempty"`
}

func actionTools() []*tool {
	return []*tool{
		{name: "create_worktree", description: "Propose creating a git worktree on a new branch in a project. Does not act: the user sees a card and runs or dismisses it.",
			props: withMachine(map[string]any{
				"project": str("Project name or id."),
				"branch":  str("New branch name."),
				"name":    str("Directory name under the worktree root; defaults to the branch."),
				"base":    str("Ref to branch from; defaults to the project's default branch."),
			}), required: []string{"project", "branch"}, run: propose("create_worktree", proposeCreateWorktree)},
		{name: "start_agent", description: "Propose starting an agent in a worktree, from a saved profile or an agent kind (claude-code, codex, gemini, or shell with a command). Does not act: the user sees a card and runs or dismisses it.",
			props: withMachine(map[string]any{
				"worktree": str("Worktree id, or branch name."),
				"profile":  str("Saved profile (bot template) name (list_profiles); wins over kind."),
				"kind":     str("Agent kind when no profile: claude-code, codex, gemini or shell."),
				"prompt":   str("First prompt for the agent; optional."),
				"command":  str("For kind shell: the command line to run, e.g. \"bash\" or \"npm test\"."),
			}), required: []string{"worktree"}, run: propose("start_agent", proposeStartAgent)},
		{name: "send_agent_input", description: "Propose typing text into an agent's terminal (then Enter, unless submit is false). Control characters other than tab and newline, and escape sequences, are removed: this types text, not keys. The card shows the full text and what was removed. Does not act: the user runs or dismisses it.",
			props: withMachine(map[string]any{
				"agent":  str("Agent id."),
				"text":   str(fmt.Sprintf("Text to type, at most %d characters.", maxInputTextChars)),
				"submit": map[string]any{"type": "boolean", "description": "Press Enter after the text (default true)."},
			}), required: []string{"agent", "text"}, run: propose("send_agent_input", proposeSendInput)},
		{name: "stop_agent", description: "Propose stopping an agent (its terminal is closed). Does not act: the user runs or dismisses it.",
			props: withMachine(map[string]any{"agent": str("Agent id.")}), required: []string{"agent"}, run: propose("stop_agent", proposeStopAgent)},
		{name: "restart_agent", description: "Propose starting an ended agent (done or error) again in its own worktree, with the same profile, arguments and permission mode; with resume, it continues its conversation (only agents list_agents marks resumable). Does not act: the user runs or dismisses it.",
			props: withMachine(map[string]any{
				"agent":  str("Agent id."),
				"resume": map[string]any{"type": "boolean", "description": "Continue the agent's conversation instead of starting a new one (default false)."},
			}), required: []string{"agent"}, run: propose("restart_agent", proposeRestartAgent)},
		{name: "create_pull_request", description: "Propose pushing a worktree's branch and opening a GitHub pull request for it. Does not act: the user runs or dismisses it.",
			props: withMachine(map[string]any{
				"worktree": str("Worktree id, or branch name."),
				"title":    str("Pull request title."),
				"body":     str("Pull request description in markdown; optional."),
				"draft":    map[string]any{"type": "boolean", "description": "Open as a draft."},
				"base":     str("Base branch; defaults to the project's default branch."),
			}), required: []string{"worktree", "title"}, run: propose("create_pull_request", proposeCreatePR)},
		{name: "start_port_forward", description: "Propose forwarding a port of a remote machine to this computer. Does not act: the user runs or dismisses it.",
			props: map[string]any{
				"machine": str("Remote machine name or id (not the host)."),
				"port":    num("Port on the remote machine, 1-65535."),
			}, required: []string{"machine", "port"}, run: propose("start_port_forward", proposeForward)},
		{name: "open_in_app", description: "A link the panel shows under your reply, to a place in Aven. target is aven://<kind>/<id> or <kind>:<id>, kind one of project, worktree (id or branch), agent, pr (worktree id or branch), note (vault path) or page (home, projects, agents (the Bots page), providers, profiles, knowledge, machines, files, settings). Changes nothing.",
			props: withMachine(map[string]any{
				"target": str("aven://<kind>/<id> or <kind>:<id>."),
				"label":  str("Button text; optional."),
			}), required: []string{"target"}, run: openInApp},
	}
}

// propose wraps an action tool's validation: store the action, answer
// "proposed; waiting for the user".
func propose(tool string, build func(ctx context.Context, e *toolEnv, args json.RawMessage) (*proposal, error)) func(context.Context, *toolEnv, json.RawMessage) (any, string, error) {
	return func(ctx context.Context, e *toolEnv, args json.RawMessage) (any, string, error) {
		p, err := build(ctx, e, args)
		if err != nil {
			return nil, "", err
		}
		a, err := e.s.storeAction(ctx, e.run, tool, p)
		if err != nil {
			return nil, "", err
		}
		return &proposedOut{
			Status: "proposed; waiting for the user", ActionID: a.Id, Title: a.Title, Machine: p.machine.label,
			Note:   proposedNote,
			action: a,
		}, "Proposed: " + a.Title, nil
	}
}

func (s *Service) storeAction(ctx context.Context, r *run, tool string, p *proposal) (*avenv1.AssistantAction, error) {
	b, err := json.Marshal(p.params)
	if err != nil {
		return nil, err
	}
	a := &avenv1.AssistantAction{
		Id: ids.New("act"), ThreadId: r.threadID, Seq: r.seq, Tool: tool, ParamsJson: string(b),
		Status:    avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_PENDING,
		MachineId: p.machine.id, MachineName: p.machine.label, Title: p.title, CreatedAtUnixMs: s.now(),
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO assistant_actions(id, thread_id, seq, tool, params_json, status, result_json, machine, machine_name, title, error, created)
		VALUES(?, ?, ?, ?, ?, 'pending', '', ?, ?, ?, '', ?)`,
		a.Id, a.ThreadId, a.Seq, a.Tool, a.ParamsJson, a.MachineId, a.MachineName, a.Title, a.CreatedAtUnixMs); err != nil {
		return nil, err
	}
	s.publishAction(a)
	return a, nil
}

func (s *Service) publishAction(a *avenv1.AssistantAction) {
	s.publish(&avenv1.Event{Kind: &avenv1.Event_AssistantActionUpserted{AssistantActionUpserted: a}})
}

// withProgress is a copy of a running action with how far it is.
func withProgress(a *avenv1.AssistantAction, p *avenv1.AssistantActionProgress) *avenv1.AssistantAction {
	c := proto.Clone(a).(*avenv1.AssistantAction)
	c.Progress = p
	return c
}

func (s *Service) action(ctx context.Context, id string) (*avenv1.AssistantAction, error) {
	if id == "" {
		return nil, rpc.InvalidArgument("action_id is required")
	}
	a, err := scanAction(s.db.QueryRowContext(ctx, `SELECT `+actionCols+` FROM assistant_actions WHERE id = ?`, id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, rpc.NotFound("assistant action %q not found", id)
	}
	return a, err
}

// claim moves a pending action to status; false when it was not pending.
func (s *Service) claim(ctx context.Context, id, status string) (bool, error) {
	res, err := s.db.ExecContext(ctx, `UPDATE assistant_actions SET status = ? WHERE id = ? AND status = 'pending'`, status, id)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n == 1, err
}

// Resolve runs (run) or dismisses a pending action and returns its state
// afterwards. An action that is not pending is returned as it is: a second
// click, or a click in another window, does nothing. Run executes the
// stored parameters with the caller's origin, so a paired device keeps its
// restrictions; the action then ends done or failed.
func (s *Service) Resolve(ctx context.Context, req *avenv1.ResolveAssistantActionRequest) (*avenv1.AssistantAction, error) {
	a, err := s.action(ctx, req.GetActionId())
	if err != nil {
		return nil, err
	}
	if a.Tool == "web_fetch" {
		return s.resolveFetch(ctx, a, req.GetRun(), req.GetAlwaysAllow())
	}
	if !req.GetRun() {
		ok, err := s.claim(ctx, a.Id, "dismissed")
		if err != nil {
			return nil, err
		}
		if a, err = s.action(ctx, a.Id); err != nil {
			return nil, err
		}
		if ok {
			s.publishAction(a)
		}
		return a, nil
	}
	ok, err := s.claim(ctx, a.Id, "running")
	if err != nil || !ok {
		if err != nil {
			return nil, err
		}
		return s.action(ctx, a.Id)
	}
	a.Status = avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_RUNNING
	s.publishAction(a)

	// The action finishes even if the client that clicked goes away.
	timeout := actionTimeout
	if a.Tool == "clone_project" {
		timeout = cloneActionTimeout
	}
	execCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), timeout)
	defer cancel()
	result, runErr := s.execute1(execCtx, rpc.OriginOf(ctx), a)
	status, errText := "done", ""
	if runErr != nil {
		status, errText, result = "failed", toolErrorText(runErr), ""
	}
	store := context.WithoutCancel(ctx)
	if _, err := s.db.ExecContext(store, `UPDATE assistant_actions SET status = ?, result_json = ?, error = ? WHERE id = ?`, status, result, errText, a.Id); err != nil {
		return nil, err
	}
	if a, err = s.action(store, a.Id); err != nil {
		return nil, err
	}
	s.publishAction(a)
	return a, nil
}

// execute1 runs one stored action through the normal handler: in-process
// on the host, or through the machine's link, and returns the result JSON.
func (s *Service) execute1(ctx context.Context, o rpc.Origin, a *avenv1.AssistantAction) (string, error) {
	if out, ok, err := themeResult(a); ok {
		return out, err
	}
	if out, ok, err := profileResult(a); ok {
		return out, err
	}
	if a.Tool == "clone_project" {
		return s.runClone(ctx, o, a)
	}
	if a.Tool == "run_command" {
		return s.runCommandAction(ctx, o, a)
	}
	f, machine, err := actionFrame(a)
	if err != nil {
		return "", err
	}
	var resp *avenv1.ServerFrame
	if machine == "" {
		if s.local == nil {
			return "", errors.New("assistant: service not registered")
		}
		resp, err = s.local.CallAs(ctx, o, f)
		if err == nil {
			s.record(ctx, actionInteraction(f, resp))
		}
	} else {
		resp, err = (&toolEnv{s: s}).call(ctx, machine, f)
	}
	if err != nil {
		return "", err
	}
	out := actionResult(a, resp)
	b, err := json.Marshal(out)
	return string(b), err
}

// ---- stored parameters ----

type worktreeParams struct {
	ProjectID string `json:"project_id"`
	Project   string `json:"project"`
	Branch    string `json:"branch"`
	Name      string `json:"name"`
	Base      string `json:"base"`
}

type agentParams struct {
	WorktreeID string   `json:"worktree_id"`
	Worktree   string   `json:"worktree"`
	Profile    string   `json:"profile,omitempty"`
	Kind       string   `json:"kind"`
	Prompt     string   `json:"prompt,omitempty"`
	Argv       []string `json:"argv,omitempty"`
	// What the card promised: sent as start_agent's skip_permissions so a
	// setting changed before Run does not change it. Unset (actions stored
	// before it, or a daemon without agent settings): the machine decides.
	SkipPermissions *bool `json:"skip_permissions,omitempty"`
}

type inputParams struct {
	AgentID   string `json:"agent_id"`
	Agent     string `json:"agent"`
	SessionID string `json:"session_id"`
	Text      string `json:"text"`
	Submit    bool   `json:"submit"`
	// What pasteSafe took out of the proposed text, shown on the card.
	Removed string `json:"removed,omitempty"`
}

type stopParams struct {
	AgentID string `json:"agent_id"`
	Agent   string `json:"agent"`
}

type restartParams struct {
	AgentID string `json:"agent_id"`
	Agent   string `json:"agent"`
	Resume  bool   `json:"resume"`
}

type prParams struct {
	WorktreeID string `json:"worktree_id"`
	Worktree   string `json:"worktree"`
	Title      string `json:"title"`
	Body       string `json:"body,omitempty"`
	Draft      bool   `json:"draft"`
	Base       string `json:"base,omitempty"`
}

type forwardParams struct {
	MachineID string `json:"machine_id"`
	Port      uint32 `json:"port"`
}

func unmarshalParams(a *avenv1.AssistantAction, v any) error {
	if err := json.Unmarshal([]byte(a.ParamsJson), v); err != nil {
		return fmt.Errorf("stored parameters of %s: %w", a.Id, err)
	}
	return nil
}

// actionFrame turns a stored action into the call it runs and the machine
// that serves it ("" for the host).
func actionFrame(a *avenv1.AssistantAction) (*avenv1.ClientFrame, string, error) {
	switch a.Tool {
	case "create_worktree":
		var p worktreeParams
		if err := unmarshalParams(a, &p); err != nil {
			return nil, "", err
		}
		return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreateWorktree{CreateWorktree: &avenv1.CreateWorktreeRequest{
			// As the app's New worktree does: the project's setup script runs.
			ProjectId: p.ProjectID, Name: p.Name, Branch: p.Branch, BaseRef: p.Base, RunSetup: true,
		}}}, a.MachineId, nil
	case "add_project":
		var p addProjectParams
		if err := unmarshalParams(a, &p); err != nil {
			return nil, "", err
		}
		return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddProject{AddProject: &avenv1.AddProjectRequest{Path: p.Path, Name: p.Name}}}, a.MachineId, nil
	case "start_agent":
		var p agentParams
		if err := unmarshalParams(a, &p); err != nil {
			return nil, "", err
		}
		return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{
			WorktreeId: p.WorktreeID, Kind: p.Kind, Profile: p.Profile, Prompt: p.Prompt, Argv: p.Argv,
			SkipPermissions: p.SkipPermissions,
		}}}, a.MachineId, nil
	case "send_agent_input":
		var p inputParams
		if err := unmarshalParams(a, &p); err != nil {
			return nil, "", err
		}
		// Cleaned at proposal already; again for actions stored before that.
		data, _ := pasteSafe(p.Text)
		if p.Submit {
			// The machine that owns the terminal writes the Enter on its
			// own after a pause; a paste-sized text with its CR in one
			// write leaves the message unsent in Claude Code.
			data += "\r"
		}
		return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteSession{WriteSession: &avenv1.WriteSessionRequest{
			SessionId: p.SessionID, Data: []byte(data), Submit: p.Submit,
		}}}, a.MachineId, nil
	case "stop_agent":
		var p stopParams
		if err := unmarshalParams(a, &p); err != nil {
			return nil, "", err
		}
		return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: p.AgentID}}}, a.MachineId, nil
	case "restart_agent":
		var p restartParams
		if err := unmarshalParams(a, &p); err != nil {
			return nil, "", err
		}
		return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_RestartAgent{RestartAgent: &avenv1.RestartAgentRequest{
			AgentId: p.AgentID, Resume: p.Resume, Cols: 120, Rows: 32,
		}}}, a.MachineId, nil
	case "create_pull_request":
		var p prParams
		if err := unmarshalParams(a, &p); err != nil {
			return nil, "", err
		}
		return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreatePullRequest{CreatePullRequest: &avenv1.CreatePullRequestRequest{
			WorktreeId: p.WorktreeID, Title: p.Title, Body: p.Body, Draft: p.Draft, Base: p.Base,
		}}}, a.MachineId, nil
	case "start_port_forward":
		var p forwardParams
		if err := unmarshalParams(a, &p); err != nil {
			return nil, "", err
		}
		// Forwards live on the host, to the remote machine.
		return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartPortForward{StartPortForward: &avenv1.StartPortForwardRequest{
			MachineId: p.MachineID, RemotePort: p.Port,
		}}}, "", nil
	}
	return nil, "", fmt.Errorf("unknown action %q", a.Tool)
}

// actionResult is the done card's content: a summary, and a link to what
// was made.
func actionResult(a *avenv1.AssistantAction, resp *avenv1.ServerFrame) map[string]any {
	m := a.MachineId
	switch a.Tool {
	case "create_worktree":
		w := resp.GetWorktree()
		return map[string]any{"summary": "Created worktree " + w.GetBranch(), "worktree_id": w.GetId(), "path": w.GetPath(), "link": appLink("worktree", w.GetId(), m)}
	case "add_project":
		p := resp.GetProject()
		return map[string]any{"summary": "Added project " + p.GetName(), "project_id": p.GetId(), "path": p.GetPath(), "link": appLink("project", p.GetId(), m)}
	case "start_agent":
		ag := resp.GetAgent()
		return map[string]any{"summary": "Started agent " + ag.GetId(), "agent_id": ag.GetId(), "worktree_id": ag.GetWorktreeId(), "link": appLink("agent", ag.GetId(), m)}
	case "send_agent_input":
		var p inputParams
		_ = unmarshalParams(a, &p)
		return map[string]any{"summary": "Sent to agent " + p.Agent, "agent_id": p.AgentID, "session_id": p.SessionID, "link": appLink("agent", p.AgentID, m)}
	case "stop_agent":
		var p stopParams
		_ = unmarshalParams(a, &p)
		return map[string]any{"summary": "Stopped agent " + p.Agent, "link": appLink("agent", p.AgentID, m)}
	case "restart_agent":
		var p restartParams
		_ = unmarshalParams(a, &p)
		verb := "Restarted"
		if p.Resume {
			verb = "Resumed"
		}
		return map[string]any{"summary": verb + " agent " + p.Agent, "link": appLink("agent", p.AgentID, m)}
	case "create_pull_request":
		var p prParams
		_ = unmarshalParams(a, &p)
		pr := resp.GetPullRequest()
		return map[string]any{"summary": fmt.Sprintf("Opened pull request #%d", pr.GetNumber()), "number": pr.GetNumber(), "url": pr.GetUrl(), "link": appLink("pr", p.WorktreeID, m)}
	case "start_port_forward":
		f := resp.GetPortForward()
		return map[string]any{"summary": fmt.Sprintf("Forwarding to localhost:%d", f.GetLocalPort()), "forward_id": f.GetId(), "local_port": f.GetLocalPort(), "url": f.GetLocalUrl()}
	}
	return map[string]any{}
}

// appLink is the canonical in-app link the UI opens.
func appLink(kind, id, machine string) string {
	l := "aven://" + kind + "/" + url.PathEscape(id)
	if machine != "" {
		l += "?machine=" + url.QueryEscape(machine)
	}
	return l
}

// ---- validation, one per tool ----

func required(name, v string) (string, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return "", rpc.InvalidArgument("%s is required", name)
	}
	return v, nil
}

// refName: a branch or directory name git and the shell take as one word.
func refName(what, v string) error {
	if strings.HasPrefix(v, "-") || strings.ContainsAny(v, " \t\n\\~^:?*[") || strings.Contains(v, "..") || len(v) > 200 {
		return rpc.InvalidArgument("%s %q is not a valid name", what, v)
	}
	return nil
}

func proposeCreateWorktree(ctx context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a struct {
		Machine, Project, Branch, Name, Base string
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	t, err := e.target(ctx, a.Machine)
	if err != nil {
		return nil, err
	}
	ref, err := required("project", a.Project)
	if err != nil {
		return nil, err
	}
	branch, err := required("branch", a.Branch)
	if err != nil {
		return nil, err
	}
	if err := refName("branch", branch); err != nil {
		return nil, err
	}
	ps, err := e.projects(ctx, t.id)
	if err != nil {
		return nil, err
	}
	var p *avenv1.Project
	for _, x := range ps {
		if x.Id == ref || strings.EqualFold(x.Name, ref) {
			p = x
		}
	}
	if p == nil {
		return nil, rpc.NotFound("no project named %q on %s (list_projects shows them)", ref, t.label)
	}
	wts, err := e.worktrees(ctx, t.id, p.Id)
	if err != nil {
		return nil, err
	}
	for _, w := range wts {
		if w.Branch == branch {
			return nil, rpc.AlreadyExists("branch %q already has a worktree at %s", branch, w.Path)
		}
	}
	name := strings.TrimSpace(a.Name)
	if name == "" {
		name = strings.ReplaceAll(branch, "/", "-")
	}
	if err := refName("name", name); err != nil || strings.Contains(name, "/") {
		return nil, rpc.InvalidArgument("name %q is not a directory name", name)
	}
	base := strings.TrimSpace(a.Base)
	if base == "" {
		base = p.DefaultBaseBranch
	}
	if base != "" {
		if err := refName("base", base); err != nil {
			return nil, err
		}
	}
	return &proposal{machine: t, title: fmt.Sprintf("Create worktree %s in %s", branch, p.Name),
		params: worktreeParams{ProjectID: p.Id, Project: p.Name, Branch: branch, Name: name, Base: base}}, nil
}

func proposeStartAgent(ctx context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a struct {
		Machine, Worktree, Profile, Kind, Prompt, Command string
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	t, err := e.target(ctx, a.Machine)
	if err != nil {
		return nil, err
	}
	w, err := e.worktree(ctx, t.id, a.Worktree)
	if err != nil {
		return nil, err
	}
	p := agentParams{WorktreeID: w.Id, Worktree: w.Branch, Prompt: strings.TrimSpace(a.Prompt)}
	if utf8.RuneCountInString(p.Prompt) > maxInputChars {
		return nil, rpc.InvalidArgument("prompt is longer than %d characters", maxInputChars)
	}
	resp, err := e.call(ctx, t.id, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgentKinds{ListAgentKinds: &avenv1.ListAgentKindsRequest{}}})
	if err != nil {
		return nil, err
	}
	kinds := resp.GetAgentKindList().GetKinds()
	who := ""
	var prof *avenv1.AgentProfile
	if name := strings.TrimSpace(a.Profile); name != "" {
		resp, err := e.call(ctx, t.id, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgentProfiles{ListAgentProfiles: &avenv1.ListAgentProfilesRequest{}}})
		if err != nil {
			return nil, err
		}
		for _, pr := range resp.GetAgentProfileList().GetProfiles() {
			if pr.Name == name {
				p.Profile, p.Kind, prof = pr.Name, pr.Kind, pr
			}
		}
		if p.Profile == "" {
			return nil, rpc.NotFound("no saved profile %q on %s (list_profiles shows them; templates must be saved as a profile first)", name, t.label)
		}
		who = p.Profile
	} else {
		kind, err := required("profile or kind", a.Kind)
		if err != nil {
			return nil, err
		}
		var k *avenv1.AgentKind
		var known []string
		for _, x := range kinds {
			known = append(known, x.Id)
			if x.Id == kind || strings.EqualFold(x.DisplayName, kind) {
				k = x
			}
		}
		if k == nil {
			return nil, rpc.NotFound("no agent kind %q (known: %s)", kind, strings.Join(known, ", "))
		}
		if k.Command != "" && !k.Installed {
			return nil, rpc.InvalidArgument("%s is not installed on %s", k.DisplayName, t.label)
		}
		p.Kind, who = k.Id, kindName(k)
	}
	if cmd := strings.TrimSpace(a.Command); cmd != "" {
		argv, err := shellWords(cmd)
		if err != nil {
			return nil, rpc.InvalidArgument("command: %v", err)
		}
		p.Argv = argv
	}
	if p.Kind == "shell" {
		if len(p.Argv) == 0 && p.Profile == "" {
			return nil, rpc.InvalidArgument("kind shell needs command, e.g. \"bash\"")
		}
		if p.Profile == "" {
			who = "shell " + strings.Join(p.Argv, " ")
		}
	}
	p.SkipPermissions = e.skipPermissions(ctx, t.id, kinds, p, prof)
	return &proposal{machine: t, title: fmt.Sprintf("Start agent %s on %s", oneLine(who, 60), w.Branch), params: p}, nil
}

// skipPermissions is whether the proposed agent will skip its CLI's
// permission prompts, as start_agent decides it. Nil when the kind has no
// such flag, or the machine's daemon has no agent settings (an older
// avend), which then decides alone.
func (e *toolEnv) skipPermissions(ctx context.Context, machine string, kinds []*avenv1.AgentKind, p agentParams, prof *avenv1.AgentProfile) *bool {
	flag := ""
	for _, k := range kinds {
		if k.Id == p.Kind {
			flag = k.SkipPermissionsFlag
		}
	}
	if flag == "" {
		return nil // nothing to skip; the card shows no line for it
	}
	if agents.SkipsPermissions(flag, p.Argv) || agents.SkipsPermissions(flag, prof.GetExtraArgs()) {
		t := true
		return &t
	}
	skip, err := agents.DecideSkip(flag, prof, nil, func() (bool, error) {
		resp, err := e.call(ctx, machine, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetAgentSettings{GetAgentSettings: &avenv1.GetAgentSettingsRequest{}}})
		if err != nil {
			return false, err
		}
		if resp.GetAgentSettings() == nil {
			return false, errors.New("no agent settings")
		}
		return resp.GetAgentSettings().GetSkipPermissions(), nil
	})
	if err != nil {
		return nil
	}
	return &skip
}

// liveAgent finds an agent on machine t that is still running.
func (e *toolEnv) liveAgent(ctx context.Context, t target, id string) (*avenv1.Agent, string, error) {
	ag, label, err := e.findAgent(ctx, t, id)
	if err != nil {
		return nil, "", err
	}
	switch ag.Status {
	case avenv1.AgentStatus_AGENT_STATUS_DONE, avenv1.AgentStatus_AGENT_STATUS_ERROR:
		return nil, "", rpc.InvalidArgument("agent %s has ended (%s)", ag.Id, agentStatus(ag.Status))
	}
	return ag, label, nil
}

// kindName is how cards name an agent kind: its display name ("Claude Code"), else its id.
func kindName(k *avenv1.AgentKind) string {
	if k.DisplayName != "" {
		return k.DisplayName
	}
	return k.Id
}

// kindDisplayName names an agent kind of machine t as cards show it; the id when the kinds cannot be read.
func (e *toolEnv) kindDisplayName(ctx context.Context, machine, id string) string {
	resp, err := e.call(ctx, machine, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgentKinds{ListAgentKinds: &avenv1.ListAgentKindsRequest{}}})
	if err != nil {
		return id
	}
	for _, k := range resp.GetAgentKindList().GetKinds() {
		if k.Id == id {
			return kindName(k)
		}
	}
	return id
}

// findAgent finds an agent on machine t, and the label cards name it by.
func (e *toolEnv) findAgent(ctx context.Context, t target, id string) (*avenv1.Agent, string, error) {
	id, err := required("agent", id)
	if err != nil {
		return nil, "", err
	}
	as, err := e.agents(ctx, t.id)
	if err != nil {
		return nil, "", err
	}
	for _, ag := range as {
		if ag.Id != id {
			continue
		}
		label := ag.Profile
		if label == "" {
			label = e.kindDisplayName(ctx, t.id, ag.Kind)
		}
		if b := e.branches(ctx, t.id)[ag.WorktreeId]; b != "" {
			label += " on " + b
		}
		return ag, label, nil
	}
	return nil, "", rpc.NotFound("no agent %q on %s (list_agents shows them)", id, t.label)
}

func proposeSendInput(ctx context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a struct {
		Machine, Agent, Text string
		Submit               *bool
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	t, err := e.target(ctx, a.Machine)
	if err != nil {
		return nil, err
	}
	if strings.TrimSpace(a.Text) == "" {
		return nil, rpc.InvalidArgument("text is required")
	}
	// The text can carry what the model read (logs, pages, transcripts):
	// keys the card would not show are removed, and the card says so.
	text, removed := pasteSafe(a.Text)
	if strings.TrimSpace(text) == "" {
		return nil, rpc.InvalidArgument("text has nothing to type once control characters are removed (%s)", removed)
	}
	a.Text = text
	if utf8.RuneCountInString(a.Text) > maxInputTextChars {
		return nil, rpc.InvalidArgument("text is longer than %d characters", maxInputTextChars)
	}
	ag, label, err := e.liveAgent(ctx, t, a.Agent)
	if err != nil {
		return nil, err
	}
	submit := a.Submit == nil || *a.Submit
	return &proposal{machine: t, title: "Send input to agent " + label,
		params: inputParams{AgentID: ag.Id, Agent: label, SessionID: ag.SessionId, Text: a.Text, Submit: submit, Removed: removed}}, nil
}

func proposeStopAgent(ctx context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a struct{ Machine, Agent string }
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	t, err := e.target(ctx, a.Machine)
	if err != nil {
		return nil, err
	}
	ag, label, err := e.liveAgent(ctx, t, a.Agent)
	if err != nil {
		return nil, err
	}
	return &proposal{machine: t, title: "Stop agent " + label, params: stopParams{AgentID: ag.Id, Agent: label}}, nil
}

func proposeRestartAgent(ctx context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a struct {
		Machine, Agent string
		Resume         bool
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	t, err := e.target(ctx, a.Machine)
	if err != nil {
		return nil, err
	}
	ag, label, err := e.findAgent(ctx, t, a.Agent)
	if err != nil {
		return nil, err
	}
	switch ag.Status {
	case avenv1.AgentStatus_AGENT_STATUS_DONE, avenv1.AgentStatus_AGENT_STATUS_ERROR:
	default:
		return nil, rpc.InvalidArgument("agent %s is still running (%s); only an ended agent can be restarted", ag.Id, agentStatus(ag.Status))
	}
	if a.Resume && !ag.Resumable {
		return nil, rpc.InvalidArgument("agent %s (%s) cannot resume its conversation; propose a restart without resume", ag.Id, ag.Kind)
	}
	title := "Restart agent " + label
	if a.Resume {
		title = "Resume agent " + label
	}
	return &proposal{machine: t, title: title, params: restartParams{AgentID: ag.Id, Agent: label, Resume: a.Resume}}, nil
}

func proposeCreatePR(ctx context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a struct {
		Machine, Worktree, Title, Body, Base string
		Draft                                bool
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	t, err := e.target(ctx, a.Machine)
	if err != nil {
		return nil, err
	}
	title, err := required("title", a.Title)
	if err != nil {
		return nil, err
	}
	if utf8.RuneCountInString(title) > maxTitleChars || strings.ContainsAny(title, "\n\r") {
		return nil, rpc.InvalidArgument("title must be one line of at most %d characters", maxTitleChars)
	}
	if utf8.RuneCountInString(a.Body) > maxBodyChars {
		return nil, rpc.InvalidArgument("body is longer than %d characters", maxBodyChars)
	}
	w, err := e.worktree(ctx, t.id, a.Worktree)
	if err != nil {
		return nil, err
	}
	if w.IsMain {
		return nil, rpc.InvalidArgument("%s is the project's main checkout; open pull requests from a worktree branch", w.Branch)
	}
	if pr := e.pullRequests(ctx, t.id, w.ProjectId)[w.Id].GetPullRequest(); pr != nil && pr.State == avenv1.PullRequestState_PULL_REQUEST_STATE_OPEN {
		return nil, rpc.AlreadyExists("%s already has open pull request #%d", w.Branch, pr.Number)
	}
	base := strings.TrimSpace(a.Base)
	if base != "" {
		if err := refName("base", base); err != nil {
			return nil, err
		}
	}
	kind := "pull request"
	if a.Draft {
		kind = "draft pull request"
	}
	return &proposal{machine: t, title: fmt.Sprintf("Open %s “%s” for %s", kind, oneLine(title, 80), w.Branch),
		params: prParams{WorktreeID: w.Id, Worktree: w.Branch, Title: title, Body: a.Body, Draft: a.Draft, Base: base}}, nil
}

func proposeForward(ctx context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a struct {
		Machine string
		Port    int
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	if a.Port < 1 || a.Port > 65535 {
		return nil, rpc.InvalidArgument("port must be 1-65535")
	}
	if e.s.opts.OnRemote {
		return nil, rpc.InvalidArgument("port forwards run on the host (the Aven desktop app); this assistant runs on the remote machine %q and cannot make one", e.s.opts.Hostname)
	}
	t, err := e.target(ctx, a.Machine)
	if err != nil {
		return nil, err
	}
	if t.id == "" {
		return nil, rpc.InvalidArgument("machine must be a remote machine: ports on the host need no forward")
	}
	ms, err := e.machines(ctx)
	if err != nil {
		return nil, err
	}
	for _, m := range ms {
		if m.Id == t.id && m.State != avenv1.MachineState_MACHINE_STATE_CONNECTED {
			return nil, rpc.InvalidArgument("%s is not connected", t.label)
		}
	}
	if resp, err := e.call(ctx, "", &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListPortForwards{ListPortForwards: &avenv1.ListPortForwardsRequest{}}}); err == nil {
		for _, f := range resp.GetPortForwardList().GetForwards() {
			if f.MachineId == t.id && f.RemotePort == uint32(a.Port) {
				return nil, rpc.AlreadyExists("port %d of %s is already forwarded to localhost:%d", a.Port, t.label, f.LocalPort)
			}
		}
	}
	return &proposal{machine: t, title: fmt.Sprintf("Forward port %d from %s", a.Port, t.label),
		params: forwardParams{MachineID: t.id, Port: uint32(a.Port)}}, nil
}

// ---- open_in_app ----

var appPages = []string{"home", "projects", "agents", "providers", "profiles", "knowledge", "machines", "files", "settings"}

// parseTarget reads aven://<kind>/<id>[?machine=] or <kind>:<id>.
func parseTarget(s string) (kind, id, machine string, ok bool) {
	s = strings.TrimSpace(s)
	if rest, found := strings.CutPrefix(s, "aven://"); found {
		path, query, _ := strings.Cut(rest, "?")
		kind, id, ok = strings.Cut(path, "/")
		if !ok || id == "" {
			return "", "", "", false
		}
		if u, err := url.PathUnescape(id); err == nil {
			id = u
		}
		q, _ := url.ParseQuery(query)
		return kind, id, q.Get("machine"), true
	}
	kind, id, ok = strings.Cut(s, ":")
	return kind, strings.TrimSpace(id), "", ok && id != ""
}

func openInApp(ctx context.Context, e *toolEnv, args json.RawMessage) (any, string, error) {
	var a struct{ Machine, Target, Label string }
	if err := decode(args, &a); err != nil {
		return nil, "", err
	}
	kind, id, linkMachine, ok := parseTarget(a.Target)
	if !ok {
		return nil, "", rpc.InvalidArgument("target %q is not aven://<kind>/<id> or <kind>:<id>", a.Target)
	}
	m := a.Machine
	if m == "" {
		m = linkMachine
	}
	t, err := e.target(ctx, m)
	if err != nil {
		return nil, "", err
	}
	label := strings.TrimSpace(a.Label)
	var canonical, what string
	switch kind {
	case "project":
		ps, err := e.projects(ctx, t.id)
		if err != nil {
			return nil, "", err
		}
		for _, p := range ps {
			if p.Id == id || strings.EqualFold(p.Name, id) {
				canonical, what = p.Id, "project "+p.Name
			}
		}
	case "worktree", "pr":
		w, err := e.worktree(ctx, t.id, id)
		if err != nil {
			return nil, "", err
		}
		canonical, what = w.Id, "worktree "+w.Branch
		if kind == "pr" {
			pr := e.pullRequests(ctx, t.id, w.ProjectId)[w.Id].GetPullRequest()
			if pr == nil {
				return nil, "", rpc.NotFound("%s has no pull request", w.Branch)
			}
			what = fmt.Sprintf("pull request #%d", pr.Number)
		}
	case "agent":
		as, err := e.agents(ctx, t.id)
		if err != nil {
			return nil, "", err
		}
		for _, ag := range as {
			if ag.Id == id {
				canonical, what = ag.Id, "agent "+ag.Id
			}
		}
	case "note":
		rel, err := cleanNotePath(id)
		if err != nil {
			return nil, "", err
		}
		if _, _, err := readNote(ctx, e, mustJSON(map[string]string{"path": rel})); err != nil {
			return nil, "", err
		}
		canonical, what, t = rel, "note "+rel, e.host()
	case "page":
		for _, p := range appPages {
			if strings.EqualFold(p, id) {
				canonical, what = p, p
			}
		}
		if canonical == "" {
			return nil, "", rpc.NotFound("no page %q (pages: %s)", id, strings.Join(appPages, ", "))
		}
	default:
		return nil, "", rpc.InvalidArgument("unknown target kind %q (project, worktree, agent, pr, note, page)", kind)
	}
	if canonical == "" {
		return nil, "", rpc.NotFound("no %s %q on %s", kind, id, t.label)
	}
	if label == "" {
		label = "Open " + what
	}
	return linkOut{Link: appLink(kind, canonical, t.id), Label: label}, label, nil
}

func mustJSON(v any) json.RawMessage {
	b, _ := json.Marshal(v)
	return b
}

// actionInteraction is what an action the user ran did to a session or
// agent, for the project graph; nil for the rest (worktrees, PRs, ports).
func actionInteraction(f *avenv1.ClientFrame, resp *avenv1.ServerFrame) *avenv1.Interaction {
	it := &avenv1.Interaction{Source: avenv1.InteractionSource_INTERACTION_SOURCE_ASSISTANT}
	switch c := f.GetCall().(type) {
	case *avenv1.ClientFrame_StartAgent:
		it.Verb, it.TargetAgentId, it.TargetSessionId = avenv1.InteractionVerb_INTERACTION_VERB_OPENED, resp.GetAgent().GetId(), resp.GetAgent().GetSessionId()
	case *avenv1.ClientFrame_RestartAgent:
		it.Verb, it.TargetAgentId, it.TargetSessionId = avenv1.InteractionVerb_INTERACTION_VERB_OPENED, resp.GetAgent().GetId(), resp.GetAgent().GetSessionId()
	case *avenv1.ClientFrame_WriteSession:
		it.Verb, it.TargetSessionId = avenv1.InteractionVerb_INTERACTION_VERB_TYPED, c.WriteSession.GetSessionId()
	case *avenv1.ClientFrame_StopAgent:
		it.Verb, it.TargetAgentId = avenv1.InteractionVerb_INTERACTION_VERB_STOPPED, c.StopAgent.GetAgentId()
	default:
		return nil
	}
	return it
}

// record notes an interaction on this machine; nil does nothing.
func (s *Service) record(ctx context.Context, it *avenv1.Interaction) {
	if it == nil {
		return
	}
	s.opts.Interactions.Record(ctx, it)
}

// Package agentcli is the `aven` command agents run inside Aven terminals
// (docs/agent-cli.md): worktrees, terminals, agents and orchestration
// against the daemon at AVEN_SOCKET. Reads use the ordinary calls; every
// change goes through agent_command, where the daemon applies its policy.
package agentcli

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/mattn/go-isatty"
	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/orchestration"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/skills"
)

// Env is the caller's environment.
type Env struct {
	Socket    string
	SessionID string
	AgentID   string
	// SessionToken is AVEN_SESSION_TOKEN, which vouches for SessionID and
	// AgentID. With neither of those set the CLI acts as the user.
	SessionToken string
	Stdout       io.Writer
	Stderr       io.Writer
	// ReadFile reads --spec-file / --prompt-file; nil uses os.ReadFile.
	ReadFile func(string) ([]byte, error)
	// Stdin answers revoke's confirmation.
	Stdin io.Reader
	// StdinTTY reports whether stdin is a terminal; nil means it is not
	// (access enable, pair and revoke refuse then).
	StdinTTY func() bool
	// StdoutTTY: stdout is a terminal (colors, a live countdown).
	StdoutTTY bool
	// ReadSecret asks for a secret without echo (telegram setup's token);
	// nil reads the terminal on stdin.
	ReadSecret func(prompt string) (string, error)
	// DataDir is Aven's data directory (~/.aven): daemon upgrade installs
	// binaries in its bin/ and downloads into it. Empty: paths.DataDir.
	DataDir string
	// ReleaseAPI is the GitHub API URL of Aven's repository (daemon
	// upgrade --release); empty: the public repository.
	ReleaseAPI string
}

// EnvFromOS reads AVEN_SOCKET (else the default socket), AVEN_SESSION_ID,
// AVEN_AGENT_ID and AVEN_SESSION_TOKEN.
func EnvFromOS() Env {
	sock := os.Getenv("AVEN_SOCKET")
	if sock == "" {
		sock, _ = paths.SocketPath()
	}
	return Env{
		Socket: sock, SessionID: os.Getenv("AVEN_SESSION_ID"), AgentID: os.Getenv("AVEN_AGENT_ID"), SessionToken: os.Getenv(sessions.TokenEnv),
		Stdout: os.Stdout, Stderr: os.Stderr, Stdin: os.Stdin,
		StdinTTY:  func() bool { return isTerminal(os.Stdin) },
		StdoutTTY: isTerminal(os.Stdout),
	}
}

func isTerminal(f *os.File) bool {
	return isatty.IsTerminal(f.Fd()) || isatty.IsCygwinTerminal(f.Fd())
}

// Groups are the command groups; avend routes these names here.
var Groups = []string{"project", "worktree", "terminal", "agent", "orchestration", "board", "skills", "access", "telegram", "daemon"}

// exitTimeout is the exit status of a wait that timed out.
const exitTimeout = 2

// usageError is a mistake in the command line; it prints usage.
type usageError struct{ msg string }

func (e *usageError) Error() string { return e.msg }

// Run runs `aven <args>` and returns the exit status.
func Run(ctx context.Context, args []string, env Env) int {
	if env.ReadFile == nil {
		env.ReadFile = os.ReadFile
	}
	jsonOut := false
	var rest []string
	for _, a := range args {
		if a == "--json" || a == "-json" {
			jsonOut = true
			continue
		}
		rest = append(rest, a)
	}
	r := &runner{env: env, json: jsonOut}
	code, err := r.run(ctx, rest)
	if err != nil {
		r.fail(err)
		if code == 0 {
			code = 1
		}
	}
	return code
}

type runner struct {
	env  Env
	json bool
	c    *client
}

func (r *runner) fail(err error) {
	var ue *usageError
	if errors.As(err, &ue) {
		fmt.Fprintln(r.env.Stderr, "aven:", ue.msg)
		fmt.Fprintln(r.env.Stderr, "Run `aven help` for the commands.")
		return
	}
	if r.json {
		code := "ERROR_CODE_INTERNAL"
		var re *rpc.Error
		if errors.As(err, &re) {
			code = re.Code.String()
		}
		b, _ := jsonMarshal(map[string]any{"error": map[string]string{"code": code, "message": err.Error()}})
		fmt.Fprintln(r.env.Stderr, string(b))
		return
	}
	fmt.Fprintln(r.env.Stderr, "aven:", err)
}

func (r *runner) conn(ctx context.Context) (*client, error) {
	if r.c != nil {
		return r.c, nil
	}
	c, err := dial(ctx, r.env.Socket)
	if err != nil {
		return nil, err
	}
	r.c = c
	return c, nil
}

func (r *runner) run(ctx context.Context, args []string) (int, error) {
	defer func() {
		if r.c != nil {
			r.c.close()
		}
	}()
	if len(args) == 0 || args[0] == "help" || args[0] == "--help" || args[0] == "-h" {
		fmt.Fprint(r.env.Stdout, helpText)
		return 0, nil
	}
	if len(args) < 2 && args[0] != "skills" {
		if h, ok := groupHelp[args[0]]; ok {
			fmt.Fprint(r.env.Stdout, h)
			return 0, nil
		}
		return 1, &usageError{fmt.Sprintf("unknown command %q", args[0])}
	}
	group, sub, rest := args[0], "", []string(nil)
	if len(args) > 1 {
		sub, rest = args[1], args[2:]
	}
	if sub == "--help" || sub == "-h" || sub == "help" {
		fmt.Fprint(r.env.Stdout, groupHelp[group])
		return 0, nil
	}
	switch group {
	case "project":
		return 0, r.project(ctx, sub, rest)
	case "worktree":
		return 0, r.worktree(ctx, sub, rest)
	case "terminal":
		return r.terminal(ctx, sub, rest)
	case "agent":
		return 0, r.agent(ctx, sub, rest)
	case "orchestration":
		return r.orchestration(ctx, sub, rest)
	case "board":
		return 0, r.board(ctx, sub, rest)
	case "skills":
		return 0, r.skills(sub, rest)
	case "access":
		return r.access(ctx, sub, rest)
	case "telegram":
		return r.telegram(ctx, sub, rest)
	case "daemon":
		return r.daemon(ctx, sub, rest)
	}
	return 1, &usageError{fmt.Sprintf("unknown command %q", group)}
}

// parse parses flags that may come before or after positional arguments.
func parse(fs *flag.FlagSet, args []string) ([]string, error) {
	fs.SetOutput(io.Discard)
	var pos []string
	for {
		if err := fs.Parse(args); err != nil {
			return nil, &usageError{fs.Name() + ": " + err.Error()}
		}
		if fs.NArg() == 0 {
			return pos, nil
		}
		pos = append(pos, fs.Arg(0))
		args = fs.Args()[1:]
	}
}

func one(pos []string, what string) (string, error) {
	switch len(pos) {
	case 1:
		// An empty argument ("$ID" unset) never means "current".
		if strings.TrimSpace(pos[0]) == "" {
			return "", &usageError{emptyHint(what)}
		}
		return pos[0], nil
	case 0:
		return "", &usageError{"name the " + what}
	}
	return "", &usageError{"one " + what + " only"}
}

func emptyHint(what string) string {
	switch what {
	case "terminal":
		return "name a terminal: an id, an agent id, or current"
	case "agent":
		return "name an agent: an id, or current"
	}
	return "name the " + what
}

func jsonMarshal(v any) ([]byte, error) {
	if m, ok := v.(proto.Message); ok {
		return protojson.MarshalOptions{Indent: "  "}.Marshal(m)
	}
	return jsonStd(v)
}

// print writes msg as JSON with --json, else human runs.
func (r *runner) print(msg any, human func(w io.Writer)) error {
	if r.json {
		b, err := jsonMarshal(msg)
		if err != nil {
			return err
		}
		_, err = fmt.Fprintln(r.env.Stdout, string(b))
		return err
	}
	w := &errWriter{w: r.env.Stdout}
	human(w)
	return w.err
}

// errWriter keeps the first write error, so a command knows its output
// did not get out (check marks messages read only after printing them).
type errWriter struct {
	w   io.Writer
	err error
}

func (e *errWriter) Write(b []byte) (int, error) {
	if e.err != nil {
		return 0, e.err
	}
	n, err := e.w.Write(b)
	e.err = err
	return n, err
}

func (r *runner) command(ctx context.Context, req *avenv1.AgentCommandRequest) (*avenv1.ServerFrame, error) {
	c, err := r.conn(ctx)
	if err != nil {
		return nil, err
	}
	return c.command(ctx, r.env, req)
}

func (r *runner) call(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	c, err := r.conn(ctx)
	if err != nil {
		return nil, err
	}
	return c.call(ctx, f)
}

// ---- project

func (r *runner) project(ctx context.Context, sub string, args []string) error {
	fs := flag.NewFlagSet("project "+sub, flag.ContinueOnError)
	switch sub {
	case "list":
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		if len(pos) > 0 {
			return &usageError{"project list takes no arguments"}
		}
		f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
		if err != nil {
			return err
		}
		list := f.GetProjectList()
		return r.print(list, func(w io.Writer) {
			for _, p := range list.GetProjects() {
				fmt.Fprintf(w, "%s\t%s\t%s\n", p.GetName(), p.GetId(), p.GetPath())
			}
		})
	case "add":
		name := fs.String("name", "", "")
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		path, err := one(pos, "repository's path")
		if err != nil {
			return err
		}
		// The daemon takes absolute paths only: its working directory is its own.
		if path, err = filepath.Abs(path); err != nil {
			return err
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_AddProject{AddProject: &avenv1.AddProjectRequest{Path: path, Name: *name}}})
		if err != nil {
			return err
		}
		p := f.GetProject()
		return r.print(p, func(w io.Writer) { fmt.Fprintf(w, "Project %s (%s) at %s\n", p.GetName(), p.GetId(), p.GetPath()) })
	}
	return &usageError{fmt.Sprintf("unknown command project %q", sub)}
}

// ---- worktree

// shellArg quotes s for a command line the agent may copy.
func shellArg(s string) string {
	if strings.ContainsAny(s, " \t\n'\"\\$`&|;<>()*?[]#~!{}") {
		return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
	}
	return s
}

func (r *runner) worktree(ctx context.Context, sub string, args []string) error {
	fs := flag.NewFlagSet("worktree "+sub, flag.ContinueOnError)
	switch sub {
	case "list":
		project := fs.String("project", "", "")
		if _, err := parse(fs, args); err != nil {
			return err
		}
		req := &avenv1.ListWorktreesRequest{}
		if *project != "" {
			f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProjects{ListProjects: &avenv1.ListProjectsRequest{}}})
			if err != nil {
				return err
			}
			p, err := orchestration.MatchProject(f.GetProjectList().GetProjects(), *project)
			if err != nil {
				return err
			}
			req.ProjectId = p.GetId()
		}
		f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListWorktrees{ListWorktrees: req}})
		if err != nil {
			return err
		}
		list := f.GetWorktreeList()
		return r.print(list, func(w io.Writer) {
			for _, wt := range list.GetWorktrees() {
				flags := ""
				if wt.GetIsMain() {
					flags += " main"
				}
				if wt.GetDirty() {
					flags += " dirty"
				}
				fmt.Fprintf(w, "%s\t%s\t%s%s\n", wt.GetId(), orDash(wt.GetBranch()), wt.GetPath(), flags)
			}
		})
	case "create":
		project := fs.String("project", "", "")
		name := fs.String("name", "", "")
		branch := fs.String("branch", "", "")
		base := fs.String("base", "", "")
		noSetup := fs.Bool("no-setup", false, "")
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		if *name == "" && len(pos) == 1 {
			*name = pos[0]
		}
		if *name == "" {
			return &usageError{"worktree create needs --name"}
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_CreateWorktree{CreateWorktree: &avenv1.CreateWorktreeRequest{
			ProjectId: *project, Name: *name, Branch: *branch, BaseRef: *base, RunSetup: !*noSetup,
		}}})
		if err != nil {
			return err
		}
		wt := f.GetWorktree()
		return r.print(wt, func(w io.Writer) {
			fmt.Fprintf(w, "Created %s (%s) at %s\n", wt.GetId(), wt.GetBranch(), wt.GetPath())
			sel := "--worktree " + filepath.Base(wt.GetPath())
			if *project != "" {
				sel += " --project " + shellArg(*project)
			}
			fmt.Fprintf(w, "No agent runs here. To give it one: aven orchestration worker-start %s --task-title T --spec-file F\n", sel)
		})
	case "remove":
		force := fs.Bool("force", false, "")
		delBranch := fs.Bool("delete-branch", false, "")
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		sel, err := one(pos, "worktree")
		if err != nil {
			return err
		}
		if _, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_RemoveWorktree{RemoveWorktree: &avenv1.AgentRemoveWorktree{
			WorktreeId: sel, Force: *force, DeleteBranch: *delBranch,
		}}}); err != nil {
			return err
		}
		return r.print(map[string]any{"ok": true}, func(w io.Writer) { fmt.Fprintf(w, "Removed %s\n", sel) })
	}
	return &usageError{fmt.Sprintf("unknown command worktree %q", sub)}
}

// ---- terminal

// sessionOf resolves a terminal selector for reads: "current", an agent
// id (its terminal) or a session id.
func (r *runner) sessionOf(ctx context.Context, sel string) (string, error) {
	switch {
	case strings.TrimSpace(sel) == "":
		return "", &usageError{emptyHint("terminal")}
	case sel == "current":
		if r.env.SessionID == "" {
			return "", errors.New("not in an Aven terminal (AVEN_SESSION_ID is not set): name the terminal, e.g. an agent id from aven agent list")
		}
		return r.env.SessionID, nil
	case strings.HasPrefix(sel, "agt_"):
		a, err := r.agentByID(ctx, sel)
		if err != nil {
			return "", err
		}
		if a.GetSessionId() == "" {
			return "", fmt.Errorf("agent %s has no terminal yet", sel)
		}
		return a.GetSessionId(), nil
	}
	return sel, nil
}

func (r *runner) agentByID(ctx context.Context, id string) (*avenv1.Agent, error) {
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgents{ListAgents: &avenv1.ListAgentsRequest{}}})
	if err != nil {
		return nil, err
	}
	for _, a := range f.GetAgentList().GetAgents() {
		if a.GetId() == id {
			return a, nil
		}
	}
	return nil, &rpc.Error{Code: avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, Message: fmt.Sprintf("agent %q not found", id)}
}

func (r *runner) terminal(ctx context.Context, sub string, args []string) (int, error) {
	fs := flag.NewFlagSet("terminal "+sub, flag.ContinueOnError)
	switch sub {
	case "list":
		worktree := fs.String("worktree", "", "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		req := &avenv1.ListSessionsRequest{}
		if *worktree != "" {
			wt, err := r.worktreeOf(ctx, *worktree)
			if err != nil {
				return 1, err
			}
			req.WorktreeId = wt.GetId()
		}
		f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: req}})
		if err != nil {
			return 1, err
		}
		list := &avenv1.SessionList{}
		for _, s := range f.GetSessionList().GetSessions() {
			// Closed on purpose: its tab is going away, nothing is left behind.
			if s.GetEndedBy() != avenv1.SessionEndReason_SESSION_END_REASON_CLOSED {
				list.Sessions = append(list.Sessions, s)
			}
		}
		return 0, r.print(list, func(w io.Writer) {
			for _, s := range list.GetSessions() {
				state := "running"
				if s.GetState() == avenv1.SessionState_SESSION_STATE_EXITED {
					state = fmt.Sprintf("exited %d", s.GetExitCode())
				}
				fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", s.GetId(), orDash(s.GetAgentId()), state, orDash(oneLine(s.GetTitle())), oneLine(s.GetCwd()))
			}
		})
	case "read":
		lines := fs.Int("lines", 50, "")
		raw := fs.Bool("raw", false, "")
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		// No argument reads this terminal; an empty one is refused.
		sel := "current"
		if len(pos) > 0 {
			if sel, err = one(pos, "terminal"); err != nil {
				return 1, err
			}
		}
		id, err := r.sessionOf(ctx, sel)
		if err != nil {
			return 1, err
		}
		// The rendered screen by default; --raw strips escapes from the
		// raw output instead (and so does a daemon that cannot render).
		req := &avenv1.ReadSessionTailRequest{SessionId: id, Screen: !*raw, ScrollbackLines: uint32(max(*lines, 0))}
		f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionTail{ReadSessionTail: req}})
		if err != nil {
			return 1, err
		}
		o := f.GetSessionOutput()
		text := ScreenText(o, *lines)
		return 0, r.print(map[string]any{"sessionId": id, "text": text, "rendered": o.GetRendered(), "altScreen": o.GetAltScreen(),
			"seq": o.GetSeq(), "exited": o.GetExited(), "exitCode": o.GetExitCode()},
			func(w io.Writer) { fmt.Fprintln(w, text) })
	case "log":
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		sel, err := one(pos, "terminal")
		if err != nil {
			return 1, err
		}
		id, err := r.sessionOf(ctx, sel)
		if err != nil {
			return 1, err
		}
		f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionLog{ReadSessionLog: &avenv1.ReadSessionLogRequest{SessionId: id}}})
		if err != nil {
			return 1, err
		}
		l := f.GetSessionLog()
		return 0, r.print(map[string]any{"path": l.GetPath(), "bytes": l.GetBytes(), "rotated": l.GetRotated()},
			func(w io.Writer) { fmt.Fprintln(w, l.GetPath()) })
	case "send":
		text := fs.String("text", "", "")
		enter := fs.Bool("enter", true, "")
		noEnter := fs.Bool("no-enter", false, "")
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		sel, err := one(pos, "terminal")
		if err != nil {
			return 1, err
		}
		if _, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_TerminalSend{TerminalSend: &avenv1.TerminalSend{
			SessionId: sel, Text: *text, Enter: *enter && !*noEnter,
		}}}); err != nil {
			return 1, err
		}
		return 0, r.print(map[string]any{"ok": true}, func(io.Writer) {})
	case "wait":
		forWhat := fs.String("for", "exit", "")
		pattern := fs.String("pattern", "", "")
		quietMS := fs.Int("quiet-ms", 3000, "")
		timeout := fs.Int("timeout", 600, "")
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		sel, err := one(pos, "terminal")
		if err != nil {
			return 1, err
		}
		id, err := r.sessionOf(ctx, sel)
		if err != nil {
			return 1, err
		}
		var re *regexp.Regexp
		switch *forWhat {
		case "exit", "quiet":
		case "regex":
			if *pattern == "" {
				return 1, &usageError{"--for regex needs --pattern"}
			}
			if re, err = regexp.Compile(*pattern); err != nil {
				return 1, &usageError{"--pattern: " + err.Error()}
			}
		default:
			return 1, &usageError{"--for is exit, quiet or regex"}
		}
		res, err := r.wait(ctx, id, *forWhat, re, time.Duration(*quietMS)*time.Millisecond, time.Duration(*timeout)*time.Second)
		if err != nil {
			return 1, err
		}
		code := 0
		if !res.Met {
			code = exitTimeout
		}
		return code, r.print(res, func(w io.Writer) {
			if res.Met {
				fmt.Fprintln(w, res.Reason)
			} else {
				fmt.Fprintln(r.env.Stderr, "aven: timed out waiting for", *forWhat)
			}
		})
	case "open":
		worktree := fs.String("worktree", "current", "")
		cmd := fs.String("cmd", "", "")
		title := fs.String("title", "", "")
		cwd := fs.String("cwd", "", "")
		keep := fs.Bool("keep", false, "")
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		if len(pos) > 0 {
			return 1, &usageError{"terminal open takes no arguments: pass the command with --cmd"}
		}
		// A relative --cwd is from where aven runs; the daemon keeps it
		// inside the worktree.
		if *cwd != "" && !filepath.IsAbs(*cwd) {
			if wd, err := os.Getwd(); err == nil {
				*cwd = filepath.Join(wd, *cwd)
			}
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_OpenTerminal{OpenTerminal: &avenv1.OpenTerminal{
			WorktreeId: *worktree, Command: *cmd, Title: *title, Cwd: *cwd, Keep: *keep,
		}}})
		if err != nil {
			return 1, err
		}
		s := f.GetSession()
		return 0, r.print(s, func(w io.Writer) {
			where := "beside this terminal"
			if s.GetParentSessionId() == "" {
				where = "as a new tab"
			}
			fmt.Fprintf(w, "Opened %s in %s (%s)\n", s.GetId(), oneLine(s.GetCwd()), where)
		})
	case "close":
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		sel, err := one(pos, "terminal")
		if err != nil {
			return 1, err
		}
		if _, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_KillSession{KillSession: &avenv1.KillSessionRequest{SessionId: sel}}}); err != nil {
			return 1, err
		}
		self := sel == "current" || sel == r.env.SessionID || (r.env.AgentID != "" && sel == r.env.AgentID)
		return 0, r.print(map[string]any{"ok": true}, func(w io.Writer) {
			if self {
				fmt.Fprintln(w, closingSelf)
			} else {
				fmt.Fprintf(w, "Closed %s\n", sel)
			}
		})
	}
	return 1, &usageError{fmt.Sprintf("unknown command terminal %q", sub)}
}

func (r *runner) worktreeOf(ctx context.Context, sel string) (*avenv1.Worktree, error) {
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListWorktrees{ListWorktrees: &avenv1.ListWorktreesRequest{}}})
	if err != nil {
		return nil, err
	}
	if sel == "current" {
		if r.env.SessionID == "" {
			return nil, errors.New("not in an Aven terminal: name the worktree")
		}
		s, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}})
		if err != nil {
			return nil, err
		}
		for _, x := range s.GetSessionList().GetSessions() {
			if x.GetId() == r.env.SessionID {
				sel = x.GetWorktreeId()
			}
		}
	}
	return orchestration.MatchWorktree(f.GetWorktreeList().GetWorktrees(), sel)
}

// terminal wait --for regex renders the screen at most every waitRender,
// with waitScrollback lines above it.
const (
	waitRender     = 250 * time.Millisecond
	waitScrollback = 200
)

// WaitResult is terminal wait's answer.
type WaitResult struct {
	Met      bool   `json:"met"`
	Reason   string `json:"reason"`
	ExitCode *int32 `json:"exitCode,omitempty"`
}

// wait follows the terminal's new output (attach_session from its current
// end) until the condition holds or timeout passes.
//
// A regex is matched two ways: against the new output as written (escapes
// stripped), and against the rendered screen, so text a full-screen
// program draws with cursor moves matches too. The screen holds text from
// before the wait, so a screen match counts only when the pattern matches
// more often than it did (the fewest times seen since the wait started).
// The screen is rendered at most every waitRender while output comes.
func (r *runner) wait(ctx context.Context, id, forWhat string, re *regexp.Regexp, quiet, timeout time.Duration) (*WaitResult, error) {
	req := &avenv1.ReadSessionTailRequest{SessionId: id, MaxBytes: 1}
	if re != nil {
		req.Screen, req.ScrollbackLines = true, waitScrollback
	}
	f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionTail{ReadSessionTail: req}})
	if err != nil {
		return nil, err
	}
	// screenSeen: the fewest screen matches seen; -1 when the daemon does
	// not render.
	screenSeen := -1
	if o := f.GetSessionOutput(); re != nil && o.GetRendered() {
		screenSeen = len(re.FindAllStringIndex(o.GetText(), -1))
	}
	if o := f.GetSessionOutput(); o.GetExited() {
		code := o.GetExitCode()
		if forWhat == "exit" || forWhat == "quiet" {
			return &WaitResult{Met: true, Reason: fmt.Sprintf("exited with code %d", code), ExitCode: &code}, nil
		}
		return &WaitResult{Reason: "the terminal has exited", ExitCode: &code}, nil
	}
	// A connection of its own: the stream is read until the wait ends.
	c, err := dial(ctx, r.env.Socket)
	if err != nil {
		return nil, err
	}
	defer c.close()
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	sid, err := c.send(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_AttachSession{AttachSession: &avenv1.AttachSessionRequest{
		SessionId: id, AfterSeq: f.GetSessionOutput().GetSeq(),
	}}})
	if err != nil {
		return nil, err
	}
	type frame struct {
		f   *avenv1.ServerFrame
		err error
	}
	frames := make(chan frame, 16)
	go func() {
		for {
			f, err := c.next(ctx, sid)
			frames <- frame{f, err}
			if err != nil || f.GetEnd() {
				return
			}
		}
	}()
	var quietC <-chan time.Time
	var qt *time.Timer
	if forWhat == "quiet" {
		qt = time.NewTimer(quiet)
		defer qt.Stop()
		quietC = qt.C
	}
	var renderC <-chan time.Time
	var buf strings.Builder
	for {
		select {
		case <-renderC:
			renderC = nil
			f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadSessionTail{ReadSessionTail: &avenv1.ReadSessionTailRequest{
				SessionId: id, Screen: true, ScrollbackLines: waitScrollback,
			}}})
			if err != nil {
				if ctx.Err() != nil {
					return &WaitResult{Reason: "timeout"}, nil
				}
				return nil, err
			}
			ms := re.FindAllString(f.GetSessionOutput().GetText(), -1)
			if len(ms) > screenSeen {
				return &WaitResult{Met: true, Reason: "matched " + strings.TrimSpace(ms[len(ms)-1])}, nil
			}
			screenSeen = len(ms)
		case <-quietC:
			return &WaitResult{Met: true, Reason: fmt.Sprintf("quiet for %s", quiet)}, nil
		case fr := <-frames:
			if fr.err != nil {
				if ctx.Err() != nil {
					return &WaitResult{Reason: "timeout"}, nil
				}
				return nil, fr.err
			}
			o := fr.f.GetSessionOutput()
			if len(o.GetData()) > 0 {
				if qt != nil {
					qt.Reset(quiet)
				}
				if re != nil {
					buf.Write(o.GetData())
					text := StripANSI(buf.String())
					if m := re.FindString(text); m != "" {
						return &WaitResult{Met: true, Reason: "matched " + strings.TrimSpace(m)}, nil
					}
					if screenSeen >= 0 && renderC == nil {
						renderC = time.After(waitRender)
					}
					if buf.Len() > 256<<10 {
						s := buf.String()
						buf.Reset()
						buf.WriteString(s[len(s)-64<<10:])
					}
				}
			}
			if o.GetExited() || fr.f.GetEnd() {
				code := o.GetExitCode()
				if forWhat == "regex" {
					return &WaitResult{Reason: "the terminal exited", ExitCode: &code}, nil
				}
				return &WaitResult{Met: true, Reason: fmt.Sprintf("exited with code %d", code), ExitCode: &code}, nil
			}
		case <-ctx.Done():
			return &WaitResult{Reason: "timeout"}, nil
		}
	}
}

// ---- agent

func (r *runner) agent(ctx context.Context, sub string, args []string) error {
	fs := flag.NewFlagSet("agent "+sub, flag.ContinueOnError)
	switch sub {
	case "list":
		worktree := fs.String("worktree", "", "")
		mine := fs.Bool("mine", false, "")
		if _, err := parse(fs, args); err != nil {
			return err
		}
		req := &avenv1.ListAgentsRequest{}
		if *worktree != "" {
			wt, err := r.worktreeOf(ctx, *worktree)
			if err != nil {
				return err
			}
			req.WorktreeId = wt.GetId()
		}
		f, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgents{ListAgents: req}})
		if err != nil {
			return err
		}
		list := f.GetAgentList()
		if *mine {
			kept := &avenv1.AgentList{}
			for _, a := range list.GetAgents() {
				if a.GetParentAgentId() != "" && a.GetParentAgentId() == r.env.AgentID {
					kept.Agents = append(kept.Agents, a)
				}
			}
			list = kept
		}
		return r.print(list, func(w io.Writer) {
			for _, a := range list.GetAgents() {
				fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", a.GetId(), a.GetKind(), statusName(a.GetStatus()), orDash(a.GetSessionId()), orDash(a.GetWorktreeId()))
			}
		})
	case "status":
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		id, err := one(pos, "agent")
		if err != nil {
			return err
		}
		a, err := r.agentByID(ctx, id)
		if err != nil {
			return err
		}
		return r.print(a, func(w io.Writer) {
			fmt.Fprintf(w, "%s %s: %s", a.GetId(), a.GetKind(), statusName(a.GetStatus()))
			if a.GetStatusDetail() != "" {
				fmt.Fprintf(w, " (%s)", oneLine(a.GetStatusDetail()))
			}
			fmt.Fprintf(w, "\nterminal %s, worktree %s\n", orDash(a.GetSessionId()), orDash(a.GetWorktreeId()))
		})
	case "start":
		worktree := fs.String("worktree", "current", "")
		kind := fs.String("kind", "", "")
		profile := fs.String("profile", "", "")
		prompt := fs.String("prompt", "", "")
		promptFile := fs.String("prompt-file", "", "")
		keep := fs.Bool("keep", false, "")
		name := fs.String("name", "", "")
		if _, err := parse(fs, args); err != nil {
			return err
		}
		if *kind == "" && *profile == "" {
			*kind = "claude-code"
		}
		if *promptFile != "" {
			b, err := r.env.ReadFile(*promptFile)
			if err != nil {
				return err
			}
			*prompt = string(b)
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StartAgent{StartAgent: &avenv1.StartAgentRequest{
			WorktreeId: *worktree, Kind: *kind, Profile: *profile, Prompt: *prompt, Keep: *keep, Name: *name,
		}}})
		if err != nil {
			return err
		}
		a := f.GetAgent()
		return r.print(a, func(w io.Writer) { fmt.Fprintf(w, "Started %s (terminal %s)\n", a.GetId(), orDash(a.GetSessionId())) })
	case "stop":
		pos, err := parse(fs, args)
		if err != nil {
			return err
		}
		id, err := one(pos, "agent")
		if err != nil {
			return err
		}
		if _, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StopAgent{StopAgent: &avenv1.StopAgentRequest{AgentId: id}}}); err != nil {
			return err
		}
		self := id == "current" || (r.env.AgentID != "" && id == r.env.AgentID)
		return r.print(map[string]any{"ok": true}, func(w io.Writer) {
			if self {
				fmt.Fprintln(w, closingSelf)
			} else {
				fmt.Fprintf(w, "Stopped %s\n", id)
			}
		})
	}
	return &usageError{fmt.Sprintf("unknown command agent %q", sub)}
}

// ---- orchestration

func (r *runner) orchestration(ctx context.Context, sub string, args []string) (int, error) {
	fs := flag.NewFlagSet("orchestration "+sub, flag.ContinueOnError)
	send := func(m *avenv1.SendOrchestrationMessage) error {
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_SendMessage{SendMessage: m}})
		if err != nil {
			return err
		}
		msg := f.GetOrchestrationMessage()
		return r.print(msg, func(w io.Writer) { fmt.Fprintf(w, "Sent %s\n", msg.GetId()) })
	}
	switch sub {
	case "worker-start":
		specFile := fs.String("spec-file", "", "")
		spec := fs.String("spec", "", "")
		title := fs.String("task-title", "", "")
		worktree := fs.String("worktree", "new", "")
		name := fs.String("name", "", "")
		base := fs.String("base-branch", "", "")
		project := fs.String("project", "", "")
		agent := fs.String("agent", "", "")
		keep := fs.Bool("keep", false, "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		if *specFile != "" {
			b, err := r.env.ReadFile(*specFile)
			if err != nil {
				return 1, err
			}
			*spec = string(b)
		}
		if *title == "" {
			return 1, &usageError{"worker-start needs --task-title"}
		}
		if strings.TrimSpace(*spec) == "" {
			return 1, &usageError{"worker-start needs --spec-file or --spec"}
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_WorkerStart{WorkerStart: &avenv1.WorkerStart{
			TaskTitle: *title, Spec: *spec, Worktree: *worktree, Name: *name, BaseBranch: *base, ProjectId: *project, Agent: *agent, Keep: *keep,
		}}})
		if err != nil {
			return 1, err
		}
		d := f.GetDispatch()
		if d.GetCoordinatorAgentId() == "" {
			// Aven types notices only into agents it started; it cannot
			// wake a CLI run by hand in a plain terminal.
			fmt.Fprintln(r.env.Stderr, "This terminal is not an agent Aven started, so Aven will not type a notice into it. Run `aven orchestration check --wait` to wait for the worker's messages.")
		}
		return 0, r.print(d, func(w io.Writer) {
			fmt.Fprintf(w, "Started worker %s for dispatch %s in worktree %s\n", d.GetWorkerAgentId(), d.GetId(), d.GetWorktreeId())
		})
	case "send":
		to := fs.String("to", "", "")
		subject := fs.String("subject", "", "")
		body := fs.String("body", "", "")
		typ := fs.String("type", "message", "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		t, ok := map[string]avenv1.OrchestrationMessageType{
			"message":    avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_MESSAGE,
			"escalation": avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_ESCALATION,
			"question":   avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_QUESTION,
		}[*typ]
		if !ok {
			return 1, &usageError{"--type is message, question or escalation"}
		}
		return 0, send(&avenv1.SendOrchestrationMessage{Type: t, To: *to, Subject: *subject, Body: *body})
	case "ask":
		question := fs.String("question", "", "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		if *question == "" {
			return 1, &usageError{"ask needs --question"}
		}
		return 0, send(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_QUESTION, Subject: firstLine(*question), Body: *question})
	case "reply":
		id := fs.String("id", "", "")
		body := fs.String("body", "", "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		if *id == "" || *body == "" {
			return 1, &usageError{"reply needs --id and --body"}
		}
		return 0, send(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_REPLY, ReplyTo: *id, Body: *body})
	case "worker-done":
		summary := fs.String("summary", "", "")
		report := fs.String("report", "", "")
		failed := fs.Bool("failed", false, "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		if *summary == "" {
			return 1, &usageError{"worker-done needs --summary"}
		}
		return 0, send(&avenv1.SendOrchestrationMessage{Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE, Body: *summary, ReportPath: *report, Failed: *failed})
	case "check":
		wait := fs.Bool("wait", false, "")
		timeout := fs.Int("timeout", 600, "")
		all := fs.Bool("all", false, "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		deadline := time.Now().Add(time.Duration(*timeout) * time.Second)
		for {
			// Peek, print, then mark read: a check that dies before its
			// output is written leaves the messages unread.
			f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_CheckMessages{CheckMessages: &avenv1.CheckOrchestrationMessages{All: *all, Peek: true}}})
			if err != nil {
				return 1, err
			}
			list := f.GetOrchestrationMessageList()
			if len(list.GetMessages()) > 0 || !*wait || time.Now().After(deadline) {
				code := 0
				if *wait && len(list.GetMessages()) == 0 {
					code = exitTimeout
				}
				if err := r.print(list, func(w io.Writer) { printMessages(w, list.GetMessages()) }); err != nil {
					return 1, err
				}
				var unread []string
				for _, m := range list.GetMessages() {
					if !m.GetRead() {
						unread = append(unread, m.GetId())
					}
				}
				if len(unread) > 0 {
					if _, err := r.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_MarkOrchestrationMessagesRead{MarkOrchestrationMessagesRead: &avenv1.MarkOrchestrationMessagesReadRequest{MessageIds: unread}}}); err != nil {
						return 1, err
					}
				}
				return code, nil
			}
			select {
			case <-ctx.Done():
				return 1, ctx.Err()
			case <-time.After(2 * time.Second):
			}
		}
	case "list":
		all := fs.Bool("all", false, "")
		if _, err := parse(fs, args); err != nil {
			return 1, err
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_ListDispatches{ListDispatches: &avenv1.ListDispatchesRequest{All: *all}}})
		if err != nil {
			return 1, err
		}
		list := f.GetDispatchList()
		return 0, r.print(list, func(w io.Writer) {
			for _, d := range list.GetDispatches() {
				fmt.Fprintf(w, "%s\t%s\t%s\t%s\t%s\n", d.GetId(), dispatchStatus(d.GetStatus()), d.GetWorkerAgentId(), d.GetWorktreeId(), oneLine(d.GetTaskTitle()))
			}
		})
	case "stop":
		pos, err := parse(fs, args)
		if err != nil {
			return 1, err
		}
		id, err := one(pos, "dispatch")
		if err != nil {
			return 1, err
		}
		f, err := r.command(ctx, &avenv1.AgentCommandRequest{Command: &avenv1.AgentCommandRequest_StopDispatch{StopDispatch: &avenv1.StopDispatchRequest{DispatchId: id}}})
		if err != nil {
			return 1, err
		}
		d := f.GetDispatch()
		return 0, r.print(d, func(w io.Writer) { fmt.Fprintf(w, "Dispatch %s is %s\n", d.GetId(), dispatchStatus(d.GetStatus())) })
	}
	return 1, &usageError{fmt.Sprintf("unknown command orchestration %q", sub)}
}

func printMessages(w io.Writer, list []*avenv1.OrchestrationMessage) {
	if len(list) == 0 {
		fmt.Fprintln(w, "No messages.")
		return
	}
	// Agents wrote these: nothing in them may reach the terminal as an
	// escape sequence or control character.
	for _, m := range list {
		from := m.GetFromAgentId()
		if from == "" {
			from = m.GetFromSessionId()
		}
		if m.GetFromUser() {
			from = "the user"
		}
		fmt.Fprintf(w, "%s %s from %s", CleanText(m.GetId()), messageType(m.GetType()), orDash(CleanText(from)))
		if m.GetDispatchId() != "" {
			fmt.Fprintf(w, " (dispatch %s)", CleanText(m.GetDispatchId()))
		}
		subject := CleanText(m.GetSubject())
		fmt.Fprintf(w, "\n  %s\n", strings.ReplaceAll(subject, "\n", " "))
		if b := strings.TrimSpace(CleanText(m.GetBody())); b != "" && b != subject {
			fmt.Fprintf(w, "  %s\n", strings.ReplaceAll(b, "\n", "\n  "))
		}
		if m.GetReportPath() != "" {
			fmt.Fprintf(w, "  Report: %s\n", CleanText(m.GetReportPath()))
		}
	}
}

// ---- skills

func (r *runner) skills(sub string, args []string) error {
	switch sub {
	case "", "list":
		for _, s := range skills.All() {
			fmt.Fprintf(r.env.Stdout, "%s\t%s\n", s.Name, s.Description)
		}
		return nil
	case "get":
		name, err := one(args, "skill (aven-cli or orchestration)")
		if err != nil {
			return err
		}
		s, ok := skills.Get(name)
		if !ok {
			return &usageError{fmt.Sprintf("no skill %q (aven-cli, orchestration)", name)}
		}
		fmt.Fprint(r.env.Stdout, s.Body)
		return nil
	}
	return &usageError{fmt.Sprintf("unknown command skills %q", sub)}
}

// ---- text helpers

var ansiRE = regexp.MustCompile(`\x1b\[[0-9;?<=>!]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[PX^_][^\x1b]*\x1b\\|\x1b[@-Z\\-_]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]`)

// StripANSI removes escape sequences and control characters but newline
// and carriage return, then applies carriage returns within each line (the
// text after the last CR wins, as a terminal shows it for redrawn lines).
func StripANSI(s string) string {
	s = ansiRE.ReplaceAllString(s, "")
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		l = strings.TrimSuffix(l, "\r")
		if j := strings.LastIndexByte(l, '\r'); j >= 0 {
			l = l[j+1:]
		}
		lines[i] = strings.TrimRight(l, " ")
	}
	return strings.Join(lines, "\n")
}

// CleanText makes text from others safe to print to a terminal: escape
// sequences go, and so does every C0 and C1 control character but newline
// and tab (carriage returns too: they would let text overwrite a line).
// Invalid UTF-8 is replaced.
func CleanText(s string) string {
	s = ansiRE.ReplaceAllString(strings.ToValidUTF8(s, "\uFFFD"), "")
	return strings.Map(func(r rune) rune {
		switch {
		case r == '\n' || r == '\t':
			return r
		case r < 0x20, r == 0x7f, r >= 0x80 && r <= 0x9f:
			return -1
		}
		return r
	}, s)
}

// ScreenText is the last n lines of a read_session_tail answer: the
// rendered screen when the daemon rendered it, else the raw output with
// escapes stripped.
func ScreenText(o *avenv1.SessionOutput, n int) string {
	if o.GetRendered() {
		return LastLines(o.GetText(), n)
	}
	return LastLines(StripANSI(string(o.GetData())), n)
}

// LastLines returns the last n lines of s, without trailing blank lines.
func LastLines(s string, n int) string {
	lines := strings.Split(strings.TrimRight(s, "\n "), "\n")
	if n > 0 && len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

// oneLine is CleanText on one line, for list columns.
func oneLine(s string) string {
	return strings.NewReplacer("\n", " ", "\t", " ").Replace(CleanText(s))
}

func orDash(s string) string {
	if s == "" {
		return "-"
	}
	return s
}

func firstLine(s string) string {
	l, _, _ := strings.Cut(strings.TrimSpace(s), "\n")
	if len(l) > 120 {
		l = l[:117] + "..."
	}
	return l
}

func statusName(st avenv1.AgentStatus) string {
	return strings.ToLower(strings.TrimPrefix(st.String(), "AGENT_STATUS_"))
}

func dispatchStatus(st avenv1.DispatchStatus) string {
	return strings.ToLower(strings.TrimPrefix(st.String(), "DISPATCH_STATUS_"))
}

func messageType(t avenv1.OrchestrationMessageType) string {
	return strings.ReplaceAll(strings.ToLower(strings.TrimPrefix(t.String(), "ORCHESTRATION_MESSAGE_TYPE_")), "_", "-")
}

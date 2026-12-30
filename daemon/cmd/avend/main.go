// Command avend is the Aven daemon. It runs on the host and on every remote
// machine, and owns terminals, worktrees, agents, files and ports there.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/access"
	"github.com/tiennt235/aven/daemon/internal/agentcli"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/assistant"
	"github.com/tiennt235/aven/daemon/internal/board"
	"github.com/tiennt235/aven/daemon/internal/chat"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/files"
	"github.com/tiennt235/aven/daemon/internal/github"
	"github.com/tiennt235/aven/daemon/internal/handoff"
	"github.com/tiennt235/aven/daemon/internal/interactions"
	"github.com/tiennt235/aven/daemon/internal/knowledge"
	"github.com/tiennt235/aven/daemon/internal/machines"
	"github.com/tiennt235/aven/daemon/internal/orchestration"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/ports"
	"github.com/tiennt235/aven/daemon/internal/projects"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/runcmd"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/shellenv"
	"github.com/tiennt235/aven/daemon/internal/skills"
	"github.com/tiennt235/aven/daemon/internal/stats"
	"github.com/tiennt235/aven/daemon/internal/store"
	"github.com/tiennt235/aven/daemon/internal/telegram"
	"github.com/tiennt235/aven/daemon/internal/usage"
	"github.com/tiennt235/aven/daemon/internal/version"
)

// withoutUpgrade, set with -ldflags "-X main.withoutUpgrade=1", builds an
// avend that answers upgrade_daemon UNIMPLEMENTED like one from before the
// call (v0.5.18 and older). Tests of the remote update path use it.
var withoutUpgrade string

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "avend:", err)
		os.Exit(1)
	}
}

func run(args []string) error {
	cmd := "serve"
	if len(args) > 0 && args[0] != "" && args[0][0] != '-' {
		cmd, args = args[0], args[1:]
	}
	switch cmd {
	case "serve":
		return serve(args)
	case "proxy":
		return machines.RunProxy(args)
	case "open":
		if err := ports.RunOpen(args); err != nil {
			// The reason is on stderr already: only the exit status.
			os.Exit(1)
		}
		return nil
	case "hook":
		// Never fail the agent because reporting failed.
		_ = agents.RunHook(args, os.Stdout)
		return nil
	case "statusline":
		// Claude Code's statusLine command in Aven sessions; never fails it.
		_ = usage.RunStatusline(args, os.Stdin, os.Stdout)
		return nil
	case "mcp":
		// The assistant's MCP server, started by the agent CLI of a run.
		return assistant.RunMCP(args)
	case "cli":
		// The aven command (the shim in every session's PATH runs this).
		os.Exit(agentcli.Run(context.Background(), args, agentcli.EnvFromOS()))
		return nil
	case "project", "worktree", "terminal", "agent", "orchestration", "board", "skills", "access", "telegram", "daemon":
		os.Exit(agentcli.Run(context.Background(), append([]string{cmd}, args...), agentcli.EnvFromOS()))
		return nil
	case "version":
		if len(args) > 0 && args[0] == "--json" {
			// What upgrade_daemon checks a new binary by (handoff.Check).
			return json.NewEncoder(os.Stdout).Encode(handoff.Self())
		}
		fmt.Printf("avend %s (protocol %d, %s/%s)\n", version.Version, version.Protocol, runtime.GOOS, runtime.GOARCH)
		return nil
	default:
		return fmt.Errorf("unknown command %q (commands: serve, proxy, open, hook, statusline, mcp, cli, project, worktree, terminal, agent, orchestration, skills, access, telegram, daemon, version)", cmd)
	}
}

// serveOptions are serve's flags.
type serveOptions struct {
	args                                            []string
	socket, dbPath, worktreeRoot, binaryDir, webDir string
	self                                            string
	verbose, remote                                 bool
	// binaryDirSet: --binary-dir was given; otherwise it follows self.
	binaryDirSet bool
}

// setSelf makes path the daemon's own binary, and the default binary dir
// follow it.
func (o *serveOptions) setSelf(path string) {
	o.self = path
	if !o.binaryDirSet {
		// Dev: daemon/bin/host/avend next to daemon/bin/<os>-<arch>/.
		// Packaged app: resources/bin/host/avend next to resources/bin/<os>-<arch>/.
		o.binaryDir = filepath.Dir(filepath.Dir(path))
	}
}

func serve(args []string) error {
	// The environment as started: a hand-off passes it on unchanged, and
	// the new build applies the login shell's PATH and the shims itself.
	origEnv := os.Environ()
	started := time.Now()
	o, resumeFile, err := parseServe(args)
	if err != nil {
		return err
	}
	level := slog.LevelInfo
	if o.verbose {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))

	// Taking over from an older build (upgrade_daemon): its state names the
	// descriptors it kept open for us, which must survive the clean-up of
	// inherited ones below.
	var resume *handoff.State
	var resumeErr error
	if resumeFile != "" {
		resume, resumeErr = handoff.Read(resumeFile)
	}
	// Kept descriptors are close-on-exec again from here; ones that are not
	// open as the old build left them are dropped from the state.
	handoff.KeepOnly(resume, closeInheritedFDs(handoff.FDs(resume)))
	if resumeErr != nil {
		// The kept descriptors are unknown, so they were just closed: the
		// old build's terminals are gone. Start as after a restart.
		log.Error("hand-off state unreadable; starting without it", "err", resumeErr)
	}
	if resume != nil && resume.Installed != "" {
		// This process runs from a copy of the new binary (handoff.Check):
		// be the installed one, which stays.
		o.setSelf(resume.Installed)
	}
	if !rpc.IsPipe(o.socket) {
		handoff.Cleanup(filepath.Dir(o.socket), started)
	}

	retries := 0
	for {
		next, err := serveOnce(o, log, resume)
		if next == nil {
			if err != nil {
				// Timestamped in the log; main also prints it to stderr.
				log.Error("avend stopped", "err", err)
			}
			return err
		}
		if err != nil {
			// Start-up failed after taking terminals over: they are in
			// next. Try again (carryOver).
			if retries == len(startRetries) {
				log.Error("avend stopped; the terminals it took over end with it", "err", err)
				return err
			}
			wait := startRetries[retries]
			retries++
			log.Error("start-up failed; keeping the terminals and trying again", "err", err, "attempt", retries, "in", wait)
			time.Sleep(wait)
			resume = next
			continue
		}
		retries = 0
		// The service has stopped for a hand-off: become the new build.
		err = execHandoff(o, next, origEnv, log)
		// Only on failure. The terminals are still ours: serve them again
		// from the same state, as this build.
		log.Error("hand-off failed; this build carries on", "err", err)
		os.Remove(next.ToBinary)
		restoreEnv(origEnv)
		next.Lost = append(next.Lost, "the upgrade itself: "+err.Error())
		resume = next
	}
}

// execHandoff writes the state and execs the new binary. It returns only
// when that failed.
func execHandoff(o serveOptions, st *handoff.State, env []string, log *slog.Logger) error {
	dir := filepath.Dir(o.socket)
	if rpc.IsPipe(o.socket) {
		return handoff.ErrUnsupported
	}
	if d, err := time.ParseDuration(os.Getenv("AVEN_TEST_HANDOFF_PAUSE")); err == nil {
		time.Sleep(d) // tests: children may exit after Freeze
	}
	// From here no child is reaped: one that exits now stays a zombie for
	// the new build, which gets its exit code. Ones that ended since
	// Freeze are recorded in the state.
	release := sessions.HoldExits(st.Sessions)
	path, err := handoff.Write(dir, st)
	if err != nil {
		release()
		return err
	}
	argv := append([]string{st.ToBinary, "serve"}, withoutResume(o.args)...)
	argv = append(argv, "--resume-state", path)
	log.Info("handing off", "to", st.ToBinary, "sessions", len(st.Sessions))
	if os.Getenv("AVEN_TEST_HANDOFF_EXEC_FAIL") == "1" {
		err = errors.New("exec refused (test)")
	} else {
		err = handoff.Exec(st.ToBinary, argv, env, handoff.FDs(st))
	}
	os.Remove(path)
	release()
	return err
}

// withoutResume drops a --resume-state flag (and its value) from args.
func withoutResume(args []string) []string {
	out := make([]string, 0, len(args))
	for i := 0; i < len(args); i++ {
		a := args[i]
		switch {
		case a == "--resume-state" || a == "-resume-state":
			i++
		case strings.HasPrefix(a, "--resume-state=") || strings.HasPrefix(a, "-resume-state="):
		default:
			out = append(out, a)
		}
	}
	return out
}

func restoreEnv(env []string) {
	os.Clearenv()
	for _, kv := range env {
		if k, v, ok := strings.Cut(kv, "="); ok {
			os.Setenv(k, v)
		}
	}
}

func parseServe(args []string) (serveOptions, string, error) {
	o := serveOptions{args: args}
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	defaultSock, err := paths.SocketPath()
	if err != nil {
		return o, "", err
	}
	dataDir, err := paths.DataDir()
	if err != nil {
		return o, "", err
	}
	home, _ := os.UserHomeDir()
	fs.StringVar(&o.socket, "socket", defaultSock, `unix socket to listen on (Windows: named pipe, \\.\pipe\...)`)
	fs.StringVar(&o.dbPath, "db", filepath.Join(dataDir, "avend.db"), "SQLite database")
	fs.StringVar(&o.worktreeRoot, "worktree-root", envOr("AVEN_WORKTREE_ROOT", filepath.Join(home, "aven", "workspaces")), "where new worktrees are created")
	self, err := os.Executable()
	if err != nil {
		return o, "", err
	}
	fs.StringVar(&o.binaryDir, "binary-dir", "", "directory with <os>-<arch>/avend builds for remotes (default: two levels above this binary)")
	fs.StringVar(&o.webDir, "web-dir", "", "built web client served to paired devices (default: <binary-dir>/../web, or apps/web/dist in a source checkout)")
	fs.BoolVar(&o.verbose, "v", false, "debug logging")
	fs.BoolVar(&o.remote, "remote", false, "this daemon runs on a remote machine (set by avend proxy): agents may not change anything until the user allows it")
	resume := fs.String("resume-state", "", "take over from the daemon this process replaced (upgrade_daemon; internal)")
	if err := fs.Parse(args); err != nil {
		return o, "", err
	}
	o.binaryDirSet = o.binaryDir != ""
	o.setSelf(self)
	return o, *resume, nil
}

// serveOnce runs the daemon until it stops. It returns a non-nil state
// when it stopped for a hand-off (upgrade_daemon): the sessions are
// detached and the caller execs the new build. resume, when set, is the
// state of the build this process replaced.
//
// When it fails to start after taking terminals over (resume set), it
// returns the error and a state that carries them (terminals, agents,
// setups, the listener) to the next attempt: the caller retries instead
// of exiting, which would end every shell.
func serveOnce(o serveOptions, log *slog.Logger, resume *handoff.State) (*handoff.State, error) {
	socket, dbPath, worktreeRoot, binaryDir, webDir := &o.socket, &o.dbPath, &o.worktreeRoot, &o.binaryDir, &o.webDir
	self := o.self
	dataDir, err := paths.DataDir()
	if err != nil {
		return nil, err
	}
	home, _ := os.UserHomeDir()
	// A GUI-launched app has a minimal PATH; use the login shell's so the
	// user's CLIs (coder, claude, gh, ...) are found.
	shellenv.Apply(log)

	hostname, _ := os.Hostname()
	info := &avenv1.GetInfoResponse{
		Version:         version.Version,
		ProtocolVersion: version.Protocol,
		Hostname:        hostname,
		Os:              runtime.GOOS,
		Arch:            runtime.GOARCH,
		StartedAtUnixMs: time.Now().UnixMilli(),
		HomeDir:         home,
		Pid:             uint32(os.Getpid()),
		BinaryPath:      self,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	// upgrade_daemon stops the daemon with cancel.
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()

	// What fail hands to the next attempt, set as each is created.
	var (
		ln      net.Listener
		proj    *projects.Service
		terms   *sessions.Manager
		ag      *agents.Service
		adopted bool
		lost    []string
	)
	// fail names the start-up step that failed and, in a process that
	// took terminals over, carries them to the next attempt (see above).
	// Call it before returning: the deferred Closes below would end the
	// sessions.
	fail := func(step string, err error) (*handoff.State, error) {
		err = fmt.Errorf("%s: %w", step, err)
		if resume == nil {
			return nil, err
		}
		next := carryOver(resume, ln, proj, terms, ag, adopted, lost, log)
		return next, err
	}

	// The local socket: a hand-off passes its listener on, so clients
	// queue on it while the new build starts instead of failing to connect.
	if resume != nil && resume.Listener >= 0 {
		if ln, err = handoff.Listener(resume.Listener); err != nil {
			log.Error("hand-off listener unusable; listening again", "err", err)
			handoff.CloseFD(resume.Listener)
		}
		resume.Listener = -1 // adopted or closed
	}
	if ln == nil && !rpc.IsPipe(*socket) {
		if ln, err = rpc.ListenUnix(*socket); errors.Is(err, rpc.ErrAlreadyRunning) {
			return fail("listening", fmt.Errorf("%w: %s", err, *socket))
		} else if err != nil {
			return fail("listening", err)
		}
	}
	if ln != nil {
		defer ln.Close()
	}

	db, err := store.Open(*dbPath)
	if err != nil {
		return fail("opening the database", err)
	}
	defer db.Close()

	bus := events.New()
	// Setup scripts run as ordinary terminal sessions, so users can watch
	// them in the worktree's terminal tabs. terms is assigned just below;
	// RunSetup only runs on create_worktree calls, after serving starts.
	runSetup := func(ctx context.Context, wt *avenv1.Worktree, cmd projects.SetupCommand) (string, <-chan int, error) {
		sess, err := terms.Create(context.WithoutCancel(ctx), sessions.CreateOptions{
			WorktreeID: wt.GetId(),
			Argv:       cmd.Argv,
			Env:        cmd.Env,
			Title:      "setup",
		})
		if err != nil {
			return "", nil, err
		}
		done := make(chan int, 1)
		go func() {
			code, err := terms.Wait(context.Background(), sess.GetId())
			if err != nil {
				code = -1
			}
			done <- code
		}()
		return sess.GetId(), done, nil
	}
	proj, err = projects.New(ctx, db, bus, projects.Options{WorktreeRoot: *worktreeRoot, RunSetup: runSetup, HomeDir: home, LogoDir: filepath.Join(dataDir, "project-logos")})
	if err != nil {
		proj = nil
		return fail("starting projects", err)
	}
	defer proj.Close()
	go proj.RunActivity(ctx)
	terms = sessions.New(bus, proj)
	terms.SetLogDir(filepath.Join(dataDir, "logs", "sessions"))
	terms.OnActivity(func(id string) { proj.TouchWorktree(id, projects.ActivityTerminal) })
	defer terms.Close() // does nothing after a hand-off
	var agentsResume *agents.HandoffState
	if resume != nil {
		lost = append(lost, resume.Lost...)
		lost = append(lost, terms.Adopt(resume.Sessions)...)
		adopted = true
		lost = append(lost, proj.ResumeSetups(resume.Setups, func(sessionID string) <-chan int {
			if _, err := terms.Get(sessionID); err != nil {
				return nil
			}
			done := make(chan int, 1)
			go func() {
				code, err := terms.Wait(context.Background(), sessionID)
				if err != nil {
					code = -1
				}
				done <- code
			}()
			return done
		})...)
		agentsResume = resume.Agents
		if agentsResume == nil {
			agentsResume = &agents.HandoffState{}
		}
	}
	go terms.RunLogCleanup(ctx)
	ag, err = agents.New(ctx, db, bus, terms, agents.Options{AvendPath: self, SocketPath: *socket, Worktrees: proj, Setups: proj, Resume: agentsResume})
	if err != nil {
		ag = nil
		return fail("starting agents", err)
	}
	if resume != nil {
		lost = append(lost, ag.Lost()...)
		info.LastHandoff = &avenv1.DaemonHandoff{FromVersion: resume.FromVersion, AtUnixMs: resume.AtUnixMs, Lost: lost}
		log.Info("took over from the previous build", "from", resume.FromVersion, "sessions", len(resume.Sessions), "lost", lost)
		if err := testFailAfterTakeover(); err != nil {
			return fail("taking over", err)
		}
	}
	// Runs before terms.Close: agents whose sessions the shutdown ends stay
	// resumable ("ended by restart") instead of exiting with SIGHUP's code.
	defer ag.Shutdown()

	// Who acted on which terminal, agent or dispatch, for the project
	// graph: in memory only, the newest 500 per project.
	inter := interactions.New(bus, interactions.Lookup{
		SessionWorktree: func(id string) string {
			if s, err := terms.Get(id); err == nil {
				return s.GetWorktreeId()
			}
			return ""
		},
		AgentWorktree: func(ctx context.Context, id string) string {
			if a, err := ag.Get(ctx, id); err == nil {
				return a.GetWorktreeId()
			}
			return ""
		},
		WorktreeProject: func(ctx context.Context, id string) string {
			list, err := proj.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{})
			if err != nil {
				return ""
			}
			for _, wt := range list {
				if wt.GetId() == id {
					return wt.GetProjectId()
				}
			}
			return ""
		},
	})

	// AVEN_GITHUB_URL points avatar fetches elsewhere (integration tests).
	gh := github.New(bus, proj, github.Options{AvatarDir: filepath.Join(dataDir, "cache", "avatars"), AvatarURL: os.Getenv("AVEN_GITHUB_URL")})

	use, err := usage.New(ctx, db, bus, usage.Options{
		Log: log,
		// Usage shows only for CLIs installed here: a past install leaves
		// its session files and login behind.
		Installed: ag.KindInstalled,
		// Tests point live usage at fakes; empty means the vendors' endpoints.
		ClaudeUsageURL: os.Getenv("AVEN_CLAUDE_USAGE_URL"),
		CodexUsageURL:  os.Getenv("AVEN_CODEX_USAGE_URL"),
	})
	if err != nil {
		return fail("starting usage", err)
	}
	chatSvc := chat.New(ag, terms, bus, chat.Options{AttachDir: filepath.Join(dataDir, "attachments"), ContextWindow: use.ContextWindow, OriginRepo: github.OriginRepo})
	brd, err := board.New(ctx, db, bus, board.Options{Agents: ag, Projects: proj, Terminals: terms, Chat: chatSvc, GitHub: gh, PointsAfter: ag.PointsAfter, Log: log})
	if err != nil {
		return fail("starting the board", err)
	}
	// Before the first poll, whose events add and close items.
	brd.Start(ctx)
	go gh.Run(ctx)

	orch, err := orchestration.New(ctx, db, bus, proj, ag, terms, orchestration.Options{Remote: o.remote, Log: log, Interactions: inter, Board: brd})
	if err != nil {
		return fail("starting orchestration", err)
	}
	ag.UseBoard(brd, func(ctx context.Context) bool {
		st, err := orch.Settings(ctx)
		return err == nil && st.GetAllowAgentActions()
	})
	go orch.Run(ctx)
	// Skills the user installed get this build's text. A daemon with its own
	// AVEN_HOME (tests, a second build) leaves the user's files alone.
	if os.Getenv("AVEN_HOME") == "" {
		if wrote, err := skills.Refresh(skills.DirsFromEnv(home)); err != nil {
			log.Warn("agent skills not refreshed", "err", err)
		} else if len(wrote) > 0 {
			log.Info("agent skills refreshed", "paths", wrote)
		}
	}

	web, webFallback := resolveWebDir(*webDir, *binaryDir, dataDir, o.remote, version.Version)
	mach, err := machines.New(ctx, db, bus, machines.Options{BinaryDir: *binaryDir, Version: version.Version, WebDir: web, Log: log})
	if err != nil {
		return fail("starting machines", err)
	}
	defer mach.Close()

	// Transfers reach remote machines through their links.
	fsvc := files.New(bus, files.Options{Remote: mach, OnChange: proj.TouchPath})
	defer fsvc.Close()
	// Images pasted into terminals land in ~/.cache/aven/paste; a week later they go.
	go files.RunPasteCleanup(ctx, home, log)

	// Sessions inherit the daemon's env: URL opens from any terminal or
	// agent reach the client through `avend open`.
	shimDir := filepath.Join(dataDir, "shims")
	if err := agentcli.InstallShim(shimDir, self, *socket); err != nil {
		log.Warn("aven command unavailable", "err", err)
	}
	if err := ports.InstallShims(shimDir, self, *socket); err != nil {
		log.Warn("url shims unavailable", "err", err)
	} else {
		os.Setenv("PATH", shimDir+string(os.PathListSeparator)+os.Getenv("PATH"))
		os.Setenv("BROWSER", ports.BrowserShim(shimDir))
	}
	// Forwards tunnel through machine links.
	psvc := ports.New(bus, proj, terms, ports.Options{Dialer: mach, DB: db})
	go psvc.Run(ctx)
	defer psvc.Close()

	know, err := knowledge.New(ctx, db, bus, proj, knowledge.Options{VaultRoot: filepath.Join(dataDir, "vaults")})
	if err != nil {
		return fail("starting knowledge", err)
	}

	// Sampled only while a client watches.
	mstats := stats.New(stats.Options{Home: home, Roots: func(ctx context.Context) []string {
		list, _ := proj.ListProjects(ctx)
		roots := make([]string, 0, len(list))
		for _, p := range list {
			roots = append(roots, p.GetPath())
		}
		return roots
	}})

	asst, err := assistant.New(ctx, db, assistant.Options{
		AvendPath: self, SocketPath: *socket, RunRoot: filepath.Join(dataDir, "assistant", "runs"),
		Remote: mach, OnRemote: o.remote, Hostname: hostname, OS: runtime.GOOS, Events: bus, Usage: use,
		Interactions: inter,
	})
	if err != nil {
		return fail("starting the assistant", err)
	}
	// Runs outlive their streams; stop them (and their CLIs) on exit.
	defer asst.Close()

	srv := rpc.NewServer(info, log)
	bus.Register(srv)
	proj.Register(srv)
	terms.Register(srv)
	ag.Register(srv)
	chatSvc.Register(srv)
	brd.Register(srv)
	go chatSvc.RunCleanup(ctx, log)
	orch.Register(srv)
	inter.Register(srv)
	gh.Register(srv)
	mach.Register(srv)
	fsvc.Register(srv)
	psvc.Register(srv)
	know.Register(srv)
	asst.Register(srv)
	runcmd.Register(srv, assistant.PlainText)
	use.Register(srv)
	mstats.Register(srv)
	srv.SetRouter(mach)

	// Remote access for the web and mobile companions over the user's VPN.
	acc, err := access.New(ctx, db, bus, srv, access.Options{WebDir: web, WebFallback: webFallback, Preview: fsvc.ServePreview, Log: log})
	if err != nil {
		return fail("starting remote access", err)
	}
	defer acc.Close()
	acc.Register(srv)

	// Telegram bridge: a bot paired with this daemon (docs/specs/telegram.md).
	// AVEN_TELEGRAM_API points it at a fake Bot API and
	// AVEN_TELEGRAM_TOKEN_FILE keeps the token out of the keychain
	// (integration tests).
	tgOpts := telegram.Options{
		DataDir: dataDir, APIBase: os.Getenv("AVEN_TELEGRAM_API"), Events: bus, Assistant: asst, Interactions: inter,
		OpenURL: acc.URL, Hostname: hostname, Log: log,
	}
	if f := os.Getenv("AVEN_TELEGRAM_TOKEN_FILE"); f != "" {
		tgOpts.Tokens = telegram.FileTokens(f)
	}
	tg, err := telegram.New(ctx, db, tgOpts)
	if err != nil {
		return fail("starting telegram", err)
	}
	tg.Register(srv)
	go tg.Run(ctx)
	defer tg.Close()

	up := &handoff.Upgrader{Terms: terms, Listener: ln, Server: srv, RunDir: filepath.Dir(*socket), Stop: cancel, Log: log}
	if withoutUpgrade == "" {
		up.Register(srv)
	}

	log.Info("avend listening", "socket", *socket, "version", version.Version)
	if ln != nil {
		err = srv.Serve(ctx, ln)
	} else {
		err = srv.ServeLocal(ctx, *socket)
	}
	if errors.Is(err, rpc.ErrAlreadyRunning) {
		return nil, fmt.Errorf("%w: %s", err, *socket)
	}
	st := up.Committed()
	if st == nil {
		if err == nil && !rpc.IsPipe(*socket) {
			_ = os.Remove(*socket)
		}
		return nil, err
	}
	// Hand-off: no call is served any more. Collect what the agents and
	// setups keep in memory, then let the sessions go (their goroutines
	// end; the descriptors in st stay open). Shutdown first, so agents
	// whose watch ends now are not marked as exited.
	ag.Shutdown()
	if st.Agents, err = ag.Handoff(context.Background()); err != nil {
		st.Lost = append(st.Lost, "agent state: "+err.Error())
	}
	st.Setups = proj.HandoffSetups()
	terms.Detach()
	return st, nil
}

// resolveWebDir picks the web client directory and its fallback: the
// flag alone; on a remote (--remote) <data dir>/web/<version>, which the
// host uploads with avend (machines.RemoteWebDir); on the host
// <binary-dir>/../web (packaged app: resources/web), else apps/web/dist
// next to daemon/bin in a source checkout. The fallback is <data dir>/web
// (~/.aven/web), where a web client can be put by hand
// (docs/remote-access.md). The server looks on every request, so either
// may be filled in later. The host uploads dir (not the fallback) to
// remotes.
func resolveWebDir(flagValue, binaryDir, dataDir string, remote bool, ver string) (dir, fallback string) {
	if flagValue != "" {
		return flagValue, ""
	}
	fallback = filepath.Join(dataDir, "web")
	if remote {
		return machines.RemoteWebDir(dataDir, ver), fallback
	}
	for _, d := range []string{
		filepath.Join(binaryDir, "..", "web"),
		filepath.Join(binaryDir, "..", "..", "apps", "web", "dist"),
	} {
		if fi, err := os.Stat(filepath.Join(d, "index.html")); err == nil && !fi.IsDir() {
			return filepath.Clean(d), fallback
		}
	}
	return "", fallback
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

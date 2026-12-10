// Command avend is the Aven daemon. It runs on the host and on every remote
// machine, and owns terminals, worktrees, agents, files and ports there.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"syscall"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/access"
	"github.com/tiennt235/aven/daemon/internal/agentcli"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/assistant"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/files"
	"github.com/tiennt235/aven/daemon/internal/github"
	"github.com/tiennt235/aven/daemon/internal/knowledge"
	"github.com/tiennt235/aven/daemon/internal/machines"
	"github.com/tiennt235/aven/daemon/internal/orchestration"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/ports"
	"github.com/tiennt235/aven/daemon/internal/projects"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/shellenv"
	"github.com/tiennt235/aven/daemon/internal/stats"
	"github.com/tiennt235/aven/daemon/internal/store"
	"github.com/tiennt235/aven/daemon/internal/usage"
	"github.com/tiennt235/aven/daemon/internal/version"
)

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
		_ = agents.RunHook(args)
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
	case "worktree", "terminal", "agent", "orchestration", "skills":
		os.Exit(agentcli.Run(context.Background(), append([]string{cmd}, args...), agentcli.EnvFromOS()))
		return nil
	case "version":
		fmt.Printf("avend %s (protocol %d, %s/%s)\n", version.Version, version.Protocol, runtime.GOOS, runtime.GOARCH)
		return nil
	default:
		return fmt.Errorf("unknown command %q (commands: serve, proxy, open, hook, statusline, mcp, cli, worktree, terminal, agent, orchestration, skills, version)", cmd)
	}
}

func serve(args []string) error {
	closeInheritedFDs()
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	defaultSock, err := paths.SocketPath()
	if err != nil {
		return err
	}
	dataDir, err := paths.DataDir()
	if err != nil {
		return err
	}
	home, _ := os.UserHomeDir()
	socket := fs.String("socket", defaultSock, `unix socket to listen on (Windows: named pipe, \\.\pipe\...)`)
	dbPath := fs.String("db", filepath.Join(dataDir, "avend.db"), "SQLite database")
	worktreeRoot := fs.String("worktree-root", envOr("AVEN_WORKTREE_ROOT", filepath.Join(home, "aven", "workspaces")), "where new worktrees are created")
	self, err := os.Executable()
	if err != nil {
		return err
	}
	// Dev: daemon/bin/host/avend next to daemon/bin/<os>-<arch>/.
	// Packaged app: resources/bin/host/avend next to resources/bin/<os>-<arch>/.
	binaryDir := fs.String("binary-dir", filepath.Dir(filepath.Dir(self)), "directory with <os>-<arch>/avend builds for remotes")
	webDir := fs.String("web-dir", "", "built web client served to paired devices (default: <binary-dir>/../web, or apps/web/dist in a source checkout)")
	verbose := fs.Bool("v", false, "debug logging")
	remote := fs.Bool("remote", false, "this daemon runs on a remote machine (set by avend proxy): agents may not change anything until the user allows it")
	if err := fs.Parse(args); err != nil {
		return err
	}

	level := slog.LevelInfo
	if *verbose {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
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
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	db, err := store.Open(*dbPath)
	if err != nil {
		return err
	}
	defer db.Close()

	bus := events.New()
	// Setup scripts run as ordinary terminal sessions, so users can watch
	// them in the worktree's terminal tabs. terms is assigned just below;
	// RunSetup only runs on create_worktree calls, after serving starts.
	var terms *sessions.Manager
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
	proj, err := projects.New(ctx, db, bus, projects.Options{WorktreeRoot: *worktreeRoot, RunSetup: runSetup, HomeDir: home})
	if err != nil {
		return err
	}
	terms = sessions.New(bus, proj)
	defer terms.Close()
	ag, err := agents.New(ctx, db, bus, terms, agents.Options{AvendPath: self, SocketPath: *socket, Worktrees: proj, Setups: proj})
	if err != nil {
		return err
	}
	// Runs before terms.Close: agents whose sessions the shutdown ends stay
	// resumable ("ended by restart") instead of exiting with SIGHUP's code.
	defer ag.Shutdown()

	orch, err := orchestration.New(ctx, db, bus, proj, ag, terms, orchestration.Options{Remote: *remote, Log: log})
	if err != nil {
		return err
	}
	go orch.Run(ctx)

	// AVEN_GITHUB_URL points avatar fetches elsewhere (integration tests).
	gh := github.New(bus, proj, github.Options{AvatarDir: filepath.Join(dataDir, "cache", "avatars"), AvatarURL: os.Getenv("AVEN_GITHUB_URL")})
	go gh.Run(ctx)

	mach, err := machines.New(ctx, db, bus, machines.Options{BinaryDir: *binaryDir, Version: version.Version})
	if err != nil {
		return err
	}
	defer mach.Close()

	// Transfers reach remote machines through their links.
	fsvc := files.New(bus, files.Options{Remote: mach})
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
		return err
	}

	use, err := usage.New(ctx, db, bus, usage.Options{})
	if err != nil {
		return err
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
		Remote: mach, Hostname: hostname, OS: runtime.GOOS, Events: bus, Usage: use,
	})
	if err != nil {
		return err
	}
	// Runs outlive their streams; stop them (and their CLIs) on exit.
	defer asst.Close()

	srv := rpc.NewServer(info, log)
	bus.Register(srv)
	proj.Register(srv)
	terms.Register(srv)
	ag.Register(srv)
	orch.Register(srv)
	gh.Register(srv)
	mach.Register(srv)
	fsvc.Register(srv)
	psvc.Register(srv)
	know.Register(srv)
	asst.Register(srv)
	use.Register(srv)
	mstats.Register(srv)
	srv.SetRouter(mach)

	// Remote access for the web and mobile companions over the user's VPN.
	acc, err := access.New(ctx, db, bus, srv, access.Options{WebDir: resolveWebDir(*webDir, *binaryDir), Log: log})
	if err != nil {
		return err
	}
	defer acc.Close()
	acc.Register(srv)

	log.Info("avend listening", "socket", *socket, "version", version.Version)
	err = srv.ServeLocal(ctx, *socket)
	if errors.Is(err, rpc.ErrAlreadyRunning) {
		return fmt.Errorf("%w: %s", err, *socket)
	}
	if err == nil && !rpc.IsPipe(*socket) {
		_ = os.Remove(*socket)
	}
	return err
}

// resolveWebDir picks the web client directory: the flag, else
// <binary-dir>/../web (packaged app: resources/web), else apps/web/dist
// next to daemon/bin in a source checkout. Empty when none exists.
func resolveWebDir(flagValue, binaryDir string) string {
	if flagValue != "" {
		return flagValue
	}
	for _, d := range []string{
		filepath.Join(binaryDir, "..", "web"),
		filepath.Join(binaryDir, "..", "..", "apps", "web", "dist"),
	} {
		if fi, err := os.Stat(filepath.Join(d, "index.html")); err == nil && !fi.IsDir() {
			return filepath.Clean(d)
		}
	}
	return ""
}

func envOr(key, def string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return def
}

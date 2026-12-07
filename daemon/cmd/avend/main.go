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
	"runtime"
	"syscall"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/rpc"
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
	case "version":
		fmt.Printf("avend %s (protocol %d, %s/%s)\n", version.Version, version.Protocol, runtime.GOOS, runtime.GOARCH)
		return nil
	default:
		return fmt.Errorf("unknown command %q (commands: serve, version)", cmd)
	}
}

func serve(args []string) error {
	fs := flag.NewFlagSet("serve", flag.ContinueOnError)
	defaultSock, err := paths.SocketPath()
	if err != nil {
		return err
	}
	socket := fs.String("socket", defaultSock, "unix socket to listen on")
	verbose := fs.Bool("v", false, "debug logging")
	if err := fs.Parse(args); err != nil {
		return err
	}

	level := slog.LevelInfo
	if *verbose {
		level = slog.LevelDebug
	}
	log := slog.New(slog.NewTextHandler(os.Stderr, &slog.HandlerOptions{Level: level}))

	hostname, _ := os.Hostname()
	home, _ := os.UserHomeDir()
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

	log.Info("avend listening", "socket", *socket, "version", version.Version)
	err = rpc.NewServer(info, log).ServeUnix(ctx, *socket)
	if errors.Is(err, rpc.ErrAlreadyRunning) {
		return fmt.Errorf("%w: %s", err, *socket)
	}
	if err == nil {
		_ = os.Remove(*socket)
	}
	return err
}

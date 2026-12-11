package handoff

import (
	"context"
	"log/slog"
	"net"
	"os"
	"runtime"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
	"github.com/tiennt235/aven/daemon/internal/version"
)

// freezeTimeout bounds how long sessions may take to pause for a hand-off.
const freezeTimeout = 5 * time.Second

// Upgrader serves upgrade_daemon: it checks the new binary, freezes the
// sessions, takes a duplicate of the listener and, once the reply is out,
// stops the daemon (Stop). The daemon then collects the rest of the state
// (Committed) and execs.
type Upgrader struct {
	Terms *sessions.Manager
	// Listener is the local socket's; nil (a named pipe) refuses.
	Listener net.Listener
	Server   *rpc.Server
	// RunDir holds the copy of the new binary that is exec'd (Check).
	RunDir string
	Stop   func()
	Log    *slog.Logger

	mu    sync.Mutex
	state *State
}

// Register serves upgrade_daemon on srv.
func (u *Upgrader) Register(srv *rpc.Server) {
	srv.MarkLocalOnly("upgrade_daemon")
	srv.Unary("upgrade_daemon", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		if !rpc.IsLocal(ctx) {
			return nil, rpc.InvalidArgument("local only")
		}
		res, err := u.upgrade(ctx, f.GetUpgradeDaemon().GetBinaryPath())
		if err != nil {
			u.Log.Warn("upgrade_daemon refused", "err", err)
			return nil, err
		}
		// From before the answer is out, a client that connects waits for
		// the new build: the old one, whose terminals are frozen, never
		// serves it.
		u.Server.StopAccepting()
		// Stop serving once the answer is written: every connection then
		// drops and clients reconnect to the new build.
		rpc.AfterReply(ctx, func() {
			u.Server.DropOnStop()
			u.Stop()
		})
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_UpgradeDaemonResult{UpgradeDaemonResult: res}}, nil
	})
}

func (u *Upgrader) upgrade(ctx context.Context, bin string) (*avenv1.UpgradeDaemonResult, error) {
	if runtime.GOOS == "windows" || u.Listener == nil {
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, "%v", ErrUnsupported)
	}
	u.mu.Lock()
	defer u.mu.Unlock()
	if u.state != nil {
		return nil, rpc.FailedPrecondition("an upgrade is already in progress")
	}
	nb, cp, err := Check(ctx, bin, u.RunDir, Self())
	if err != nil {
		return nil, rpc.InvalidArgument("cannot upgrade to %s: %v", bin, err)
	}
	list, err := u.Terms.Freeze(freezeTimeout)
	if err != nil {
		os.Remove(cp)
		return nil, rpc.FailedPrecondition("cannot pause the terminals for the upgrade: %v", err)
	}
	lfd, err := ListenerFD(u.Listener)
	if err != nil {
		u.Terms.Thaw()
		os.Remove(cp)
		return nil, rpc.FailedPrecondition("cannot pass the socket on: %v", err)
	}
	u.state = &State{
		Format:      Format,
		FromVersion: version.Version,
		AtUnixMs:    time.Now().UnixMilli(),
		ToBinary:    cp,
		Installed:   bin,
		Listener:    lfd,
		Sessions:    list,
	}
	live := 0
	for _, s := range list {
		if !s.Exited {
			live++
		}
	}
	u.Log.Info("upgrading in place", "to", nb.Version, "binary", bin, "sessions", live)
	return &avenv1.UpgradeDaemonResult{Version: nb.Version, ProtocolVersion: nb.Protocol, Sessions: uint32(live)}, nil
}

// Committed returns the hand-off state once upgrade_daemon succeeded; nil
// when the daemon stopped for another reason.
func (u *Upgrader) Committed() *State {
	u.mu.Lock()
	defer u.mu.Unlock()
	return u.state
}

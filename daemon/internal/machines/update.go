package machines

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"golang.org/x/crypto/ssh"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// How a remote's avend moves to this host's version. avend is detached on
// the remote and outlives the connection, so a host that updated meets
// the old daemon there. On connect (settleVersion):
//
//   - nothing running there: it is stopped and the new build started;
//   - terminals or agents running: it is asked to upgrade in place
//     (upgrade_daemon, the same process execs the new build and keeps
//     them), then the host reconnects through the new proxy and checks;
//   - when it cannot (it predates upgrade_daemon, or the hand-off failed),
//     nothing is interrupted: it keeps running, the machine says it is
//     waiting, and while connected the host counts its terminals and
//     agents every drainPoll; at zero it counts once more and restarts it
//     on the new build (restartDaemon).
//
// A restart that comes back with the old version is an error on the
// machine, never retried by itself; the user may restart it again.

const (
	defaultDrainPoll = 30 * time.Second
	// upgradedFor is how long the machine shows that it was updated in place.
	upgradedFor = 10 * time.Minute
)

var errRestarting = errors.New("restarting the remote daemon")

// upgradeMemo is what a machine's connections remember about updating its
// daemon, so a reconnect does not repeat what already failed.
type upgradeMemo struct {
	// noUpgradePid is the daemon whose in-place upgrade failed or is not
	// possible, and noUpgradeErr why: it waits instead.
	noUpgradePid uint32
	noUpgradeErr string
	// restarted: the connection was dropped to restart the daemon on the
	// new build; the next one checks that it did.
	restarted bool
}

// conn is one proxy session to the remote daemon.
type conn struct {
	l    *link
	sess *ssh.Session
	info *avenv1.GetInfoResponse
}

func (c conn) close() {
	c.l.close(errDisconnected)
	c.sess.Close()
}

// running counts the terminals and agents that run in the daemon.
type running struct{ terminals, agents uint32 }

func (r running) none() bool { return r.terminals == 0 && r.agents == 0 }

// countRunning counts the remote daemon's running sessions: those with an
// agent are agents, the rest terminals.
func countRunning(ctx context.Context, l *link) (running, error) {
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	resp, err := l.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSessions{ListSessions: &avenv1.ListSessionsRequest{}}})
	if err != nil {
		return running{}, err
	}
	if resp.GetSessionList() == nil {
		return running{}, fmt.Errorf("unexpected list_sessions reply: %v", resp.GetError().GetMessage())
	}
	var r running
	for _, s := range resp.GetSessionList().GetSessions() {
		if s.GetState() != avenv1.SessionState_SESSION_STATE_RUNNING {
			continue
		}
		if s.GetAgentId() != "" {
			r.agents++
		} else {
			r.terminals++
		}
	}
	return r, nil
}

func (s *Service) waiting(from string, r running, why string) *avenv1.RemoteDaemonUpdate {
	return &avenv1.RemoteDaemonUpdate{State: avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_WAITING,
		ToVersion: s.opts.Version, FromVersion: from, Terminals: r.terminals, Agents: r.agents, Error: why, AtUnixMs: time.Now().UnixMilli()}
}

func (s *Service) failed(from, why string) *avenv1.RemoteDaemonUpdate {
	return &avenv1.RemoteDaemonUpdate{State: avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_FAILED,
		ToVersion: s.opts.Version, FromVersion: from, Error: why, AtUnixMs: time.Now().UnixMilli()}
}

// settleVersion brings the daemon c talks to to this host's version where
// that interrupts nothing, and says what is left (nil: nothing). It
// returns the connection to use, which replaces c when the daemon changed.
func (s *Service) settleVersion(ctx context.Context, client *ssh.Client, bin string, c conn, memo *upgradeMemo, progress func(string)) (conn, *avenv1.RemoteDaemonUpdate, error) {
	restarted := memo.restarted
	memo.restarted = false
	old := c.info
	if old.GetVersion() == s.opts.Version {
		return c, nil, nil
	}
	// Restarted on purpose, and still the old build: say so, never again by itself.
	if restarted {
		return c, s.failed(old.GetVersion(), fmt.Sprintf("avend is still %s after a restart", old.GetVersion())), nil
	}
	r, err := countRunning(ctx, c.l)
	if err != nil {
		// Unknown: leave it running; the drain counts again.
		s.logger().Warn("count remote sessions", "err", err)
		return c, s.waiting(old.GetVersion(), running{}, ""), nil
	}
	if r.none() {
		// The existing idle path: replace it.
		progress("upgrading avend")
		c.close()
		if err := s.stopRemote(ctx, client, old.GetPid()); err != nil {
			return conn{}, nil, fmt.Errorf("stop avend %s on remote: %w", old.GetVersion(), err)
		}
		progress("starting avend")
		if c, err = startProxyConn(ctx, client, bin); err != nil {
			return conn{}, nil, err
		}
		if v := c.info.GetVersion(); v != s.opts.Version {
			return c, s.failed(v, fmt.Sprintf("avend is still %s after a restart", v)), nil
		}
		return c, nil, nil
	}
	if memo.noUpgradePid == old.GetPid() {
		return c, s.waiting(old.GetVersion(), r, memo.noUpgradeErr), nil
	}
	progress("updating avend in place")
	nc, upd, err := s.upgradeInPlace(ctx, client, bin, c, r, memo)
	if err != nil {
		return conn{}, nil, err
	}
	return nc, upd, nil
}

// upgradeInPlace asks the daemon c talks to, with r running, to replace
// itself with bin (upgrade_daemon), then reconnects and checks.
func (s *Service) upgradeInPlace(ctx context.Context, client *ssh.Client, bin string, c conn, r running, memo *upgradeMemo) (conn, *avenv1.RemoteDaemonUpdate, error) {
	old := c.info
	refused := func(why string) (conn, *avenv1.RemoteDaemonUpdate, error) {
		memo.noUpgradePid, memo.noUpgradeErr = old.GetPid(), why
		s.logger().Info("remote avend not updated in place; waiting for it to go idle", "version", old.GetVersion(), "why", why)
		return c, s.waiting(old.GetVersion(), r, why), nil
	}
	abs, err := remotePath(ctx, client, bin)
	if err != nil {
		return refused(err.Error())
	}
	callCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	resp, err := c.l.call(callCtx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpgradeDaemon{UpgradeDaemon: &avenv1.UpgradeDaemonRequest{BinaryPath: abs}}})
	cancel()
	switch {
	case err != nil:
		// The connection dropped: whether it went ahead is unknown; the
		// reconnect below tells.
	case resp.GetError() != nil:
		if resp.GetError().GetCode() == avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED {
			return refused("") // a daemon from before in-place updates
		}
		return refused(resp.GetError().GetMessage())
	case resp.GetUpgradeDaemonResult() == nil:
		return refused("unexpected upgrade_daemon reply")
	}
	// Its connections drop once the reply is out; the new build answers
	// on the same socket, kept open across the exec. Let the link see the
	// close first: closing the SSH session while the websocket answers the
	// daemon's close frame races in the SSH channel.
	select {
	case <-c.l.done:
	case <-time.After(10 * time.Second):
	case <-ctx.Done():
	}
	c.close()
	var nc conn
	for i := 0; ; i++ {
		if nc, err = startProxyConn(ctx, client, bin); err == nil {
			break
		}
		if i == 4 || ctx.Err() != nil {
			return conn{}, nil, err
		}
		select {
		case <-ctx.Done():
			return conn{}, nil, ctx.Err()
		case <-time.After(500 * time.Millisecond):
		}
	}
	info := nc.info
	if info.GetVersion() != s.opts.Version {
		// The hand-off failed and the old build carried on.
		why := "the daemon did not change"
		if lost := info.GetLastHandoff().GetLost(); len(lost) > 0 {
			why = lost[len(lost)-1]
		}
		c = nc
		r, _ = countRunning(ctx, nc.l)
		return refused(why)
	}
	h := info.GetLastHandoff()
	kept := info.GetPid() == old.GetPid() && h.GetFromVersion() == old.GetVersion()
	upd := &avenv1.RemoteDaemonUpdate{State: avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_UPGRADED,
		ToVersion: info.GetVersion(), FromVersion: old.GetVersion(), Kept: kept, AtUnixMs: time.Now().UnixMilli()}
	if kept {
		upd.Lost = h.GetLost()
	}
	s.logger().Info("remote avend updated in place", "from", old.GetVersion(), "to", info.GetVersion(), "kept", kept)
	return nc, upd, nil
}

// remotePath expands $HOME in p on the remote: upgrade_daemon takes an
// absolute path.
func remotePath(ctx context.Context, c *ssh.Client, p string) (string, error) {
	out, err := run(ctx, c, fmt.Sprintf(`printf "%%s" "%s"`, p), nil)
	if err != nil {
		return "", fmt.Errorf("resolve %s on remote: %w", p, err)
	}
	abs := string(out)
	if !strings.HasPrefix(abs, "/") {
		return "", fmt.Errorf("resolve %s on remote: got %q", p, abs)
	}
	return abs, nil
}

// drain is run every drainPoll while the machine's update waits: it
// counts what runs in the old daemon, updates the machine, and restarts
// the daemon once nothing does.
func (s *Service) drain(ctx context.Context, st *status, rem *remote) {
	r, err := countRunning(ctx, rem.link)
	if err != nil {
		return
	}
	if !r.none() {
		s.setRunning(st, r)
		return
	}
	if err := s.restartDaemon(ctx, st, rem, true); err != nil {
		s.logger().Warn("restart idle remote daemon", "machine", st.rec.name, "err", err)
	}
}

// setRunning records r in a waiting update and publishes it when it changed.
func (s *Service) setRunning(st *status, r running) {
	s.mu.Lock()
	u := st.update
	if u.GetState() != avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_WAITING || (u.GetTerminals() == r.terminals && u.GetAgents() == r.agents) {
		s.mu.Unlock()
		return
	}
	u = proto.Clone(u).(*avenv1.RemoteDaemonUpdate)
	u.Terminals, u.Agents = r.terminals, r.agents
	st.update = u
	m := st.view()
	s.mu.Unlock()
	s.publish(m)
}

// restartDaemon stops the old daemon on rem and drops the connection; the
// supervisor reconnects, which starts the new build and checks it
// (settleVersion). ifIdle (the drain): counts once more right before the
// stop and keeps the daemon when something runs again.
func (s *Service) restartDaemon(ctx context.Context, st *status, rem *remote, ifIdle bool) error {
	s.mu.Lock()
	if st.restarting {
		s.mu.Unlock()
		return rpc.FailedPrecondition("avend on %s is already restarting", st.rec.name)
	}
	st.restarting = true
	s.mu.Unlock()
	done := func() {
		s.mu.Lock()
		st.restarting = false
		s.mu.Unlock()
	}
	release, ok := rem.hold()
	if !ok {
		done()
		return errDisconnected
	}
	defer release()
	if ifIdle {
		if s.beforeRestart != nil {
			s.beforeRestart()
		}
		r, err := countRunning(ctx, rem.link)
		if err != nil || !r.none() {
			done()
			if err == nil {
				s.setRunning(st, r)
				s.logger().Info("remote avend not restarted: a session started meanwhile", "machine", st.rec.name)
			}
			return err
		}
	}
	s.mu.Lock()
	st.memo.restarted = true
	s.mu.Unlock()
	s.setState(st.rec.id, avenv1.MachineState_MACHINE_STATE_CONNECTING, "restarting avend")
	err := s.stopRemote(ctx, rem.client, rem.info.GetPid())
	// Reconnect even when the daemon did not exit: the check says so.
	rem.link.close(errRestarting)
	return err
}

// RestartDaemon restarts a connected machine's old avend on this host's
// version now (restart_machine_daemon), stopping what runs in it.
func (s *Service) RestartDaemon(ctx context.Context, id string) (*avenv1.Machine, error) {
	s.mu.Lock()
	st := s.state[id]
	if st == nil || st.remote == nil || st.remote.link.isClosed() {
		s.mu.Unlock()
		return nil, rpc.NotFound("machine %q is not connected", id)
	}
	rem, state := st.remote, st.update.GetState()
	s.mu.Unlock()
	if state != avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_WAITING && state != avenv1.RemoteDaemonUpdateState_REMOTE_DAEMON_UPDATE_STATE_FAILED {
		return nil, rpc.FailedPrecondition("avend on %s already runs this version", st.rec.name)
	}
	if err := s.restartDaemon(ctx, st, rem, false); err != nil {
		return nil, err
	}
	return s.view(id), nil
}

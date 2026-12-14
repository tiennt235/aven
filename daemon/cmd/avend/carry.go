package main

import (
	"context"
	"errors"
	"log/slog"
	"net"
	"os"
	"strconv"
	"sync/atomic"
	"time"

	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/handoff"
	"github.com/tiennt235/aven/daemon/internal/projects"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// A daemon that took terminals over (upgrade_daemon) and then fails to
// start keeps them: serveOnce hands them to carryOver, and serve starts
// again from that state in the same process, after a pause, a bounded
// number of times (startRetries). Exiting would close the PTY masters and
// end every shell and agent in them. Re-executing the previous build is
// no help: its binary may be gone, and it would refuse a database this
// build has migrated. The listener stays open meanwhile, so clients wait
// in its backlog instead of starting another daemon.

// startRetries are the pauses before each new attempt (about a minute in
// all); after the last the daemon exits.
var startRetries = []time.Duration{
	250 * time.Millisecond, 500 * time.Millisecond, time.Second, 2 * time.Second,
	4 * time.Second, 8 * time.Second, 15 * time.Second, 30 * time.Second,
}

// carryOver collects what a failed start holds for the next attempt: the
// listener (a duplicate; ln itself closes on return), and either the
// state as received (adopted false: the terminals are not taken yet) or
// the adopted terminals frozen again, the agents and the setup runs. nil
// when the terminals cannot be frozen: they are lost.
func carryOver(resume *handoff.State, ln net.Listener, proj *projects.Service, terms *sessions.Manager,
	ag *agents.Service, adopted bool, lost []string, log *slog.Logger) *handoff.State {
	next := &handoff.State{
		Format:      handoff.Format,
		FromVersion: resume.FromVersion,
		AtUnixMs:    resume.AtUnixMs,
		Installed:   resume.Installed,
		Listener:    -1,
	}
	if !adopted {
		next.Sessions, next.Agents, next.Setups, next.Lost = resume.Sessions, resume.Agents, resume.Setups, resume.Lost
	} else {
		list, err := terms.Freeze(5 * time.Second)
		if err != nil {
			log.Error("cannot keep the terminals for another start", "err", err)
			return nil
		}
		next.Sessions, next.Lost = list, lost
		next.Agents = resume.Agents
		if ag != nil {
			ag.Shutdown()
			st, err := ag.Handoff(context.Background())
			if err != nil {
				next.Lost = append(next.Lost, "agent state: "+err.Error())
			}
			next.Agents = st
		}
		if proj != nil {
			next.Setups = proj.HandoffSetups()
		}
		terms.Detach()
	}
	if ln != nil {
		fd, err := handoff.ListenerFD(ln)
		if err != nil {
			log.Error("cannot keep the socket for another start; listening again", "err", err)
		} else {
			next.Listener = fd
		}
	}
	return next
}

// failAfterTakeover counts the takeovers AVEN_TEST_FAIL_AFTER_TAKEOVER=n
// still fails (tests of carryOver).
var failAfterTakeover atomic.Int64

func init() {
	if n, err := strconv.Atoi(os.Getenv("AVEN_TEST_FAIL_AFTER_TAKEOVER")); err == nil {
		failAfterTakeover.Store(int64(n))
	}
}

func testFailAfterTakeover() error {
	if failAfterTakeover.Add(-1) >= 0 {
		return errors.New("failing after the takeover (test)")
	}
	return nil
}

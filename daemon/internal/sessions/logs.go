package sessions

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"time"

	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/termlog"
)

// Logs: a terminal an agent opens keeps its whole output as plain text in
// <log dir>/<session id>.log (termlog), so the agent can search it with
// its own tools after the scrollback has moved on or the terminal closed.
// The log is written as output arrives, closed when the session exits, and
// handed to the next daemon in a hand-off, which keeps appending. Logs are
// deleted LogMaxAge after their last write.

// LogMaxAge is how long a log is kept after its terminal last wrote to it.
const LogMaxAge = 7 * 24 * time.Hour

// logCleanEvery is how often RunLogCleanup looks for old logs.
const logCleanEvery = 24 * time.Hour

// SetLogDir sets where sessions created with Log keep their output. Call
// before the first Create or Adopt.
func (m *Manager) SetLogDir(dir string) { m.logDir = dir }

// openLog opens session id's log for appending, restoring a line a
// hand-off carried over; nil when logs are off or it cannot be opened
// (the session then runs without one).
func (m *Manager) openLog(id string, line []byte, cr bool) *termlog.Writer {
	if m.logDir == "" || !termlog.ValidID(id) {
		return nil
	}
	w, err := termlog.Open(termlog.Path(m.logDir, id), m.logMax)
	if err != nil {
		slog.Warn("terminal log not kept", "session", id, "err", err)
		return nil
	}
	w.Resume(line, cr)
	return w
}

// closeLogLocked writes the last partial line and closes the log. Callers
// hold s.mu.
func (s *session) closeLogLocked() {
	if s.log == nil {
		return
	}
	if err := s.log.Close(); err != nil {
		slog.Warn("terminal log", "session", s.info.GetId(), "err", err)
	}
	s.log = nil
}

// LogInfo describes session id's log. A session the manager no longer has
// is looked up on disk, so a closed terminal's log stays readable.
func (m *Manager) LogInfo(id string) (termlog.Info, error) {
	noLog := rpc.NotFound("terminal %s has no log: only terminals an agent opened with `aven terminal open` keep one, and a log is deleted %d days after the terminal last wrote to it", id, int(LogMaxAge.Hours()/24))
	if s, err := m.get(id); err == nil {
		s.mu.Lock()
		logged := s.logged
		s.mu.Unlock()
		if !logged {
			return termlog.Info{}, rpc.FailedPrecondition("terminal %s keeps no log: only terminals an agent opened with `aven terminal open` do; read its screen with `aven terminal read`", id)
		}
	}
	if m.logDir == "" || !termlog.ValidID(id) {
		return termlog.Info{}, noLog
	}
	in, err := termlog.Stat(termlog.Path(m.logDir, id))
	if errors.Is(err, os.ErrNotExist) {
		return termlog.Info{}, noLog
	}
	return in, err
}

// CleanLogs deletes logs not written for LogMaxAge, except those of
// running sessions (a quiet dev server keeps its log).
func (m *Manager) CleanLogs(now time.Time) (int, error) {
	if m.logDir == "" {
		return 0, nil
	}
	return termlog.Clean(m.logDir, LogMaxAge, func(id string) bool {
		s, err := m.get(id)
		if err != nil {
			return false
		}
		s.mu.Lock()
		defer s.mu.Unlock()
		return !s.exited
	}, now)
}

// RunLogCleanup cleans old logs now and then daily until ctx is done.
func (m *Manager) RunLogCleanup(ctx context.Context) {
	t := time.NewTicker(logCleanEvery)
	defer t.Stop()
	for {
		if n, err := m.CleanLogs(time.Now()); err != nil {
			slog.Warn("cleaning terminal logs", "err", err)
		} else if n > 0 {
			slog.Info("deleted old terminal logs", "count", n)
		}
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
	}
}

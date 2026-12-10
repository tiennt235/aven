package projects

import (
	"context"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

const (
	// activitySendInterval: at most one worktree_upserted per worktree for
	// activity in this time, so terminal output does not flood clients.
	activitySendInterval = 30 * time.Second
	// activityIdle: activity after this long a quiet spell is sent at once,
	// so a worktree that wakes up shows "now" without waiting.
	activityIdle = time.Minute
	// pathCacheTTL bounds how stale the worktree path table used by
	// TouchPath may get.
	pathCacheTTL = 10 * time.Second
)

// ActivityKind aliases the protocol enum for callers outside the package.
type ActivityKind = avenv1.WorktreeActivityKind

const (
	ActivityTerminal = avenv1.WorktreeActivityKind_WORKTREE_ACTIVITY_KIND_TERMINAL
	ActivityAgent    = avenv1.WorktreeActivityKind_WORKTREE_ACTIVITY_KIND_AGENT
	ActivityCommit   = avenv1.WorktreeActivityKind_WORKTREE_ACTIVITY_KIND_COMMIT
	ActivityFiles    = avenv1.WorktreeActivityKind_WORKTREE_ACTIVITY_KIND_FILES
)

type activityMark struct {
	at   int64 // unix ms
	kind ActivityKind
}

type activityEntry struct {
	cur activityMark
	// sentAt: when the last flush ran; zero before the first one.
	sentAt time.Time
	// pending: a flush is scheduled or running.
	pending bool
	stop    func() bool
}

// activity keeps each worktree's latest activity in memory and flushes it
// (persist + publish) through flush, throttled per worktree.
type activity struct {
	now func() time.Time
	// after runs f after d and returns a stop function (time.AfterFunc).
	after func(d time.Duration, f func()) (stop func() bool)
	flush func(worktreeID string, m activityMark)

	mu      sync.Mutex
	entries map[string]*activityEntry
	closed  bool
}

func afterFunc(d time.Duration, f func()) func() bool { return time.AfterFunc(d, f).Stop }

func newActivity(flush func(string, activityMark)) *activity {
	return &activity{now: time.Now, after: afterFunc, flush: flush, entries: map[string]*activityEntry{}}
}

// touch records activity of kind at time at. Later activity replaces
// earlier; the flush runs at once when the last flush is older than the
// send interval or the worktree was idle, else when the interval ends.
func (a *activity) touch(worktreeID string, kind ActivityKind, at time.Time) {
	if worktreeID == "" {
		return
	}
	ms := at.UnixMilli()
	a.mu.Lock()
	defer a.mu.Unlock()
	if a.closed {
		return
	}
	e := a.entries[worktreeID]
	if e == nil {
		e = &activityEntry{}
		a.entries[worktreeID] = e
	}
	if ms <= e.cur.at {
		return
	}
	prev := e.cur.at
	e.cur = activityMark{at: ms, kind: kind}
	if e.pending {
		return
	}
	e.pending = true
	now := a.now()
	since := now.Sub(e.sentAt)
	wasIdle := prev == 0 || now.Sub(time.UnixMilli(prev)) > activityIdle
	if e.sentAt.IsZero() || since >= activitySendInterval || wasIdle {
		go a.run(worktreeID)
		return
	}
	e.stop = a.after(activitySendInterval-since, func() { a.run(worktreeID) })
}

func (a *activity) run(worktreeID string) {
	a.mu.Lock()
	e := a.entries[worktreeID]
	if e == nil || a.closed {
		a.mu.Unlock()
		return
	}
	m := e.cur
	e.sentAt = a.now()
	e.stop = nil
	a.mu.Unlock()

	a.flush(worktreeID, m)

	a.mu.Lock()
	e.pending = false
	// Activity that arrived during the flush waits for the next interval.
	more := e.cur != m && !a.closed
	if more {
		e.pending = true
		e.stop = a.after(activitySendInterval, func() { a.run(worktreeID) })
	}
	a.mu.Unlock()
}

// get returns the in-memory mark, if any.
func (a *activity) get(worktreeID string) (activityMark, bool) {
	a.mu.Lock()
	defer a.mu.Unlock()
	e := a.entries[worktreeID]
	if e == nil {
		return activityMark{}, false
	}
	return e.cur, true
}

func (a *activity) forget(worktreeID string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	if e := a.entries[worktreeID]; e != nil && e.stop != nil {
		e.stop()
	}
	delete(a.entries, worktreeID)
}

// close stops timers and returns the marks not yet flushed.
func (a *activity) close() map[string]activityMark {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.closed = true
	out := map[string]activityMark{}
	for id, e := range a.entries {
		if e.stop != nil {
			e.stop()
		}
		if e.pending {
			out[id] = e.cur
		}
	}
	return out
}

// ---- Service API ----

// TouchWorktree records activity in a worktree (terminal I/O, an agent
// update). Safe to call from hot paths: it never blocks on I/O.
func (s *Service) TouchWorktree(worktreeID string, kind ActivityKind) {
	s.activity.touch(worktreeID, kind, time.Now())
}

// TouchPath records a file change at path in the worktree containing it,
// if any. Changes inside .git are ignored.
func (s *Service) TouchPath(path string) {
	path = filepath.Clean(path)
	if strings.Contains(path+string(filepath.Separator), string(filepath.Separator)+".git"+string(filepath.Separator)) {
		return
	}
	id := s.worktreeIDFor(path)
	if id != "" {
		s.activity.touch(id, ActivityFiles, time.Now())
	}
}

// worktreeIDFor finds the worktree whose directory holds path: the
// longest matching worktree path wins (a linked worktree may sit inside
// the main checkout).
func (s *Service) worktreeIDFor(path string) string {
	s.pathMu.Lock()
	defer s.pathMu.Unlock()
	if s.paths == nil || time.Since(s.pathsAt) > pathCacheTTL {
		rows, err := s.db.QueryContext(context.Background(), `SELECT id, path FROM worktrees`)
		if err != nil {
			return ""
		}
		paths := map[string]string{}
		for rows.Next() {
			var id, p string
			if rows.Scan(&id, &p) == nil {
				paths[p] = id
			}
		}
		rows.Close()
		s.paths, s.pathsAt = paths, time.Now()
	}
	best, bestLen := "", -1
	for p, id := range s.paths {
		if (path == p || strings.HasPrefix(path, p+string(filepath.Separator))) && len(p) > bestLen {
			best, bestLen = id, len(p)
		}
	}
	return best
}

// flushActivity persists a mark and publishes the worktree with it.
func (s *Service) flushActivity(worktreeID string, m activityMark) {
	ctx, cancel := context.WithTimeout(context.Background(), gitTimeout)
	defer cancel()
	if err := s.storeActivity(ctx, worktreeID, m); err != nil {
		return
	}
	var projectID string
	if err := s.db.QueryRowContext(ctx, `SELECT project_id FROM worktrees WHERE id = ?`, worktreeID).Scan(&projectID); err != nil {
		return
	}
	p, err := s.project(ctx, projectID)
	if err != nil {
		return
	}
	wt, err := s.worktree(ctx, p, worktreeID)
	if err != nil {
		return
	}
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_WorktreeUpserted{WorktreeUpserted: wt}})
}

func (s *Service) storeActivity(ctx context.Context, worktreeID string, m activityMark) error {
	_, err := s.db.ExecContext(ctx, `UPDATE worktrees SET last_activity = ?, last_activity_kind = ?
		WHERE id = ? AND last_activity < ?`, m.at, int32(m.kind), worktreeID, m.at)
	return err
}

// Close persists activity not yet flushed. Call on shutdown.
func (s *Service) Close() {
	for id, m := range s.activity.close() {
		_ = s.storeActivity(context.Background(), id, m)
	}
}

// fillActivity sets LastActivity on wt: the latest of the stored value,
// the in-memory one and headTime (the HEAD commit's committer date, unix
// ms; 0 when unknown).
func (s *Service) fillActivity(ctx context.Context, wt *avenv1.Worktree, headTime int64) error {
	var at int64
	var kind int32
	if err := s.db.QueryRowContext(ctx, `SELECT last_activity, last_activity_kind FROM worktrees WHERE id = ?`, wt.Id).Scan(&at, &kind); err != nil {
		return err
	}
	wt.LastActivityUnixMs, wt.LastActivityKind = at, ActivityKind(kind)
	if m, ok := s.activity.get(wt.Id); ok && m.at > wt.LastActivityUnixMs {
		wt.LastActivityUnixMs, wt.LastActivityKind = m.at, m.kind
	}
	if headTime > wt.LastActivityUnixMs {
		wt.LastActivityUnixMs, wt.LastActivityKind = headTime, ActivityCommit
	}
	return nil
}

// headCommitTime is the committer date of HEAD in unix ms, 0 when the
// worktree has no commit.
func headCommitTime(ctx context.Context, dir string) int64 {
	out, err := git(ctx, gitTimeout, dir, "--no-optional-locks", "log", "-1", "--format=%ct", "HEAD")
	if err != nil {
		return 0
	}
	sec, err := strconv.ParseInt(strings.TrimSpace(out), 10, 64)
	if err != nil {
		return 0
	}
	return sec * 1000
}

// RunActivity records agent status updates as worktree activity until ctx
// is done. It re-subscribes if the event bus drops it.
func (s *Service) RunActivity(ctx context.Context) {
	type seen struct {
		status avenv1.AgentStatus
		detail string
	}
	last := map[string]seen{}
	for ctx.Err() == nil {
		for e := range s.bus.Subscribe(ctx) {
			a := e.GetAgentUpserted()
			if a == nil || a.GetWorktreeId() == "" || a.GetEndedByRestart() {
				continue
			}
			cur := seen{a.GetStatus(), a.GetStatusDetail()}
			if prev, ok := last[a.GetId()]; ok && prev == cur {
				continue
			}
			last[a.GetId()] = cur
			at := time.UnixMilli(a.GetUpdatedAtUnixMs())
			if a.GetUpdatedAtUnixMs() == 0 {
				at = time.Now()
			}
			s.activity.touch(a.GetWorktreeId(), ActivityAgent, at)
		}
	}
}

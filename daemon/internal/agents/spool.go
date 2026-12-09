package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"time"
)

// The hook spool keeps hook events `avend hook` could not report because
// the daemon was down or restarting (e.g. the remote upgrade on connect).
// Each event is one JSON line in a 0600 file in the data dir; writers and
// the daemon take an exclusive file lock (flock, LockFileEx on Windows)
// around each change. The daemon replays it in order at startup and before
// each hook report, then empties it.
const (
	spoolName = "hook-spool.jsonl"
	// spoolEnv names the spool file in an agent's environment.
	spoolEnv = "AVEN_HOOK_SPOOL"
	// maxSpool bounds the file; the oldest events are dropped to fit.
	maxSpool = 1 << 20
	// spoolMaxAge: older events are dropped on replay.
	spoolMaxAge = 24 * time.Hour
	// spoolWriteWait is how long a hook waits for the lock before it gives
	// the event up, so it never holds up the CLI.
	spoolWriteWait = 20 * time.Millisecond
	// spoolReadWait is how long the daemon waits for the lock.
	spoolReadWait = time.Second
)

// spoolEntry is one spooled hook event.
type spoolEntry struct {
	AgentID string `json:"agent_id"`
	Event   string `json:"event"`
	// Payload is the hook's JSON input; left out when it was not JSON
	// (ReportHook reads nothing from such a payload anyway).
	Payload    json.RawMessage `json:"payload,omitempty"`
	TimeUnixMs int64           `json:"time_unix_ms"`
}

var errLockBusy = errors.New("spool: lock busy")

// spoolPath is where this service's hooks spool events.
func (s *Service) spoolPath() string { return filepath.Join(s.opts.DataDir, spoolName) }

// appendSpool adds e to the spool at path, dropping the oldest events when
// the file would pass maxSpool.
func appendSpool(path string, e spoolEntry) error {
	if !json.Valid(e.Payload) {
		e.Payload = nil
	}
	line, err := json.Marshal(e)
	if err != nil {
		return err
	}
	line = append(line, '\n')
	if len(line) > maxSpool {
		return errors.New("spool: event too large")
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return err
	}
	f, err := os.OpenFile(path, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := lockFile(f, spoolWriteWait); err != nil {
		return err
	}
	defer unlockFile(f)

	fi, err := f.Stat()
	if err != nil {
		return err
	}
	if fi.Size()+int64(len(line)) <= maxSpool {
		_, err = f.WriteAt(line, fi.Size())
		return err
	}
	data, err := io.ReadAll(io.NewSectionReader(f, 0, fi.Size()))
	if err != nil {
		return err
	}
	data = keepNewest(append(data, line...), maxSpool)
	if err := f.Truncate(0); err != nil {
		return err
	}
	_, err = f.WriteAt(data, 0)
	return err
}

// keepNewest drops whole lines from the start of data until it is at most
// max bytes.
func keepNewest(data []byte, max int) []byte {
	if len(data) <= max {
		return data
	}
	cut := len(data) - max
	if data[cut-1] != '\n' {
		i := bytes.IndexByte(data[cut:], '\n')
		if i < 0 {
			return nil
		}
		cut += i + 1
	}
	return data[cut:]
}

// takeSpool returns the spooled events in order and empties the spool.
// Lines that do not parse are skipped.
func takeSpool(path string) ([]spoolEntry, error) {
	f, err := os.OpenFile(path, os.O_RDWR, 0)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer f.Close()
	if err := lockFile(f, spoolReadWait); err != nil {
		return nil, err
	}
	defer unlockFile(f)
	data, err := io.ReadAll(f)
	if err != nil {
		return nil, err
	}
	if err := f.Truncate(0); err != nil {
		return nil, err
	}
	var out []spoolEntry
	for line := range bytes.SplitSeq(data, []byte{'\n'}) {
		var e spoolEntry
		if len(line) == 0 || json.Unmarshal(line, &e) != nil || e.AgentID == "" || e.Event == "" {
			continue
		}
		out = append(out, e)
	}
	return out, nil
}

// ReplaySpool applies the spooled hook events in the order they were
// spooled, then empties the spool. Events older than spoolMaxAge and those
// for agents this daemon does not know (or that have ended) are dropped.
// It returns how many were applied.
func (s *Service) ReplaySpool(ctx context.Context) int {
	s.spoolMu.Lock()
	defer s.spoolMu.Unlock()
	path := s.spoolPath()
	if fi, err := os.Stat(path); err != nil || fi.Size() == 0 {
		return 0
	}
	entries, err := takeSpool(path)
	if err != nil {
		return 0
	}
	cutoff := s.now().Add(-spoolMaxAge).UnixMilli()
	n := 0
	for _, e := range entries {
		if e.TimeUnixMs < cutoff {
			continue
		}
		// NOT_FOUND (unknown agent) and the like: nothing to apply.
		if s.ReportHook(ctx, e.AgentID, e.Event, e.Payload) == nil {
			n++
		}
	}
	return n
}

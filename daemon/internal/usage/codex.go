package usage

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Codex usage comes from the token_count events Codex writes to its
// session files (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl), the same
// files the knowledge transcripts read. No codex process is started.
//
// UNVERIFIED: written from the Codex sources and docs; no codex binary was
// available to record a session. The contract test reads
// testdata/codex-rollout.jsonl, which is put together by hand. Lines used:
//
//	{"timestamp":"...","type":"event_msg","payload":{"type":"token_count","info":{...},
//	  "rate_limits":{"primary":{"used_percent":12.0,"window_minutes":300,"resets_in_seconds":3600},
//	                 "secondary":{"used_percent":40.0,"window_minutes":10080,"resets_at":1796986800}}}}
//
// Older Codex versions wrote the flat form
// {"primary_used_percent":..,"primary_window_minutes":..,"primary_resets_in_seconds":..,"secondary_...":..}.
// Both are read; a line without rate_limits is skipped.

// codexFiles is how many of the newest session files are searched for a
// token_count with rate_limits.
const codexFiles = 4

// codexTail is how much of the end of each file is read.
const codexTail = 512 << 10

type codexCache struct {
	mu sync.Mutex
	// key of the newest file read: path, size and mtime.
	path    string
	size    int64
	modTime time.Time
}

func defaultCodexHome() string {
	if d := os.Getenv("CODEX_HOME"); d != "" {
		return d
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".codex")
}

// RefreshCodex reads the newest Codex rate_limits when the newest session
// file changed since the last read, and records them.
func (s *Service) RefreshCodex(ctx context.Context) {
	if !s.installed(ctx, CLICodex) {
		return // a past install's session files say nothing about now
	}
	c := &s.codex
	c.mu.Lock()
	defer c.mu.Unlock()
	files := newestFiles(filepath.Join(s.opts.CodexHome, "sessions"), codexFiles)
	if len(files) == 0 {
		return
	}
	fi, err := os.Stat(files[0])
	if err != nil {
		return
	}
	if files[0] == c.path && fi.Size() == c.size && fi.ModTime().Equal(c.modTime) {
		return
	}
	c.path, c.size, c.modTime = files[0], fi.Size(), fi.ModTime()
	for _, f := range files {
		if ctx.Err() != nil {
			return
		}
		windows, at, ok := readCodexFile(f)
		if !ok {
			continue
		}
		s.upsert(ctx, CLICodex, func(snap *avenv1.UsageSnapshot) bool {
			if snap.ObservedAtUnixMs > at.UnixMilli() && (snap.Source == SourceCodexSession || snap.Source == SourceLive) {
				return false // what we have is newer
			}
			changed := !windowsEqual(snap.Windows, windows) || snap.Source != SourceCodexSession
			snap.Windows, snap.Source, snap.ObservedAtUnixMs = windows, SourceCodexSession, at.UnixMilli()
			return changed
		})
		return
	}
}

// newestFiles returns up to n *.jsonl files under dir, newest first by
// name: Codex names directories by date and files by start time, so a
// walk in reverse name order meets the newest first.
func newestFiles(dir string, n int) []string {
	var out []string
	var walk func(d string, depth int)
	walk = func(d string, depth int) {
		if depth > 5 || len(out) >= n {
			return
		}
		ents, err := os.ReadDir(d)
		if err != nil {
			return
		}
		slices.Reverse(ents) // ReadDir sorts by name
		for _, e := range ents {
			if len(out) >= n {
				return
			}
			p := filepath.Join(d, e.Name())
			if e.IsDir() {
				walk(p, depth+1)
			} else if strings.HasSuffix(e.Name(), ".jsonl") {
				out = append(out, p)
			}
		}
	}
	walk(dir, 0)
	return out
}

// readCodexFile returns the rate limits of the last token_count line in
// the file's tail that has them, with that line's time.
func readCodexFile(path string) ([]*avenv1.UsageWindow, time.Time, bool) {
	f, err := os.Open(path)
	if err != nil {
		return nil, time.Time{}, false
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, time.Time{}, false
	}
	off := max(fi.Size()-codexTail, 0)
	b, err := io.ReadAll(io.NewSectionReader(f, off, fi.Size()-off))
	if err != nil {
		return nil, time.Time{}, false
	}
	lines := bytes.Split(b, []byte("\n"))
	if off > 0 && len(lines) > 0 {
		lines = lines[1:] // cut mid-line
	}
	for i := len(lines) - 1; i >= 0; i-- {
		if !bytes.Contains(lines[i], []byte(`"rate_limits"`)) {
			continue
		}
		if ws, at, ok := parseCodexLine(lines[i], fi.ModTime()); ok {
			return ws, at, true
		}
	}
	return nil, time.Time{}, false
}

type codexLimit struct {
	UsedPercent     *float64        `json:"used_percent"`
	WindowMinutes   uint32          `json:"window_minutes"`
	ResetsInSeconds *float64        `json:"resets_in_seconds"`
	ResetsAt        json.RawMessage `json:"resets_at"`
}

type codexRateLimits struct {
	Primary   *codexLimit `json:"primary"`
	Secondary *codexLimit `json:"secondary"`

	PrimaryUsedPercent       *float64 `json:"primary_used_percent"`
	SecondaryUsedPercent     *float64 `json:"secondary_used_percent"`
	PrimaryWindowMinutes     uint32   `json:"primary_window_minutes"`
	SecondaryWindowMinutes   uint32   `json:"secondary_window_minutes"`
	PrimaryResetsInSeconds   *float64 `json:"primary_resets_in_seconds"`
	SecondaryResetsInSeconds *float64 `json:"secondary_resets_in_seconds"`
}

type codexEventLine struct {
	Timestamp string `json:"timestamp"`
	Type      string `json:"type"`
	Payload   *struct {
		Type       string           `json:"type"`
		RateLimits *codexRateLimits `json:"rate_limits"`
	} `json:"payload"`
	// Some versions put the event at the top level ("msg" in exec logs).
	Msg *struct {
		Type       string           `json:"type"`
		RateLimits *codexRateLimits `json:"rate_limits"`
	} `json:"msg"`
}

// parseCodexLine reads one session line; fallback is the time used when
// the line has no timestamp.
func parseCodexLine(line []byte, fallback time.Time) ([]*avenv1.UsageWindow, time.Time, bool) {
	var l codexEventLine
	if json.Unmarshal(line, &l) != nil {
		return nil, time.Time{}, false
	}
	var rl *codexRateLimits
	switch {
	case l.Payload != nil && l.Payload.Type == "token_count":
		rl = l.Payload.RateLimits
	case l.Msg != nil && l.Msg.Type == "token_count":
		rl = l.Msg.RateLimits
	}
	if rl == nil {
		return nil, time.Time{}, false
	}
	at := fallback
	if t, err := time.Parse(time.RFC3339Nano, l.Timestamp); err == nil {
		at = t
	}
	if rl.Primary == nil && rl.PrimaryUsedPercent != nil {
		rl.Primary = &codexLimit{UsedPercent: rl.PrimaryUsedPercent, WindowMinutes: rl.PrimaryWindowMinutes, ResetsInSeconds: rl.PrimaryResetsInSeconds}
	}
	if rl.Secondary == nil && rl.SecondaryUsedPercent != nil {
		rl.Secondary = &codexLimit{UsedPercent: rl.SecondaryUsedPercent, WindowMinutes: rl.SecondaryWindowMinutes, ResetsInSeconds: rl.SecondaryResetsInSeconds}
	}
	var out []*avenv1.UsageWindow
	for i, lim := range []*codexLimit{rl.Primary, rl.Secondary} {
		if lim == nil || lim.UsedPercent == nil {
			continue
		}
		minutes := lim.WindowMinutes
		if minutes == 0 {
			minutes = []uint32{300, 7 * 24 * 60}[i] // Codex's defaults
		}
		w := &avenv1.UsageWindow{Id: windowID(minutes), WindowMinutes: minutes, UsedPercent: clampPercent(*lim.UsedPercent)}
		if r := parseTime(lim.ResetsAt); r > 0 {
			w.ResetsAtUnixMs = r
		} else if lim.ResetsInSeconds != nil && *lim.ResetsInSeconds >= 0 {
			w.ResetsAtUnixMs = at.Add(time.Duration(*lim.ResetsInSeconds * float64(time.Second))).UnixMilli()
		}
		out = append(out, w)
	}
	if len(out) == 0 {
		return nil, time.Time{}, false
	}
	sortWindows(out)
	return out, at, true
}

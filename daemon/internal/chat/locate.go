package chat

import (
	"bufio"
	"encoding/json"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// codexSessions is where Codex keeps its rollout files.
func codexSessions() string {
	dir := os.Getenv("CODEX_HOME")
	if dir == "" {
		home, _ := os.UserHomeDir()
		dir = filepath.Join(home, ".codex")
	}
	return filepath.Join(dir, "sessions")
}

// startSlack: a rollout may start a little before Aven records the agent
// as started (clocks, the CLI's own start).
const startSlack = 10 * time.Second

// locateCodex finds the rollout of a Codex agent: Codex names no file to
// Aven (its notify payload has no path), so it is the first rollout in
// root that started at or after the agent, in the agent's cwd. Files not
// written since the agent started are not opened.
func locateCodex(root string, a *avenv1.Agent) string {
	started := time.UnixMilli(a.GetStartedAtUnixMs()).Add(-startSlack)
	cwd := filepath.Clean(a.GetCwd())
	if a.GetCwd() == "" {
		return ""
	}
	best, bestAt := "", time.Time{}
	_ = filepath.WalkDir(root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(p, ".jsonl") {
			return nil
		}
		fi, err := d.Info()
		if err != nil || fi.ModTime().Before(started) {
			return nil
		}
		metaCwd, at := codexMeta(p)
		if at.IsZero() {
			at = fi.ModTime()
		}
		if filepath.Clean(metaCwd) != cwd || at.Before(started) {
			return nil
		}
		if best == "" || at.Before(bestAt) {
			best, bestAt = p, at
		}
		return nil
	})
	return best
}

// codexMeta reads a rollout's cwd and start from its session_meta line.
func codexMeta(path string) (cwd string, at time.Time) {
	f, err := os.Open(path)
	if err != nil {
		return "", time.Time{}
	}
	defer f.Close()
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64<<10), 4<<20)
	for i := 0; i < 5 && sc.Scan(); i++ {
		var l struct {
			Timestamp string `json:"timestamp"`
			Type      string `json:"type"`
			Payload   struct {
				Cwd       string `json:"cwd"`
				Timestamp string `json:"timestamp"`
			} `json:"payload"`
			// Legacy files: a bare first object.
			Cwd string `json:"cwd"`
		}
		if json.Unmarshal(sc.Bytes(), &l) != nil {
			continue
		}
		if l.Type == "session_meta" {
			at = parseTime(l.Payload.Timestamp)
			if at.IsZero() {
				at = parseTime(l.Timestamp)
			}
			return l.Payload.Cwd, at
		}
		if l.Cwd != "" {
			return l.Cwd, parseTime(l.Timestamp)
		}
	}
	return "", time.Time{}
}

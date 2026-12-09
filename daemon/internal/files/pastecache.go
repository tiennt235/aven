package files

import (
	"context"
	"log/slog"
	"os"
	"path/filepath"
	"time"
)

// Images pasted into a terminal are uploaded to ~/.cache/aven/paste on
// the session's machine (files dropped on it go into a folder there, under
// their own names), and the terminal gets their path. Nothing else refers
// to them, so they are deleted after a week.
const (
	PasteDir      = ".cache/aven/paste"
	PasteMaxAge   = 7 * 24 * time.Hour
	pasteInterval = 24 * time.Hour
)

// CleanPasteDir deletes the files and folders directly in dir whose mtime
// is older than maxAge before now, and returns how many it removed. A
// missing dir is not an error; symlinks and other entries are left alone.
func CleanPasteDir(dir string, maxAge time.Duration, now time.Time) (int, error) {
	entries, err := os.ReadDir(dir)
	if os.IsNotExist(err) {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	n := 0
	for _, e := range entries {
		if !e.Type().IsRegular() && !e.IsDir() {
			continue
		}
		fi, err := e.Info()
		if err != nil || now.Sub(fi.ModTime()) <= maxAge {
			continue
		}
		if os.RemoveAll(filepath.Join(dir, e.Name())) == nil {
			n++
		}
	}
	return n, nil
}

// RunPasteCleanup cleans ~/.cache/aven/paste under home now and then once
// a day until ctx ends.
func RunPasteCleanup(ctx context.Context, home string, log *slog.Logger) {
	if home == "" {
		return
	}
	dir := filepath.Join(home, filepath.FromSlash(PasteDir))
	clean := func() {
		n, err := CleanPasteDir(dir, PasteMaxAge, time.Now())
		if err != nil {
			log.Warn("paste cache cleanup", "dir", dir, "err", err)
		} else if n > 0 {
			log.Info("paste cache cleanup", "dir", dir, "removed", n)
		}
	}
	clean()
	t := time.NewTicker(pasteInterval)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			clean()
		}
	}
}

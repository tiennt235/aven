package files

import (
	"context"
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/fsnotify/fsnotify"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// maxWatches bounds the directories one recursive watch registers;
// kqueue on macOS also spends a descriptor per file, so stay modest. A
// variable so tests can lower it.
var maxWatches = 10000

const (
	// coalesceDelay batches bursts (a build, a git checkout) into one flush
	// with one change per path.
	coalesceDelay = 100 * time.Millisecond
)

var errTooManyWatches = errors.New("too many watches")

type watcher struct {
	w         *fsnotify.Watcher
	recursive bool
	dirs      map[string]bool

	// Coalesced changes, in first-seen order.
	order   []string
	pending map[string]avenv1.FileChangeOp
}

// watch streams changes under root until ctx is done. A file root reports
// changes to that file only (watched through its parent directory, which
// survives editors replacing the file).
func watch(ctx context.Context, root string, recursive bool, emit func(*avenv1.FileChange) error) error {
	fi, err := os.Stat(root)
	if err != nil {
		return fsErr(err)
	}
	fw, err := fsnotify.NewWatcher()
	if err != nil {
		return err
	}
	defer fw.Close()
	wt := &watcher{w: fw, recursive: recursive && fi.IsDir(), dirs: map[string]bool{}, pending: map[string]avenv1.FileChangeOp{}}

	onlyFile := ""
	if fi.IsDir() {
		err = wt.addTree(root, false)
	} else {
		onlyFile = root
		err = wt.add(filepath.Dir(root))
	}
	if err != nil {
		return watchErr(err)
	}

	var timer <-chan time.Time
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case ev, ok := <-fw.Events:
			if !ok {
				return nil
			}
			name := filepath.Clean(ev.Name)
			if onlyFile != "" && name != onlyFile {
				continue
			}
			if err := wt.handle(name, ev.Op); err != nil {
				return watchErr(err)
			}
			if timer == nil && len(wt.order) > 0 {
				timer = time.After(coalesceDelay)
			}
		case err, ok := <-fw.Errors:
			if !ok {
				return nil
			}
			if errors.Is(err, fsnotify.ErrEventOverflow) {
				return rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "too many changes at once; watch again and re-list")
			}
			return err
		case <-timer:
			timer = nil
			if err := wt.flush(emit); err != nil {
				return err
			}
		}
	}
}

func watchErr(err error) error {
	if errors.Is(err, errTooManyWatches) {
		return rpc.InvalidArgument("too many directories to watch recursively (limit %d); watch a smaller tree", maxWatches)
	}
	return fsErr(err)
}

func (wt *watcher) add(dir string) error {
	if wt.dirs[dir] {
		return nil
	}
	if len(wt.dirs) >= maxWatches {
		return errTooManyWatches
	}
	if err := wt.w.Add(dir); err != nil {
		return err
	}
	wt.dirs[dir] = true
	return nil
}

// addTree watches dir and, when recursive, every directory below it
// (symlinked directories are not followed). For a directory that appeared
// while watching, entries found inside are reported as created: they may
// predate the new watch.
func (wt *watcher) addTree(dir string, created bool) error {
	if !wt.recursive {
		return wt.add(dir)
	}
	return filepath.WalkDir(dir, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			if p == dir {
				return err
			}
			return nil // unreadable subtree or removed meanwhile: skip it
		}
		if created && p != dir {
			wt.record(p, avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED)
		}
		if !d.IsDir() {
			return nil
		}
		if err := wt.add(p); err != nil {
			if errors.Is(err, errTooManyWatches) || p == dir {
				return err
			}
			return fs.SkipDir
		}
		return nil
	})
}

func (wt *watcher) handle(name string, op fsnotify.Op) error {
	switch {
	case op.Has(fsnotify.Create):
		wt.record(name, avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED)
		if fi, err := os.Lstat(name); err == nil && fi.IsDir() && wt.recursive {
			if err := wt.addTree(name, true); err != nil && errors.Is(err, errTooManyWatches) {
				return err
			}
		}
	case op.Has(fsnotify.Remove):
		wt.record(name, avenv1.FileChangeOp_FILE_CHANGE_OP_REMOVED)
		wt.forget(name)
	case op.Has(fsnotify.Rename):
		wt.record(name, avenv1.FileChangeOp_FILE_CHANGE_OP_RENAMED)
		wt.forget(name)
	case op.Has(fsnotify.Write), op.Has(fsnotify.Chmod):
		wt.record(name, avenv1.FileChangeOp_FILE_CHANGE_OP_MODIFIED)
	}
	return nil
}

// forget drops the watches on a removed or renamed directory and below; a
// renamed directory is watched again under its new name by its Create.
func (wt *watcher) forget(name string) {
	prefix := name + string(filepath.Separator)
	for d := range wt.dirs {
		if d == name || strings.HasPrefix(d, prefix) {
			delete(wt.dirs, d)
			_ = wt.w.Remove(d)
		}
	}
}

func (wt *watcher) record(path string, op avenv1.FileChangeOp) {
	prev, seen := wt.pending[path]
	if !seen {
		wt.order = append(wt.order, path)
	}
	// A file created and then written within one burst is still new.
	if prev == avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED && op == avenv1.FileChangeOp_FILE_CHANGE_OP_MODIFIED {
		return
	}
	wt.pending[path] = op
}

func (wt *watcher) flush(emit func(*avenv1.FileChange) error) error {
	order := wt.order
	wt.order = nil
	for _, p := range order {
		op := wt.pending[p]
		delete(wt.pending, p)
		if err := emit(&avenv1.FileChange{Path: p, Op: op}); err != nil {
			return err
		}
	}
	return nil
}

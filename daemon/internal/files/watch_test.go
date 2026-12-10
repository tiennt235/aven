package files

import (
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// watchStream starts watch_path and returns a channel of its frames. It
// returns once the watch is live: it keeps touching a probe file in root
// until the change arrives.
func watchStream(t *testing.T, c *rpc.TestClient, root string, recursive bool) (uint64, <-chan *avenv1.ServerFrame) {
	t.Helper()
	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchPath{WatchPath: &avenv1.WatchPathRequest{Path: root, Recursive: recursive}}})
	frames := make(chan *avenv1.ServerFrame, 1000)
	done := make(chan struct{})
	// End the stream before the client closes, so the reader goroutine
	// never reads from a closed connection.
	t.Cleanup(func() {
		c.Cancel(id)
		<-done
	})
	go func() {
		defer close(done)
		for {
			f := c.Next(id)
			frames <- f
			if f.End {
				close(frames)
				return
			}
		}
	}()
	probe := filepath.Join(root, ".probe")
	tick := time.NewTicker(50 * time.Millisecond)
	defer tick.Stop()
	deadline := time.After(5 * time.Second)
	for {
		select {
		case f, ok := <-frames:
			if !ok || f.GetError() != nil {
				t.Fatalf("watch ended: %v", f)
			}
			if f.GetFileChange().GetPath() == probe {
				os.Remove(probe)
				// Let the probe's removal flush before the test's own changes.
				time.Sleep(3 * coalesceDelay)
				drain(frames)
				return id, frames
			}
		case <-tick.C:
			os.WriteFile(probe, []byte("x"), 0o644)
		case <-deadline:
			t.Fatal("watch never became live")
		}
	}
}

func drain(ch <-chan *avenv1.ServerFrame) {
	for {
		select {
		case <-ch:
		default:
			return
		}
	}
}

// waitChange reads frames until one reports op on path.
func waitChange(t *testing.T, frames <-chan *avenv1.ServerFrame, path string, op avenv1.FileChangeOp) {
	t.Helper()
	deadline := time.After(5 * time.Second)
	var seen []string
	for {
		select {
		case f, ok := <-frames:
			if !ok {
				t.Fatalf("stream ended waiting for %v %s; seen %v", op, path, seen)
			}
			ch := f.GetFileChange()
			if ch.GetPath() == path && ch.GetOp() == op {
				return
			}
			seen = append(seen, fmt.Sprintf("%v %s", ch.GetOp(), ch.GetPath()))
		case <-deadline:
			t.Fatalf("no %v for %s; seen %v", op, path, seen)
		}
	}
}

func TestWatchRecursive(t *testing.T) {
	c, _, _ := start(t, Options{})
	root := t.TempDir()
	os.MkdirAll(filepath.Join(root, "existing", "deep"), 0o755)
	_, frames := watchStream(t, c, root, true)

	// A file in a directory that existed before the watch.
	f1 := filepath.Join(root, "existing", "deep", "one.txt")
	os.WriteFile(f1, []byte("1"), 0o644)
	waitChange(t, frames, f1, avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED)

	// Directories created during the watch are watched too, along with
	// files created in them before their watch was added.
	nested := filepath.Join(root, "new", "a", "b")
	os.MkdirAll(nested, 0o755)
	f2 := filepath.Join(nested, "two.txt")
	os.WriteFile(f2, []byte("2"), 0o644)
	waitChange(t, frames, f2, avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED)

	time.Sleep(3 * coalesceDelay)
	os.WriteFile(f2, []byte("changed"), 0o644)
	waitChange(t, frames, f2, avenv1.FileChangeOp_FILE_CHANGE_OP_MODIFIED)

	f3 := filepath.Join(nested, "three.txt")
	if err := os.Rename(f2, f3); err != nil {
		t.Fatal(err)
	}
	waitChange(t, frames, f2, avenv1.FileChangeOp_FILE_CHANGE_OP_RENAMED)

	os.Remove(f3)
	waitChange(t, frames, f3, avenv1.FileChangeOp_FILE_CHANGE_OP_REMOVED)

	if onWindows {
		return // renaming a directory with open change handles differs on Windows
	}
	// A renamed directory keeps reporting under its new name.
	moved := filepath.Join(root, "moved")
	if err := os.Rename(filepath.Join(root, "new"), moved); err != nil {
		t.Fatal(err)
	}
	waitChange(t, frames, moved, avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED)
	time.Sleep(3 * coalesceDelay)
	f4 := filepath.Join(moved, "a", "b", "four.txt")
	os.WriteFile(f4, []byte("4"), 0o644)
	waitChange(t, frames, f4, avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED)
}

func TestWatchCoalesces(t *testing.T) {
	c, _, _ := start(t, Options{})
	root := t.TempDir()
	_, frames := watchStream(t, c, root, false)
	p := filepath.Join(root, "burst.txt")
	began := time.Now()
	for i := range 50 {
		os.WriteFile(p, fmt.Appendf(nil, "%d", i), 0o644)
	}
	burst := time.Since(began)
	waitChange(t, frames, p, avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED)
	time.Sleep(5 * coalesceDelay)
	n := 0
	for len(frames) > 0 {
		if (<-frames).GetFileChange().GetPath() == p {
			n++
		}
	}
	// At most one frame per coalesce window the burst spanned, plus the
	// creation and a trailing write; never one frame per write. On a slow
	// runner the 50 writes can span several windows.
	if limit := 2 + int(burst/coalesceDelay); n > limit {
		t.Fatalf("burst of 50 writes over %s produced %d frames, want <= %d", burst, n, limit)
	}
}

func TestWatchNonRecursiveAndFile(t *testing.T) {
	c, _, _ := start(t, Options{})
	root := t.TempDir()
	sub := filepath.Join(root, "sub")
	os.Mkdir(sub, 0o755)
	_, frames := watchStream(t, c, root, false)
	os.WriteFile(filepath.Join(sub, "ignored.txt"), []byte("x"), 0o644)
	top := filepath.Join(root, "top.txt")
	os.WriteFile(top, []byte("x"), 0o644)
	waitChange(t, frames, top, avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED)
	for len(frames) > 0 {
		if p := (<-frames).GetFileChange().GetPath(); p == filepath.Join(sub, "ignored.txt") {
			t.Fatal("non-recursive watch reported a change in a subdirectory")
		}
	}

}

// Watching a file reports that file only, even when an editor replaces it
// by rename.
func TestWatchFile(t *testing.T) {
	c, _, _ := start(t, Options{})
	root := t.TempDir()
	top := filepath.Join(root, "top.txt")
	os.WriteFile(top, []byte("x"), 0o644)
	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchPath{WatchPath: &avenv1.WatchPathRequest{Path: top}}})
	time.Sleep(200 * time.Millisecond)
	os.WriteFile(filepath.Join(root, "other.txt"), []byte("x"), 0o644)
	tmp := filepath.Join(root, "top.tmp")
	os.WriteFile(tmp, []byte("new"), 0o644)
	os.Rename(tmp, top)
	f := c.Next(id)
	if f.GetFileChange().GetPath() != top {
		t.Fatalf("file watch reported %v", f)
	}
	c.Cancel(id)
}

func TestWatchLimit(t *testing.T) {
	old := maxWatches
	maxWatches = 3
	t.Cleanup(func() { maxWatches = old })
	c, _, _ := start(t, Options{})
	root := t.TempDir()
	for i := range 5 {
		os.Mkdir(filepath.Join(root, fmt.Sprint(i)), 0o755)
	}
	f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchPath{WatchPath: &avenv1.WatchPathRequest{Path: root, Recursive: true}}})
	wantErr(t, f, avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "too many directories")

	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchPath{WatchPath: &avenv1.WatchPathRequest{Path: filepath.Join(root, "missing")}}})
	wantErr(t, f, avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
}

func TestWatchReportsOnChange(t *testing.T) {
	seen := make(chan string, 100)
	c, _, _ := start(t, Options{OnChange: func(p string) { seen <- p }})
	root := t.TempDir()
	_, frames := watchStream(t, c, root, true)
	f := filepath.Join(root, "a.txt")
	os.WriteFile(f, []byte("1"), 0o644)
	waitChange(t, frames, f, avenv1.FileChangeOp_FILE_CHANGE_OP_CREATED)
	deadline := time.After(5 * time.Second)
	for {
		select {
		case p := <-seen:
			if p == f {
				return
			}
		case <-deadline:
			t.Fatal("OnChange never saw", f)
		}
	}
}

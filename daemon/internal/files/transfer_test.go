package files

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// fakeRemote serves machine "m1" from a real files.Service on its own
// test server, so remote transfers exercise real frames. delay slows
// every call down.
type fakeRemote struct {
	mu    sync.Mutex
	c     *rpc.TestClient
	delay time.Duration
	calls int
}

func newFakeRemote(t *testing.T, delay time.Duration) *fakeRemote {
	srv := rpc.NewTestServer(t)
	svc := New(events.New(), Options{})
	svc.Register(srv)
	t.Cleanup(svc.Close)
	return &fakeRemote{c: rpc.StartTest(t, srv), delay: delay}
}

func (r *fakeRemote) Call(ctx context.Context, machineID string, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	if machineID != "m1" {
		return nil, errors.New("unknown machine " + machineID)
	}
	if f.Machine != "" {
		return nil, errors.New("frame must not carry a machine")
	}
	select {
	case <-time.After(r.delay):
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	r.mu.Lock()
	defer r.mu.Unlock()
	r.calls++
	f.Id = 0
	return r.c.Call(f), nil
}

func startTransfer(t *testing.T, c *rpc.TestClient, req *avenv1.StartTransferRequest) *avenv1.Transfer {
	t.Helper()
	tr := wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartTransfer{StartTransfer: req}})).GetTransfer()
	if tr.Id == "" || tr.State != avenv1.TransferState_TRANSFER_STATE_QUEUED {
		t.Fatalf("start = %v", tr)
	}
	return tr
}

func listTransfers(t *testing.T, c *rpc.TestClient) []*avenv1.Transfer {
	t.Helper()
	return wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListTransfers{ListTransfers: &avenv1.ListTransfersRequest{}}})).GetTransferList().GetTransfers()
}

func getTransfer(t *testing.T, c *rpc.TestClient, id string) *avenv1.Transfer {
	t.Helper()
	for _, tr := range listTransfers(t, c) {
		if tr.Id == id {
			return tr
		}
	}
	t.Fatalf("transfer %s not listed", id)
	return nil
}

// waitTransfer polls until the transfer satisfies cond.
func waitTransfer(t *testing.T, c *rpc.TestClient, id string, cond func(*avenv1.Transfer) bool) *avenv1.Transfer {
	t.Helper()
	deadline := time.Now().Add(20 * time.Second)
	for {
		tr := getTransfer(t, c, id)
		if cond(tr) {
			return tr
		}
		if time.Now().After(deadline) {
			t.Fatalf("transfer stuck: %v", tr)
		}
		time.Sleep(20 * time.Millisecond)
	}
}

func waitFinished(t *testing.T, c *rpc.TestClient, id string) *avenv1.Transfer {
	t.Helper()
	return waitTransfer(t, c, id, func(tr *avenv1.Transfer) bool { return finished(tr.State) })
}

func wantDone(t *testing.T, c *rpc.TestClient, id string) *avenv1.Transfer {
	t.Helper()
	tr := waitFinished(t, c, id)
	if tr.State != avenv1.TransferState_TRANSFER_STATE_DONE {
		t.Fatalf("transfer %v: %s", tr.State, tr.Error)
	}
	return tr
}

func randomFile(t *testing.T, p string, size int, mode os.FileMode) []byte {
	t.Helper()
	b := make([]byte, size)
	rand.Read(b)
	mustWrite(t, p, string(b), mode)
	return b
}

// sampleTree builds a tree with nested dirs, a hidden file, an empty file,
// a multi-chunk file and symlinks; it returns the big file's content.
func sampleTree(t *testing.T, root string) []byte {
	t.Helper()
	mustWrite(t, filepath.Join(root, "README.md"), "# hi\n", 0o644)
	mustWrite(t, filepath.Join(root, ".env"), "SECRET=1", 0o600)
	mustWrite(t, filepath.Join(root, "empty"), "", 0o644)
	mustWrite(t, filepath.Join(root, "bin", "run.sh"), "#!/bin/sh\necho hi\n", 0o755)
	big := randomFile(t, filepath.Join(root, "data", "deep", "big.bin"), chunkSize*2+123, 0o640)
	os.Mkdir(filepath.Join(root, "emptydir"), 0o750)
	os.Symlink("bin/run.sh", filepath.Join(root, "run"))
	os.Symlink("data", filepath.Join(root, "data-link"))
	return big
}

func checkFile(t *testing.T, p string, want []byte, mode os.FileMode) {
	t.Helper()
	got, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(got, want) {
		t.Fatalf("%s: content differs (%d vs %d bytes)", p, len(got), len(want))
	}
	if mode != 0 && !onWindows {
		if fi, _ := os.Stat(p); fi.Mode().Perm() != mode {
			t.Fatalf("%s: mode %v, want %v", p, fi.Mode().Perm(), mode)
		}
	}
}

// noParts fails if any .aven-part file is left under root.
func noParts(t *testing.T, root string) {
	t.Helper()
	filepath.Walk(root, func(p string, _ os.FileInfo, _ error) error {
		if strings.HasSuffix(p, partSuffix) {
			t.Errorf("leftover part file %s", p)
		}
		return nil
	})
}

func checkSampleTree(t *testing.T, dst string, big []byte, links bool) {
	t.Helper()
	checkFile(t, filepath.Join(dst, "README.md"), []byte("# hi\n"), 0)
	checkFile(t, filepath.Join(dst, "empty"), nil, 0)
	checkFile(t, filepath.Join(dst, "data", "deep", "big.bin"), big, 0)
	if fi, err := os.Stat(filepath.Join(dst, "emptydir")); err != nil || !fi.IsDir() {
		t.Fatalf("emptydir: %v", err)
	}
	if links {
		if l, _ := os.Readlink(filepath.Join(dst, "run")); l != "bin/run.sh" {
			t.Fatalf("run symlink = %q", l)
		}
		if l, _ := os.Readlink(filepath.Join(dst, "data-link")); l != "data" {
			t.Fatalf("data-link symlink = %q", l)
		}
	}
	noParts(t, dst)
}

func TestTransferLocalFile(t *testing.T) {
	c, _, _ := start(t, Options{})
	src, dstDir := t.TempDir(), t.TempDir()
	want := randomFile(t, filepath.Join(src, "f.bin"), chunkSize*2+5, 0o750)
	dst := filepath.Join(dstDir, "sub", "copy.bin")

	tr := startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: filepath.Join(src, "f.bin"), DstPath: dst})
	tr = wantDone(t, c, tr.Id)
	if tr.FilesTotal != 1 || tr.FilesDone != 1 || tr.BytesTotal != uint64(len(want)) || tr.BytesDone != uint64(len(want)) {
		t.Fatalf("counters = %v", tr)
	}
	checkFile(t, dst, want, 0o750)
	noParts(t, dstDir)

	// Existing destination: refused without overwrite, replaced with it.
	tr = startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: filepath.Join(src, "f.bin"), DstPath: dst})
	tr = waitFinished(t, c, tr.Id)
	if tr.State != avenv1.TransferState_TRANSFER_STATE_FAILED || tr.Error != "destination exists" {
		t.Fatalf("no-overwrite = %v", tr)
	}
	want = randomFile(t, filepath.Join(src, "f.bin"), 1000, 0o644)
	tr = startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: filepath.Join(src, "f.bin"), DstPath: dst, Overwrite: true})
	wantDone(t, c, tr.Id)
	checkFile(t, dst, want, 0o644)

	tr = startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: filepath.Join(src, "missing"), DstPath: dst + "2"})
	if tr = waitFinished(t, c, tr.Id); tr.State != avenv1.TransferState_TRANSFER_STATE_FAILED || !strings.Contains(tr.Error, "source not found") {
		t.Fatalf("missing source = %v", tr)
	}
}

func TestTransferLocalTree(t *testing.T) {
	skipOnWindows(t, "symlinks, permission bits")
	c, _, _ := start(t, Options{})
	src, dst := t.TempDir(), filepath.Join(t.TempDir(), "copy")
	big := sampleTree(t, src)
	tr := startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: src, DstPath: dst})
	tr = wantDone(t, c, tr.Id)
	// README, .env, empty, run.sh, big.bin + 2 symlinks.
	if tr.FilesTotal != 7 || tr.FilesDone != 7 {
		t.Fatalf("counters = %v", tr)
	}
	checkSampleTree(t, dst, big, true)
	checkFile(t, filepath.Join(dst, ".env"), []byte("SECRET=1"), 0o600)
	checkFile(t, filepath.Join(dst, "bin", "run.sh"), []byte("#!/bin/sh\necho hi\n"), 0o755)
	if fi, _ := os.Stat(filepath.Join(dst, "emptydir")); fi.Mode().Perm() != 0o750 {
		t.Fatalf("dir mode = %v", fi.Mode())
	}

	// Overwrite merges into the existing tree.
	mustWrite(t, filepath.Join(src, "README.md"), "# v2\n", 0o644)
	tr = startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: src, DstPath: dst, Overwrite: true})
	wantDone(t, c, tr.Id)
	checkFile(t, filepath.Join(dst, "README.md"), []byte("# v2\n"), 0)
	if l, _ := os.Readlink(filepath.Join(dst, "run")); l != "bin/run.sh" {
		t.Fatalf("symlink after overwrite = %q", l)
	}
}

func TestTransferValidation(t *testing.T) {
	c, _, _ := start(t, Options{})
	call := func(req *avenv1.StartTransferRequest) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartTransfer{StartTransfer: req}})
	}
	a, b := filepath.Join(t.TempDir(), "a"), filepath.Join(t.TempDir(), "b")
	wantErr(t, call(&avenv1.StartTransferRequest{SrcMachine: "m1", SrcPath: "/a", DstPath: b}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "remote machines unavailable")
	wantErr(t, call(&avenv1.StartTransferRequest{SrcPath: a, DstMachine: "m1", DstPath: "/b"}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "remote machines unavailable")
	wantErr(t, call(&avenv1.StartTransferRequest{SrcPath: "rel", DstPath: b}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "absolute")
	wantErr(t, call(&avenv1.StartTransferRequest{SrcPath: a + string(filepath.Separator), DstPath: a}), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "same")
	wantErr(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CancelTransfer{CancelTransfer: &avenv1.CancelTransferRequest{TransferId: "xfr_nope"}}}), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
}

func TestTransferRemote(t *testing.T) {
	skipOnWindows(t, "the fake remote serves this machine's paths, and remotes are Linux/macOS")
	remote := newFakeRemote(t, 0)
	c, _, _ := start(t, Options{Remote: remote})
	src := t.TempDir()
	remoteDir := t.TempDir() // the "remote" machine's filesystem
	big := sampleTree(t, src)

	// Local → remote: symlinks to files become files, links to
	// directories are skipped.
	up := filepath.Join(remoteDir, "up")
	tr := startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: src, DstMachine: "m1", DstPath: up})
	tr = wantDone(t, c, tr.Id)
	if tr.FilesTotal != 6 || tr.FilesDone != 6 {
		t.Fatalf("counters = %v", tr)
	}
	checkSampleTree(t, up, big, false)
	checkFile(t, filepath.Join(up, "run"), []byte("#!/bin/sh\necho hi\n"), 0)
	if exists(filepath.Join(up, "data-link")) {
		t.Fatal("directory symlink copied to a remote machine")
	}

	// Modes reach the remote side through write_file/make_dir mode.
	checkFile(t, filepath.Join(up, ".env"), []byte("SECRET=1"), 0o600)
	checkFile(t, filepath.Join(up, "bin", "run.sh"), []byte("#!/bin/sh\necho hi\n"), 0o755)
	checkFile(t, filepath.Join(up, "data", "deep", "big.bin"), big, 0o640)
	if fi, _ := os.Stat(filepath.Join(up, "emptydir")); fi.Mode().Perm() != 0o750 {
		t.Fatalf("remote dir mode = %v", fi.Mode())
	}
	// A read-only file still copies (owner write is kept until the end).
	mustWrite(t, filepath.Join(src, "ro.txt"), "read only", 0o444)
	tr = startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: filepath.Join(src, "ro.txt"), DstMachine: "m1", DstPath: filepath.Join(remoteDir, "ro.txt")})
	wantDone(t, c, tr.Id)
	checkFile(t, filepath.Join(remoteDir, "ro.txt"), []byte("read only"), 0o444)
	os.Remove(filepath.Join(src, "ro.txt"))

	// Remote → local keeps modes.
	down := filepath.Join(t.TempDir(), "down")
	tr = startTransfer(t, c, &avenv1.StartTransferRequest{SrcMachine: "m1", SrcPath: up, DstPath: down})
	wantDone(t, c, tr.Id)
	checkSampleTree(t, down, big, false)
	checkFile(t, filepath.Join(down, ".env"), []byte("SECRET=1"), 0o600)
	checkFile(t, filepath.Join(down, "bin", "run.sh"), []byte("#!/bin/sh\necho hi\n"), 0o755)

	// Remote → remote (same machine, another directory), and the
	// overwrite guard over frames.
	again := filepath.Join(remoteDir, "again")
	tr = startTransfer(t, c, &avenv1.StartTransferRequest{SrcMachine: "m1", SrcPath: up, DstMachine: "m1", DstPath: again})
	wantDone(t, c, tr.Id)
	checkSampleTree(t, again, big, false)
	tr = startTransfer(t, c, &avenv1.StartTransferRequest{SrcMachine: "m1", SrcPath: up, DstMachine: "m1", DstPath: again})
	if tr = waitFinished(t, c, tr.Id); tr.Error != "destination exists" {
		t.Fatalf("remote no-overwrite = %v", tr)
	}

	// Unknown machine surfaces the remote error.
	tr = startTransfer(t, c, &avenv1.StartTransferRequest{SrcMachine: "m2", SrcPath: "/x", DstPath: filepath.Join(src, "x")})
	if tr = waitFinished(t, c, tr.Id); tr.State != avenv1.TransferState_TRANSFER_STATE_FAILED || !strings.Contains(tr.Error, "unknown machine") {
		t.Fatalf("unknown machine = %v", tr)
	}
}

func TestTransferCancelAndQueue(t *testing.T) {
	skipOnWindows(t, "the fake remote serves this machine's paths, and remotes are Linux/macOS")
	remote := newFakeRemote(t, 50*time.Millisecond)
	c, _, _ := start(t, Options{Remote: remote})
	src, remoteDir := t.TempDir(), t.TempDir()
	randomFile(t, filepath.Join(src, "big.bin"), chunkSize*6, 0o644)

	var ids []string
	for _, name := range []string{"a", "b", "c"} {
		tr := startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: filepath.Join(src, "big.bin"), DstMachine: "m1", DstPath: filepath.Join(remoteDir, name)})
		ids = append(ids, tr.Id)
	}
	// Two run, the third waits.
	waitTransfer(t, c, ids[1], func(tr *avenv1.Transfer) bool { return tr.State == avenv1.TransferState_TRANSFER_STATE_RUNNING })
	if tr := getTransfer(t, c, ids[2]); tr.State != avenv1.TransferState_TRANSFER_STATE_QUEUED {
		t.Fatalf("third transfer = %v", tr.State)
	}
	if l := listTransfers(t, c); len(l) != 3 || l[0].Id != ids[2] {
		t.Fatalf("list not newest first: %v", l)
	}

	// Cancel the first mid-way: its part file goes away.
	waitTransfer(t, c, ids[0], func(tr *avenv1.Transfer) bool { return tr.BytesDone > 0 })
	wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CancelTransfer{CancelTransfer: &avenv1.CancelTransferRequest{TransferId: ids[0]}}}))
	tr := waitFinished(t, c, ids[0])
	if tr.State != avenv1.TransferState_TRANSFER_STATE_CANCELLED || tr.BytesDone >= tr.BytesTotal {
		t.Fatalf("cancelled = %v", tr)
	}
	// The queued one starts in its slot.
	waitTransfer(t, c, ids[2], func(tr *avenv1.Transfer) bool { return tr.State != avenv1.TransferState_TRANSFER_STATE_QUEUED })
	for _, id := range ids[1:] {
		c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CancelTransfer{CancelTransfer: &avenv1.CancelTransferRequest{TransferId: id}}})
		if tr := waitFinished(t, c, id); tr.State != avenv1.TransferState_TRANSFER_STATE_CANCELLED {
			t.Fatalf("%s = %v", id, tr)
		}
	}
	noParts(t, remoteDir)
	for _, name := range []string{"a", "b", "c"} {
		if exists(filepath.Join(remoteDir, name)) {
			t.Fatalf("cancelled transfer left %s", name)
		}
	}
}

func TestTransferProgressEvents(t *testing.T) {
	skipOnWindows(t, "the fake remote serves this machine's paths, and remotes are Linux/macOS")
	remote := newFakeRemote(t, 60*time.Millisecond)
	c, bus, _ := start(t, Options{Remote: remote})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := bus.Subscribe(ctx)

	src, remoteDir := t.TempDir(), t.TempDir()
	size := chunkSize*5 + 1
	want := randomFile(t, filepath.Join(src, "f.bin"), size, 0o644)
	began := time.Now()
	tr := startTransfer(t, c, &avenv1.StartTransferRequest{SrcPath: filepath.Join(src, "f.bin"), DstMachine: "m1", DstPath: filepath.Join(remoteDir, "f.bin")})
	wantDone(t, c, tr.Id)
	took := time.Since(began)
	checkFile(t, filepath.Join(remoteDir, "f.bin"), want, 0)

	var got []*avenv1.Transfer
	for len(evs) > 0 {
		if u := (<-evs).GetTransferUpserted(); u.GetId() == tr.Id {
			got = append(got, u)
		}
	}
	if len(got) < 4 {
		t.Fatalf("only %d events", len(got))
	}
	if got[0].State != avenv1.TransferState_TRANSFER_STATE_QUEUED || got[1].State != avenv1.TransferState_TRANSFER_STATE_RUNNING || got[len(got)-1].State != avenv1.TransferState_TRANSFER_STATE_DONE {
		t.Fatalf("state sequence: %v ... %v", got[0].State, got[len(got)-1].State)
	}
	var mid int
	var last uint64
	for _, u := range got {
		if u.BytesDone < last {
			t.Fatalf("bytes_done went back: %d after %d", u.BytesDone, last)
		}
		last = u.BytesDone
		if u.State == avenv1.TransferState_TRANSFER_STATE_RUNNING && u.BytesDone > 0 && u.BytesDone < uint64(size) {
			mid++
		}
	}
	if mid == 0 {
		t.Fatal("no progress event between start and end")
	}
	// Throttled: ~5/s plus state changes (queued, running, totals, done).
	if limit := int(took/progressInterval) + 6; len(got) > limit {
		t.Fatalf("%d events in %v (limit %d)", len(got), took, limit)
	}
}

func TestTransferHistoryBounded(t *testing.T) {
	m := newTransfers(events.New(), nil)
	defer m.close()
	src := filepath.Join(t.TempDir(), "f")
	mustWrite(t, src, "x", 0o644)
	dir := t.TempDir()
	var last string
	for i := range keepTransfers + 20 {
		tr, err := m.start(&avenv1.StartTransferRequest{SrcPath: src, DstPath: filepath.Join(dir, fmt.Sprint(i))})
		if err != nil {
			t.Fatal(err)
		}
		last = tr.Id
	}
	// Let them all finish on their own (each is a one-byte local copy).
	for deadline := time.Now().Add(20 * time.Second); ; {
		l := m.list()
		if finished(l[0].State) && finished(l[len(l)-1].State) && len(l) <= keepTransfers {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("transfers did not finish")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if l := m.list(); len(l) != keepTransfers || l[0].Id != last {
		t.Fatalf("history = %d entries, newest %s", len(l), l[0].Id)
	}
}

// hostileRemote answers file calls with whatever a malicious daemon might
// send: dir /r/d lists entries, every other path is a 4-byte file.
type hostileRemote struct {
	entries []*avenv1.FileEntry
	chunk   *avenv1.FileChunk // nil: "test", eof
	noStat  bool              // stat_path replies carry no entry
}

func (r *hostileRemote) Call(_ context.Context, _ string, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	switch c := f.Call.(type) {
	case *avenv1.ClientFrame_StatPath:
		if r.noStat {
			return &avenv1.ServerFrame{}, nil
		}
		if c.StatPath.Path == "/r/d" {
			return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_FileEntry{FileEntry: &avenv1.FileEntry{Name: "d", Path: "/r/d", Kind: avenv1.FileKind_FILE_KIND_DIR}}}, nil
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_FileEntry{FileEntry: &avenv1.FileEntry{Path: c.StatPath.Path, Kind: avenv1.FileKind_FILE_KIND_FILE, Size: 4}}}, nil
	case *avenv1.ClientFrame_ListDir:
		if c.ListDir.Path == "/r/d" {
			return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_DirListing{DirListing: &avenv1.DirListing{Entries: r.entries}}}, nil
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_DirListing{DirListing: &avenv1.DirListing{}}}, nil
	case *avenv1.ClientFrame_ReadFile:
		ch := r.chunk
		if ch == nil {
			ch = &avenv1.FileChunk{Data: []byte("test"), Eof: true}
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_FileChunk{FileChunk: ch}}, nil
	}
	return nil, fmt.Errorf("unexpected call %T", f.Call)
}

func TestTransferRejectsHostileRemote(t *testing.T) {
	file := func(name, p string) *avenv1.FileEntry {
		return &avenv1.FileEntry{Name: name, Path: p, Kind: avenv1.FileKind_FILE_KIND_FILE, Size: 4}
	}
	cases := []struct {
		name   string
		remote *hostileRemote
		want   string
	}{
		{"dotdot", &hostileRemote{entries: []*avenv1.FileEntry{file("../x", "/r/d/x")}}, "invalid entry name"},
		{"nested dotdot", &hostileRemote{entries: []*avenv1.FileEntry{file("a/../../x", "/r/d/x")}}, "invalid entry name"},
		{"absolute", &hostileRemote{entries: []*avenv1.FileEntry{file("/tmp/x", "/r/d/x")}}, "invalid entry name"},
		{"backslash dotdot", &hostileRemote{entries: []*avenv1.FileEntry{file(`..\x`, `/r/d/..\x`)}}, "invalid entry name"},
		{"backslash", &hostileRemote{entries: []*avenv1.FileEntry{file(`a\b`, `/r/d/a\b`)}}, "invalid entry name"},
		{"drive", &hostileRemote{entries: []*avenv1.FileEntry{file(`C:\x`, `/r/d/C:\x`)}}, "invalid entry name"},
		{"empty", &hostileRemote{entries: []*avenv1.FileEntry{file("", "/r/d")}}, "invalid entry name"},
		{"dot", &hostileRemote{entries: []*avenv1.FileEntry{{Name: ".", Path: "/r/d", Kind: avenv1.FileKind_FILE_KIND_DIR}}}, "invalid entry name"},
		{"dotdot dir", &hostileRemote{entries: []*avenv1.FileEntry{{Name: "..", Path: "/r", Kind: avenv1.FileKind_FILE_KIND_DIR}}}, "invalid entry name"},
		{"nul", &hostileRemote{entries: []*avenv1.FileEntry{file("x\x00y", "/r/d/x\x00y")}}, "invalid entry name"},
		{"path elsewhere", &hostileRemote{entries: []*avenv1.FileEntry{file("x", "/etc/x")}}, "has path"},
		{"nil entry", &hostileRemote{entries: []*avenv1.FileEntry{nil}}, "empty entry"},
		{"unknown kind", &hostileRemote{entries: []*avenv1.FileEntry{{Name: "x", Path: "/r/d/x", Kind: 99}}}, "unknown kind"},
		{"no stat entry", &hostileRemote{noStat: true}, "no entry"},
		{"oversized chunk", &hostileRemote{entries: []*avenv1.FileEntry{file("x", "/r/d/x")}, chunk: &avenv1.FileChunk{Data: make([]byte, chunkSize+1), Eof: true}}, "byte read"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			c, _, _ := start(t, Options{Remote: tc.remote})
			parent := t.TempDir()
			dst := filepath.Join(parent, "a", "dst")
			tr := startTransfer(t, c, &avenv1.StartTransferRequest{SrcMachine: "m1", SrcPath: "/r/d", DstPath: dst})
			tr = waitFinished(t, c, tr.Id)
			if tr.State != avenv1.TransferState_TRANSFER_STATE_FAILED || !strings.Contains(tr.Error, tc.want) {
				t.Fatalf("transfer = %v, want failure with %q", tr, tc.want)
			}
			// Nothing was written next to or above the destination.
			var found []string
			filepath.WalkDir(parent, func(p string, d os.DirEntry, err error) error {
				if p != parent && !strings.HasPrefix(p, dst) && p != filepath.Join(parent, "a") {
					found = append(found, p)
				}
				return nil
			})
			if len(found) > 0 {
				t.Fatalf("written outside the destination: %v", found)
			}
		})
	}
}

func TestEntryNameAndInside(t *testing.T) {
	for _, n := range []string{"a", "a.txt", ".env", "..x", "x..", "a b", "ü"} {
		if err := checkEntryName(n); err != nil {
			t.Errorf("checkEntryName(%q) = %v", n, err)
		}
	}
	bad := []string{"", ".", "..", "a/b", `a\b`, "/a", `\a`, "a\x00", `C:\x`}
	if onWindows {
		bad = append(bad, "C:", "C:x")
	}
	for _, n := range bad {
		if checkEntryName(n) == nil {
			t.Errorf("checkEntryName(%q) accepted", n)
		}
	}
	root := filepath.Join(t.TempDir(), "dst")
	for p, want := range map[string]bool{
		root:                                 true,
		filepath.Join(root, "a", "b"):        true,
		filepath.Join(root, "..", "x"):       false,
		filepath.Join(root, "a", "..", ".."): false,
		root + "-other":                      false,
		filepath.Join(root, "..dot"):         true,
	} {
		if got := insideLocal(root, p); got != want {
			t.Errorf("insideLocal(%q, %q) = %v", root, p, got)
		}
	}
	for p, want := range map[string]bool{
		"/r/dst": true, "/r/dst/a": true, "/r/dst/../x": false, "/r/dst-x": false, "/r": false,
	} {
		if got := insideSlash("/r/dst", p); got != want {
			t.Errorf("insideSlash(%q) = %v", p, got)
		}
	}
	if !insideSlash("/", "/a") {
		t.Error("insideSlash under / failed")
	}
}

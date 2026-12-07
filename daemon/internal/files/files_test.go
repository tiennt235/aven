package files

import (
	"bytes"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// start serves a Service with opts on a test server and returns a client.
func start(t *testing.T, opts Options) (*rpc.TestClient, *events.Bus, *Service) {
	t.Helper()
	bus := events.New()
	svc := New(bus, opts)
	srv := rpc.NewTestServer(t)
	svc.Register(srv)
	c := rpc.StartTest(t, srv)
	t.Cleanup(svc.Close)
	return c, bus, svc
}

const onWindows = runtime.GOOS == "windows"

// skipOnWindows skips tests of unix-only behaviour (permission bits,
// umask, symlinks without privileges, slash-rooted remote paths).
func skipOnWindows(t *testing.T, why string) {
	t.Helper()
	if onWindows {
		t.Skip("unix only: " + why)
	}
}

// setHome points os.UserHomeDir at dir (HOME on unix, USERPROFILE on
// Windows).
func setHome(t *testing.T, dir string) {
	t.Setenv("HOME", dir)
	t.Setenv("USERPROFILE", dir)
}

func wantOK(t *testing.T, f *avenv1.ServerFrame) *avenv1.ServerFrame {
	t.Helper()
	if e := f.GetError(); e != nil {
		t.Fatalf("unexpected error %v: %s", e.Code, e.Message)
	}
	return f
}

func wantErr(t *testing.T, f *avenv1.ServerFrame, code avenv1.ErrorCode, contains string) {
	t.Helper()
	e := f.GetError()
	if e == nil {
		t.Fatalf("want %v error, got %v", code, f)
	}
	if e.Code != code || !strings.Contains(e.Message, contains) {
		t.Fatalf("want %v containing %q, got %v %q", code, contains, e.Code, e.Message)
	}
}

func mustWrite(t *testing.T, p string, data string, mode os.FileMode) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, []byte(data), mode); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(p, mode); err != nil {
		t.Fatal(err)
	}
}

func listReq(p string, hidden bool, limit uint32) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListDir{ListDir: &avenv1.ListDirRequest{Path: p, ShowHidden: hidden, Limit: limit}}}
}

func statReq(p string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StatPath{StatPath: &avenv1.StatPathRequest{Path: p}}}
}

func readReq(p string, off uint64, n uint32) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadFile{ReadFile: &avenv1.ReadFileRequest{Path: p, Offset: off, Length: n}}}
}

func writeReq(r *avenv1.WriteFileRequest) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteFile{WriteFile: r}}
}

func deleteReq(p string, recursive bool) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_DeletePath{DeletePath: &avenv1.DeletePathRequest{Path: p, Recursive: recursive}}}
}

func renameReq(from, to string, overwrite bool) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_RenamePath{RenamePath: &avenv1.RenamePathRequest{From: from, To: to, Overwrite: overwrite}}}
}

func TestResolvePath(t *testing.T) {
	home := t.TempDir()
	setHome(t, home)
	sep := string(filepath.Separator)
	for in, want := range map[string]string{
		"~":     home,
		"~/a/b": filepath.Join(home, "a/b"),
		home + sep + "x" + sep + ".." + sep + "y" + sep + sep + "z": filepath.Join(home, "y", "z"),
	} {
		got, err := resolvePath(in)
		if err != nil || got != want {
			t.Errorf("resolvePath(%q) = %q, %v; want %q", in, got, err, want)
		}
	}
	for _, bad := range []string{"", "rel/path", "~user/x", "./x"} {
		if _, err := resolvePath(bad); err == nil {
			t.Errorf("resolvePath(%q) succeeded", bad)
		}
	}
}

func TestListDir(t *testing.T) {
	skipOnWindows(t, "symlinks, permission bits") // TestListDirBasics runs everywhere
	c, _, _ := start(t, Options{})
	dir := t.TempDir()
	mustWrite(t, filepath.Join(dir, "b.txt"), "bb", 0o644)
	mustWrite(t, filepath.Join(dir, "A.txt"), "a", 0o600)
	mustWrite(t, filepath.Join(dir, ".hidden"), "h", 0o644)
	os.Mkdir(filepath.Join(dir, "zdir"), 0o755)
	os.Mkdir(filepath.Join(dir, "Bdir"), 0o755)
	os.Symlink("b.txt", filepath.Join(dir, "link-file"))
	os.Symlink("zdir", filepath.Join(dir, "link-dir"))
	os.Symlink("loop", filepath.Join(dir, "loop"))
	os.Symlink("missing", filepath.Join(dir, "broken"))

	l := wantOK(t, c.Call(listReq(dir, false, 0))).GetDirListing()
	var names []string
	for _, e := range l.Entries {
		names = append(names, e.Name)
	}
	want := "Bdir link-dir zdir A.txt b.txt broken link-file loop"
	if got := strings.Join(names, " "); got != want {
		t.Fatalf("order = %q, want %q", got, want)
	}
	byName := map[string]*avenv1.FileEntry{}
	for _, e := range l.Entries {
		byName[e.Name] = e
	}
	if e := byName["A.txt"]; e.Kind != avenv1.FileKind_FILE_KIND_FILE || e.Size != 1 || e.Mode != 0o600 || e.Path != filepath.Join(dir, "A.txt") || e.MtimeUnixMs == 0 {
		t.Errorf("A.txt = %v", e)
	}
	if e := byName["link-file"]; e.Kind != avenv1.FileKind_FILE_KIND_SYMLINK || e.LinkTarget != "b.txt" || e.LinkTargetKind != avenv1.FileKind_FILE_KIND_FILE {
		t.Errorf("link-file = %v", e)
	}
	if e := byName["link-dir"]; e.LinkTargetKind != avenv1.FileKind_FILE_KIND_DIR {
		t.Errorf("link-dir = %v", e)
	}
	for _, n := range []string{"loop", "broken"} {
		if e := byName[n]; e.Kind != avenv1.FileKind_FILE_KIND_SYMLINK || e.LinkTargetKind != avenv1.FileKind_FILE_KIND_UNSPECIFIED {
			t.Errorf("%s = %v", n, e)
		}
	}
	if l.Truncated {
		t.Error("truncated without limit")
	}

	l = wantOK(t, c.Call(listReq(dir, true, 0))).GetDirListing()
	if len(l.Entries) != 9 || l.Entries[3].Name != ".hidden" {
		t.Fatalf("show_hidden: %d entries, 4th %q", len(l.Entries), l.Entries[3].Name)
	}
	l = wantOK(t, c.Call(listReq(dir, false, 2))).GetDirListing()
	if len(l.Entries) != 2 || !l.Truncated {
		t.Fatalf("limit 2: %d entries, truncated %v", len(l.Entries), l.Truncated)
	}

	wantErr(t, c.Call(listReq(filepath.Join(dir, "nope"), false, 0)), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "nope")
	wantErr(t, c.Call(listReq("relative", false, 0)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "absolute")
	wantErr(t, c.Call(listReq(filepath.Join(dir, "b.txt"), false, 0)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "not a directory")

	if os.Geteuid() != 0 {
		locked := filepath.Join(dir, "locked")
		os.Mkdir(locked, 0o000)
		t.Cleanup(func() { os.Chmod(locked, 0o755) })
		wantErr(t, c.Call(listReq(locked, false, 0)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "permission denied")
	}
}

func TestStatPathTilde(t *testing.T) {
	home := t.TempDir()
	setHome(t, home)
	c, _, _ := start(t, Options{})
	mustWrite(t, filepath.Join(home, "notes.md"), "hello", 0o644)
	e := wantOK(t, c.Call(statReq("~/notes.md"))).GetFileEntry()
	if e.Path != filepath.Join(home, "notes.md") || e.Size != 5 || e.Name != "notes.md" {
		t.Fatalf("stat = %v", e)
	}
	e = wantOK(t, c.Call(statReq("~"))).GetFileEntry()
	if e.Kind != avenv1.FileKind_FILE_KIND_DIR {
		t.Fatalf("stat ~ = %v", e)
	}
	wantErr(t, c.Call(statReq("~/missing")), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "missing")
}

func TestReadFile(t *testing.T) {
	c, _, _ := start(t, Options{})
	dir := t.TempDir()
	p := filepath.Join(dir, "f")
	mustWrite(t, p, "0123456789", 0o644)

	ch := wantOK(t, c.Call(readReq(p, 3, 4))).GetFileChunk()
	if string(ch.Data) != "3456" || ch.Offset != 3 || ch.TotalSize != 10 || ch.Eof {
		t.Fatalf("range read = %v", ch)
	}
	ch = wantOK(t, c.Call(readReq(p, 8, 100))).GetFileChunk()
	if string(ch.Data) != "89" || !ch.Eof {
		t.Fatalf("tail read = %v", ch)
	}
	ch = wantOK(t, c.Call(readReq(p, 50, 0))).GetFileChunk()
	if len(ch.Data) != 0 || !ch.Eof || ch.TotalSize != 10 {
		t.Fatalf("past end = %v", ch)
	}

	big := filepath.Join(dir, "big")
	mustWrite(t, big, strings.Repeat("x", 5<<20), 0o644)
	ch = wantOK(t, c.Call(readReq(big, 0, 0))).GetFileChunk()
	if len(ch.Data) != defaultReadSize || ch.Eof || ch.TotalSize != 5<<20 {
		t.Fatalf("default length read %d bytes, eof %v", len(ch.Data), ch.Eof)
	}
	ch = wantOK(t, c.Call(readReq(big, 0, 64<<20))).GetFileChunk()
	if len(ch.Data) != maxReadSize {
		t.Fatalf("max length read %d bytes", len(ch.Data))
	}
	wantErr(t, c.Call(readReq(dir, 0, 0)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "directory")
	wantErr(t, c.Call(readReq(filepath.Join(dir, "nope"), 0, 0)), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
}

func TestWriteFile(t *testing.T) {
	c, _, _ := start(t, Options{})
	dir := t.TempDir()
	p := filepath.Join(dir, "a", "b", "f.txt")

	// Missing parent without create_parents fails.
	missing := "open " + p + ": no such file"
	if onWindows {
		missing = "open " + p // the OS message differs
	}
	wantErr(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: p, Data: []byte("x"), Truncate: true})), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, missing)

	e := wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: p, Data: []byte("hello world"), Truncate: true, CreateParents: true}))).GetFileEntry()
	if e.Size != 11 || e.Path != p {
		t.Fatalf("create = %v", e)
	}
	// Offset write without truncate patches in place.
	wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: p, Data: []byte("W"), Offset: 6})))
	if b, _ := os.ReadFile(p); string(b) != "hello World" {
		t.Fatalf("offset write: %q", b)
	}
	// Offset write with truncate cuts after the data.
	wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: p, Data: []byte("p!"), Offset: 3, Truncate: true})))
	if b, _ := os.ReadFile(p); string(b) != "help!" {
		t.Fatalf("truncating write: %q", b)
	}

	// mtime conflict.
	old := time.Now().Add(-time.Hour)
	os.Chtimes(p, old, old)
	wantErr(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: p, Data: []byte("x"), Truncate: true, ExpectedMtimeUnixMs: old.UnixMilli() + 1})), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "file changed on disk")
	if b, _ := os.ReadFile(p); string(b) != "help!" {
		t.Fatalf("conflicting write changed the file: %q", b)
	}
	wantErr(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: filepath.Join(dir, "gone"), Data: []byte("x"), Truncate: true, ExpectedMtimeUnixMs: old.UnixMilli()})), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "file changed on disk")

	// Atomic rewrite with the matching mtime keeps the mode and inode
	// count of the directory clean (no temp files left).
	if !onWindows {
		os.Chmod(p, 0o751)
	}
	e = wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: p, Data: []byte("new content"), Truncate: true, ExpectedMtimeUnixMs: old.UnixMilli()}))).GetFileEntry()
	if e.Size != 11 || (!onWindows && e.Mode != 0o751) {
		t.Fatalf("rewrite = %v", e)
	}
	if fi, _ := os.Stat(p); !onWindows && fi.Mode().Perm() != 0o751 {
		t.Fatalf("mode after rewrite = %v", fi.Mode())
	}
	des, _ := os.ReadDir(filepath.Dir(p))
	if len(des) != 1 {
		t.Fatalf("leftover files after atomic write: %v", des)
	}

	// Rewriting through a symlink keeps the link and changes its target.
	if !onWindows {
		link := filepath.Join(dir, "link")
		os.Symlink(p, link)
		wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: link, Data: []byte("via link"), Truncate: true})))
		if fi, _ := os.Lstat(link); fi.Mode()&os.ModeSymlink == 0 {
			t.Fatal("symlink replaced by a file")
		}
		if b, _ := os.ReadFile(p); string(b) != "via link" {
			t.Fatalf("target = %q", b)
		}
	}
	wantErr(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: dir, Data: []byte("x"), Truncate: true})), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "directory")
}

func modeOf(t *testing.T, p string) os.FileMode {
	t.Helper()
	fi, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	return fi.Mode().Perm()
}

func TestWriteFileMode(t *testing.T) {
	c, _, _ := start(t, Options{})
	dir := t.TempDir()
	syscallUmask(t, 0o027)

	// New file without mode: 0644 minus umask, atomic and offset paths.
	a, b := filepath.Join(dir, "a"), filepath.Join(dir, "b")
	wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: a, Data: []byte("a"), Truncate: true})))
	wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: b, Data: []byte("b"), Offset: 0})))
	if modeOf(t, a) != 0o640 || modeOf(t, b) != 0o640 {
		t.Fatalf("default modes %v %v", modeOf(t, a), modeOf(t, b))
	}
	// New file with mode: exactly that mode.
	x, y := filepath.Join(dir, "x"), filepath.Join(dir, "y")
	wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: x, Data: []byte("x"), Truncate: true, Mode: 0o700})))
	wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: y, Data: []byte("y"), Offset: 4, Mode: 0o664})))
	if modeOf(t, x) != 0o700 || modeOf(t, y) != 0o664 {
		t.Fatalf("explicit modes %v %v", modeOf(t, x), modeOf(t, y))
	}
	// Existing file: mode ignored without set_mode, applied with it.
	wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: x, Data: []byte("x2"), Truncate: true, Mode: 0o600})))
	if modeOf(t, x) != 0o700 {
		t.Fatalf("mode changed without set_mode: %v", modeOf(t, x))
	}
	wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: x, Data: []byte("x3"), Truncate: true, Mode: 0o640, SetMode: true})))
	wantOK(t, c.Call(writeReq(&avenv1.WriteFileRequest{Path: y, Mode: 0o600, SetMode: true})))
	if modeOf(t, x) != 0o640 || modeOf(t, y) != 0o600 {
		t.Fatalf("set_mode: %v %v", modeOf(t, x), modeOf(t, y))
	}
	if got, _ := os.ReadFile(y); string(got) != "\x00\x00\x00\x00y" {
		t.Fatalf("empty set_mode write changed content: %q", got)
	}
}

func TestMakeDirMode(t *testing.T) {
	c, _, _ := start(t, Options{})
	syscallUmask(t, 0o027)
	dir := t.TempDir()
	mk := func(p string, parents bool, mode uint32) {
		t.Helper()
		wantOK(t, c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_MakeDir{MakeDir: &avenv1.MakeDirRequest{Path: p, Parents: parents, Mode: mode}}}))
	}
	mk(filepath.Join(dir, "plain"), false, 0)
	mk(filepath.Join(dir, "p", "q", "r"), true, 0o700)
	mk(filepath.Join(dir, "group"), false, 0o2770)
	if m := modeOf(t, filepath.Join(dir, "plain")); m != 0o750 {
		t.Fatalf("default dir mode %v", m)
	}
	if m := modeOf(t, filepath.Join(dir, "p", "q", "r")); m != 0o700 {
		t.Fatalf("mode %v", m)
	}
	if m := modeOf(t, filepath.Join(dir, "p")); m != 0o750 {
		t.Fatalf("parent mode %v", m)
	}
	if fi, _ := os.Stat(filepath.Join(dir, "group")); fi.Mode()&os.ModeSetgid == 0 || fi.Mode().Perm() != 0o770 {
		t.Fatalf("setgid dir mode %v", fi.Mode())
	}
	// Existing directory with parents: left alone.
	mk(filepath.Join(dir, "p", "q", "r"), true, 0o755)
	if m := modeOf(t, filepath.Join(dir, "p", "q", "r")); m != 0o700 {
		t.Fatalf("existing dir mode changed to %v", m)
	}
}

func TestMakeRenameDelete(t *testing.T) {
	home := t.TempDir()
	setHome(t, home)
	c, _, _ := start(t, Options{})
	dir := t.TempDir()

	mk := func(p string, parents bool) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_MakeDir{MakeDir: &avenv1.MakeDirRequest{Path: p, Parents: parents}}})
	}
	wantErr(t, mk(filepath.Join(dir, "x", "y"), false), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
	wantOK(t, mk(filepath.Join(dir, "x", "y"), true))
	wantOK(t, mk(filepath.Join(dir, "x", "y"), true)) // idempotent with parents
	wantErr(t, mk(filepath.Join(dir, "x"), false), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "exists")

	a, b := filepath.Join(dir, "a.txt"), filepath.Join(dir, "b.txt")
	mustWrite(t, a, "A", 0o644)
	mustWrite(t, b, "B", 0o644)
	wantErr(t, c.Call(renameReq(a, b, false)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "destination exists")
	wantOK(t, c.Call(renameReq(a, b, true)))
	if got, _ := os.ReadFile(b); string(got) != "A" || exists(a) {
		t.Fatalf("rename overwrite: b=%q, a exists=%v", got, exists(a))
	}
	wantOK(t, c.Call(renameReq(filepath.Join(dir, "x"), filepath.Join(dir, "moved"), false)))
	if !exists(filepath.Join(dir, "moved", "y")) {
		t.Fatal("directory not moved")
	}
	wantErr(t, c.Call(renameReq(filepath.Join(dir, "nope"), filepath.Join(dir, "z"), false)), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")

	// Delete guards.
	root := "/"
	if onWindows {
		root = filepath.VolumeName(dir) + `\`
	}
	wantErr(t, c.Call(deleteReq(root, true)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "root")
	wantErr(t, c.Call(deleteReq("~", true)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "home")
	wantErr(t, c.Call(deleteReq(home+"/", true)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "home")
	wantErr(t, c.Call(deleteReq(filepath.Join(dir, "moved"), false)), avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "not empty")
	wantOK(t, c.Call(deleteReq(filepath.Join(dir, "moved", "y"), false))) // empty dir
	wantOK(t, c.Call(deleteReq(b, false)))
	mustWrite(t, filepath.Join(dir, "tree", "a", "b", "c"), "c", 0o644)
	wantOK(t, c.Call(deleteReq(filepath.Join(dir, "tree"), true)))
	if exists(filepath.Join(dir, "tree")) || exists(b) {
		t.Fatal("delete left files behind")
	}
	wantErr(t, c.Call(deleteReq(filepath.Join(dir, "tree"), true)), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
}

// copyTree is the cross-device fallback of rename_path.
func TestCopyTree(t *testing.T) {
	skipOnWindows(t, "permission bits, symlinks")
	src, dst := t.TempDir(), filepath.Join(t.TempDir(), "out")
	mustWrite(t, filepath.Join(src, "bin", "run.sh"), "#!/bin/sh\n", 0o755)
	mustWrite(t, filepath.Join(src, ".env"), "K=V", 0o600)
	os.Symlink("bin/run.sh", filepath.Join(src, "run"))
	if err := copyTree(src, dst); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(filepath.Join(dst, "bin", "run.sh")); fi == nil || fi.Mode().Perm() != 0o755 {
		t.Fatalf("mode not kept: %v", fi)
	}
	if b, _ := os.ReadFile(filepath.Join(dst, ".env")); !bytes.Equal(b, []byte("K=V")) {
		t.Fatalf(".env = %q", b)
	}
	if l, _ := os.Readlink(filepath.Join(dst, "run")); l != "bin/run.sh" {
		t.Fatalf("symlink = %q", l)
	}
}

// TestListDirBasics covers ordering, hidden files and the limit on every
// platform (TestListDir adds symlinks and permission bits on unix).
func TestListDirBasics(t *testing.T) {
	c, _, _ := start(t, Options{})
	dir := t.TempDir()
	mustWrite(t, filepath.Join(dir, "b.txt"), "bb", 0o644)
	mustWrite(t, filepath.Join(dir, "A.txt"), "a", 0o644)
	mustWrite(t, filepath.Join(dir, ".hidden"), "h", 0o644)
	os.Mkdir(filepath.Join(dir, "zdir"), 0o755)
	os.Mkdir(filepath.Join(dir, "Bdir"), 0o755)
	names := func(l *avenv1.DirListing) string {
		var n []string
		for _, e := range l.Entries {
			n = append(n, e.Name)
		}
		return strings.Join(n, " ")
	}
	l := wantOK(t, c.Call(listReq(dir, false, 0))).GetDirListing()
	if got := names(l); got != "Bdir zdir A.txt b.txt" {
		t.Fatalf("order = %q", got)
	}
	if e := l.Entries[3]; e.Path != filepath.Join(dir, "b.txt") || e.Size != 2 || e.Kind != avenv1.FileKind_FILE_KIND_FILE {
		t.Fatalf("b.txt = %v", e)
	}
	if got := names(wantOK(t, c.Call(listReq(dir, true, 0))).GetDirListing()); got != "Bdir zdir .hidden A.txt b.txt" {
		t.Fatalf("show_hidden = %q", got)
	}
	if l := wantOK(t, c.Call(listReq(dir, false, 1))).GetDirListing(); len(l.Entries) != 1 || !l.Truncated {
		t.Fatalf("limit = %v", l)
	}
	wantErr(t, c.Call(listReq(filepath.Join(dir, "nope"), false, 0)), avenv1.ErrorCode_ERROR_CODE_NOT_FOUND, "")
}

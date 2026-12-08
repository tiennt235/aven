package files

import (
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"
	"runtime"
	"sort"
	"strings"
	"syscall"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	maxListEntries  = 10000
	defaultReadSize = 1 << 20
	maxReadSize     = 4 << 20
)

var errFileChanged = rpc.InvalidArgument("file changed on disk")

// resolvePath expands "~" and "~/..." to the user's home directory and
// cleans the result. Anything that is not absolute afterwards is refused.
func resolvePath(p string) (string, error) {
	if p == "~" || strings.HasPrefix(p, "~/") || (runtime.GOOS == "windows" && strings.HasPrefix(p, `~\`)) {
		home, err := os.UserHomeDir()
		if err != nil {
			return "", rpc.InvalidArgument("cannot expand ~: %v", err)
		}
		p = filepath.Join(home, p[1:])
	}
	if p == "" || !filepath.IsAbs(p) {
		return "", rpc.InvalidArgument("path must be absolute or start with ~/: %q", p)
	}
	return filepath.Clean(p), nil
}

// fsErr maps filesystem errors to typed RPC errors: a missing path is
// NOT_FOUND, any other error on a path (permission denied, not a directory,
// ...) is INVALID_ARGUMENT with the OS message.
func fsErr(err error) error {
	if err == nil {
		return nil
	}
	var re *rpc.Error
	if errors.As(err, &re) {
		return err
	}
	if errors.Is(err, fs.ErrNotExist) {
		return rpc.NotFound("%v", err)
	}
	var pe *fs.PathError
	var le *os.LinkError
	if errors.As(err, &pe) || errors.As(err, &le) || errors.Is(err, fs.ErrPermission) || errors.Is(err, fs.ErrExist) {
		return rpc.InvalidArgument("%v", err)
	}
	return err
}

func kindOf(m fs.FileMode) avenv1.FileKind {
	switch {
	case m.IsRegular():
		return avenv1.FileKind_FILE_KIND_FILE
	case m.IsDir():
		return avenv1.FileKind_FILE_KIND_DIR
	case m&fs.ModeSymlink != 0:
		return avenv1.FileKind_FILE_KIND_SYMLINK
	default:
		return avenv1.FileKind_FILE_KIND_OTHER
	}
}

// unixMode returns the permission bits plus setuid/setgid/sticky in their
// Unix positions.
func unixMode(m fs.FileMode) uint32 {
	u := uint32(m.Perm())
	if m&fs.ModeSetuid != 0 {
		u |= 0o4000
	}
	if m&fs.ModeSetgid != 0 {
		u |= 0o2000
	}
	if m&fs.ModeSticky != 0 {
		u |= 0o1000
	}
	return u
}

func fileMode(u uint32) fs.FileMode {
	m := fs.FileMode(u & 0o777)
	if u&0o4000 != 0 {
		m |= fs.ModeSetuid
	}
	if u&0o2000 != 0 {
		m |= fs.ModeSetgid
	}
	if u&0o1000 != 0 {
		m |= fs.ModeSticky
	}
	return m
}

// entryFor builds a FileEntry from lstat info. For symlinks it reads the
// target and stats it once (os.Stat fails with ELOOP on loops, leaving
// link_target_kind unset).
func entryFor(path string, fi fs.FileInfo) *avenv1.FileEntry {
	e := &avenv1.FileEntry{
		Name:        fi.Name(),
		Path:        path,
		Kind:        kindOf(fi.Mode()),
		Mode:        unixMode(fi.Mode()),
		MtimeUnixMs: fi.ModTime().UnixMilli(),
	}
	if fi.Mode().IsRegular() {
		e.Size = uint64(fi.Size())
	}
	if e.Kind == avenv1.FileKind_FILE_KIND_SYMLINK {
		e.LinkTarget, _ = os.Readlink(path)
		if ti, err := os.Stat(path); err == nil {
			switch {
			case ti.Mode().IsRegular():
				e.LinkTargetKind = avenv1.FileKind_FILE_KIND_FILE
				e.Size = uint64(ti.Size())
			case ti.IsDir():
				e.LinkTargetKind = avenv1.FileKind_FILE_KIND_DIR
			default:
				e.LinkTargetKind = avenv1.FileKind_FILE_KIND_OTHER
			}
		}
	}
	return e
}

func statPath(path string) (*avenv1.FileEntry, error) {
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, fsErr(err)
	}
	return entryFor(path, fi), nil
}

func isDirLike(e *avenv1.FileEntry) bool {
	return e.Kind == avenv1.FileKind_FILE_KIND_DIR ||
		(e.Kind == avenv1.FileKind_FILE_KIND_SYMLINK && e.LinkTargetKind == avenv1.FileKind_FILE_KIND_DIR)
}

func listDir(path string, showHidden bool, limit uint32) (*avenv1.DirListing, error) {
	if limit == 0 || limit > maxListEntries {
		limit = maxListEntries
	}
	des, err := os.ReadDir(path)
	if err != nil {
		return nil, fsErr(err)
	}
	out := &avenv1.DirListing{Path: path}
	for _, de := range des {
		if !showHidden && strings.HasPrefix(de.Name(), ".") {
			continue
		}
		fi, err := de.Info()
		if err != nil {
			continue // removed while listing
		}
		out.Entries = append(out.Entries, entryFor(filepath.Join(path, de.Name()), fi))
	}
	sort.Slice(out.Entries, func(i, j int) bool {
		a, b := out.Entries[i], out.Entries[j]
		if da, db := isDirLike(a), isDirLike(b); da != db {
			return da
		}
		la, lb := strings.ToLower(a.Name), strings.ToLower(b.Name)
		if la != lb {
			return la < lb
		}
		return a.Name < b.Name
	})
	if len(out.Entries) > int(limit) {
		out.Entries = out.Entries[:limit]
		out.Truncated = true
	}
	return out, nil
}

func readFile(path string, offset uint64, length uint32) (*avenv1.FileChunk, error) {
	if length == 0 {
		length = defaultReadSize
	}
	if length > maxReadSize {
		length = maxReadSize
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, fsErr(err)
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, fsErr(err)
	}
	if fi.IsDir() {
		return nil, rpc.InvalidArgument("%s is a directory", path)
	}
	size := uint64(fi.Size())
	if offset >= size {
		return &avenv1.FileChunk{Offset: offset, TotalSize: size, Eof: true}, nil
	}
	buf := make([]byte, min(uint64(length), size-offset))
	n, err := f.ReadAt(buf, int64(offset))
	if err != nil && !errors.Is(err, io.EOF) {
		return nil, fsErr(err)
	}
	return &avenv1.FileChunk{
		Data:      buf[:n],
		Offset:    offset,
		TotalSize: size,
		Eof:       offset+uint64(n) >= size,
	}, nil
}

func writeFile(req *avenv1.WriteFileRequest, path string) (*avenv1.FileEntry, error) {
	fi, err := os.Stat(path)
	exists := err == nil
	if err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, fsErr(err)
	}
	if exists && fi.IsDir() {
		return nil, rpc.InvalidArgument("%s is a directory", path)
	}
	if req.ExpectedMtimeUnixMs != 0 && (!exists || fi.ModTime().UnixMilli() != req.ExpectedMtimeUnixMs) {
		return nil, errFileChanged
	}
	if req.CreateParents {
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return nil, fsErr(err)
		}
	}
	// chmod is the mode to set exactly, or 0 to keep the existing mode
	// (or 0644 minus umask for a new file).
	var chmod fs.FileMode
	switch {
	case exists && req.SetMode:
		chmod = fileMode(req.Mode)
	case exists:
		chmod = fi.Mode() & permBits
	case req.Mode != 0:
		chmod = fileMode(req.Mode)
	}
	if req.Offset == 0 && req.Truncate {
		err = atomicWrite(path, req.Data, exists, chmod)
	} else {
		err = writeAt(path, req.Data, int64(req.Offset), req.Truncate)
		if err == nil && chmod != 0 && (!exists || req.SetMode) {
			err = os.Chmod(path, chmod)
		}
	}
	if err != nil {
		return nil, fsErr(err)
	}
	return statPath(path)
}

const permBits = fs.ModePerm | fs.ModeSetuid | fs.ModeSetgid | fs.ModeSticky

// atomicWrite replaces path with data through a temp file in the same
// directory and a rename, so readers never see a half-written file. The
// result gets mode chmod, or 0644 minus umask when chmod is 0; an existing
// symlink is written through to its target.
func atomicWrite(path string, data []byte, exists bool, chmod fs.FileMode) error {
	if exists {
		if real, err := filepath.EvalSymlinks(path); err == nil {
			path = real
		}
	}
	tmp, err := createTemp(path)
	if err != nil {
		// Report the file asked for, not the temp name.
		var pe *fs.PathError
		if errors.As(err, &pe) {
			err = &fs.PathError{Op: "open", Path: path, Err: pe.Err}
		}
		return err
	}
	ok := false
	defer func() {
		if !ok {
			tmp.Close()
			os.Remove(tmp.Name())
		}
	}()
	if _, err := tmp.Write(data); err != nil {
		return err
	}
	if chmod != 0 {
		if err := tmp.Chmod(chmod); err != nil {
			return err
		}
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmp.Name(), path); err != nil {
		return err
	}
	ok = true
	return nil
}

// createTemp makes a new hidden file next to path with mode 0644 minus
// umask (os.CreateTemp would use 0600).
func createTemp(path string) (*os.File, error) {
	for i := 0; ; i++ {
		name := filepath.Join(filepath.Dir(path), "."+filepath.Base(path)+".aven-tmp-"+ids.New("t")[2:])
		f, err := os.OpenFile(name, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o644)
		if errors.Is(err, fs.ErrExist) && i < 10 {
			continue
		}
		return f, err
	}
}

func writeAt(path string, data []byte, offset int64, truncate bool) error {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE, 0o644)
	if err != nil {
		return err
	}
	if _, err := f.WriteAt(data, offset); err != nil {
		f.Close()
		return err
	}
	if truncate {
		if err := f.Truncate(offset + int64(len(data))); err != nil {
			f.Close()
			return err
		}
	}
	return f.Close()
}

// makeDir creates path. A non-zero mode is set exactly on the directory
// it creates (parents get 0755 minus umask); an existing one is left as is.
// samePath compares cleaned paths, ignoring case on Windows.
func samePath(a, b string) bool {
	if runtime.GOOS == "windows" {
		return strings.EqualFold(a, b)
	}
	return a == b
}

func makeDir(path string, parents bool, mode uint32) error {
	if parents {
		if fi, err := os.Stat(path); err == nil && fi.IsDir() {
			return nil
		}
		if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
			return fsErr(err)
		}
	}
	if err := os.Mkdir(path, 0o755); err != nil {
		if parents && errors.Is(err, fs.ErrExist) {
			if fi, serr := os.Stat(path); serr == nil && fi.IsDir() {
				return nil // created concurrently
			}
		}
		return fsErr(err)
	}
	if mode != 0 {
		return fsErr(os.Chmod(path, fileMode(mode)))
	}
	return nil
}

func exists(path string) bool {
	_, err := os.Lstat(path)
	return err == nil
}

// renamePath moves from to to. Across filesystems it copies the tree into
// "<to>.aven-part" on the destination filesystem, renames that into place
// and deletes the source.
func renamePath(from, to string, overwrite bool) error {
	if _, err := os.Lstat(from); err != nil {
		return fsErr(err)
	}
	if !overwrite && exists(to) {
		return rpc.InvalidArgument("destination exists: %s", to)
	}
	err := os.Rename(from, to)
	if !errors.Is(err, syscall.EXDEV) {
		return fsErr(err)
	}
	part := to + partSuffix
	os.RemoveAll(part)
	if err := copyTree(from, part); err != nil {
		os.RemoveAll(part)
		return fsErr(err)
	}
	if err := os.Rename(part, to); err != nil {
		os.RemoveAll(part)
		return fsErr(err)
	}
	return fsErr(os.RemoveAll(from))
}

// copyTree copies src to dst on the local filesystem, keeping modes and
// recreating symlinks.
func copyTree(src, dst string) error {
	return filepath.WalkDir(src, func(p string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		rel, _ := filepath.Rel(src, p)
		target := filepath.Join(dst, rel)
		fi, err := d.Info()
		if err != nil {
			return err
		}
		switch {
		case d.IsDir():
			return os.MkdirAll(target, fi.Mode().Perm()|0o700)
		case fi.Mode()&fs.ModeSymlink != 0:
			link, err := os.Readlink(p)
			if err != nil {
				return err
			}
			return os.Symlink(link, target)
		case fi.Mode().IsRegular():
			return copyFile(p, target, fi.Mode())
		default:
			return nil // sockets, devices: skipped
		}
	})
}

func copyFile(src, dst string, mode fs.FileMode) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer in.Close()
	out, err := os.OpenFile(dst, os.O_WRONLY|os.O_CREATE|os.O_TRUNC, mode.Perm())
	if err != nil {
		return err
	}
	if _, err := io.Copy(out, in); err != nil {
		out.Close()
		return err
	}
	if err := out.Close(); err != nil {
		return err
	}
	return os.Chmod(dst, mode&permBits)
}

// deletePath removes path. It refuses "/" and the home directory itself,
// and needs recursive for non-empty directories.
func deletePath(path string, recursive bool) error {
	if path == filepath.Dir(path) {
		return rpc.InvalidArgument("refusing to delete the filesystem root")
	}
	if home, err := os.UserHomeDir(); err == nil && samePath(filepath.Clean(home), path) {
		return rpc.InvalidArgument("refusing to delete the home directory")
	}
	fi, err := os.Lstat(path)
	if err != nil {
		return fsErr(err)
	}
	if recursive && fi.IsDir() {
		return fsErr(os.RemoveAll(path))
	}
	if err := os.Remove(path); err != nil {
		if fi.IsDir() {
			if des, _ := os.ReadDir(path); len(des) > 0 {
				return rpc.InvalidArgument("directory not empty: %s (set recursive to delete it)", path)
			}
		}
		return fsErr(err)
	}
	return nil
}

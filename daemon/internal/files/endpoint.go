package files

import (
	"context"
	"errors"
	"fmt"
	"os"
	"path"
	"path/filepath"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// endpoint is one side of a transfer: this machine's filesystem, or a
// remote daemon reached through file call frames.
type endpoint interface {
	local() bool
	// join appends a slash-separated relative path ("" for root itself).
	join(root, rel string) string
	// inside reports whether p is root or lies under it.
	inside(root, p string) bool
	stat(ctx context.Context, p string) (*avenv1.FileEntry, error)
	// list returns every entry, hidden ones included.
	list(ctx context.Context, p string) ([]*avenv1.FileEntry, error)
	read(ctx context.Context, p string, off uint64) (*avenv1.FileChunk, error)
	// write writes data at off, creating parents; truncate cuts the file
	// after data. mode (when non-zero) is set on the file at off 0.
	write(ctx context.Context, p string, data []byte, off uint64, truncate bool, mode uint32) error
	// mkdir creates p and its parents; mode (when non-zero) applies to p
	// if it is created.
	mkdir(ctx context.Context, p string, mode uint32) error
	// rename replaces to.
	rename(ctx context.Context, from, to string) error
	// chmod sets a file's mode exactly.
	chmod(ctx context.Context, p string, mode uint32) error
	remove(ctx context.Context, p string) error
}

func isNotFound(err error) bool {
	var re *rpc.Error
	return errors.As(err, &re) && re.Code == avenv1.ErrorCode_ERROR_CODE_NOT_FOUND
}

type localEndpoint struct{}

func (localEndpoint) local() bool { return true }

func (localEndpoint) join(root, rel string) string {
	return filepath.Join(root, filepath.FromSlash(rel))
}

func (localEndpoint) inside(root, p string) bool { return insideLocal(root, p) }

func (localEndpoint) stat(_ context.Context, p string) (*avenv1.FileEntry, error) {
	return statPath(p)
}

func (localEndpoint) list(_ context.Context, p string) ([]*avenv1.FileEntry, error) {
	des, err := os.ReadDir(p)
	if err != nil {
		return nil, fsErr(err)
	}
	out := make([]*avenv1.FileEntry, 0, len(des))
	for _, de := range des {
		if fi, err := de.Info(); err == nil {
			out = append(out, entryFor(filepath.Join(p, de.Name()), fi))
		}
	}
	return out, nil
}

func (localEndpoint) read(_ context.Context, p string, off uint64) (*avenv1.FileChunk, error) {
	return readFile(p, off, chunkSize)
}

func (localEndpoint) write(_ context.Context, p string, data []byte, off uint64, truncate bool, mode uint32) error {
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return fsErr(err)
	}
	if err := writeAt(p, data, int64(off), truncate); err != nil {
		return fsErr(err)
	}
	if off == 0 && mode != 0 {
		return fsErr(os.Chmod(p, fileMode(mode)))
	}
	return nil
}

func (localEndpoint) mkdir(_ context.Context, p string, mode uint32) error {
	return makeDir(p, true, mode)
}

func (localEndpoint) rename(_ context.Context, from, to string) error {
	return fsErr(os.Rename(from, to))
}

func (localEndpoint) chmod(_ context.Context, p string, mode uint32) error {
	return fsErr(os.Chmod(p, fileMode(mode)))
}

func (localEndpoint) remove(_ context.Context, p string) error {
	err := os.Remove(p)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return fsErr(err)
}

// remoteEndpoint sends file calls to another machine's daemon. Remote
// targets are Linux or macOS, so paths are slash-separated; "~/" is
// expanded by the remote daemon.
type remoteEndpoint struct {
	r       Remote
	machine string
}

func (remoteEndpoint) local() bool { return false }

func (remoteEndpoint) join(root, rel string) string {
	if rel == "" {
		return root
	}
	return path.Join(root, rel)
}

func (remoteEndpoint) inside(root, p string) bool { return insideSlash(root, p) }

func (e remoteEndpoint) call(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	resp, err := e.r.Call(ctx, e.machine, f)
	if err != nil {
		return nil, fmt.Errorf("machine %s: %w", e.machine, err)
	}
	if re := resp.GetError(); re != nil {
		return nil, &rpc.Error{Code: re.Code, Message: re.Message}
	}
	return resp, nil
}

func (e remoteEndpoint) stat(ctx context.Context, p string) (*avenv1.FileEntry, error) {
	resp, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StatPath{StatPath: &avenv1.StatPathRequest{Path: p}}})
	if err != nil {
		return nil, err
	}
	fe := resp.GetFileEntry()
	if fe == nil {
		return nil, e.badReply("stat_path %s: no entry", p)
	}
	if !knownKind(fe.Kind) || !knownKind(fe.LinkTargetKind) {
		return nil, e.badReply("stat_path %s: unknown kind", p)
	}
	return fe, nil
}

func (e remoteEndpoint) badReply(format string, args ...any) error {
	return fmt.Errorf("machine %s sent an invalid reply: %s", e.machine, fmt.Sprintf(format, args...))
}

func knownKind(k avenv1.FileKind) bool {
	return k >= avenv1.FileKind_FILE_KIND_UNSPECIFIED && k <= avenv1.FileKind_FILE_KIND_OTHER
}

func (e remoteEndpoint) list(ctx context.Context, p string) ([]*avenv1.FileEntry, error) {
	resp, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListDir{ListDir: &avenv1.ListDirRequest{Path: p, ShowHidden: true}}})
	if err != nil {
		return nil, err
	}
	if resp.GetDirListing().GetTruncated() {
		return nil, fmt.Errorf("%s holds more than %d entries; transfer it in parts", p, maxListEntries)
	}
	dl := resp.GetDirListing()
	if dl == nil {
		return nil, e.badReply("list_dir %s: no listing", p)
	}
	// Each entry must be a direct child of the listed directory. p may
	// start with "~/", which the remote expands, so its parent is only
	// compared when p is absolute.
	for _, ch := range dl.GetEntries() {
		if ch == nil {
			return nil, e.badReply("list_dir %s: empty entry", p)
		}
		if err := checkEntryName(ch.Name); err != nil {
			return nil, e.badReply("list_dir %s: %v", p, err)
		}
		if !knownKind(ch.Kind) || !knownKind(ch.LinkTargetKind) {
			return nil, e.badReply("list_dir %s: unknown kind for %q", p, ch.Name)
		}
		if !path.IsAbs(ch.Path) || path.Clean(ch.Path) != ch.Path || path.Base(ch.Path) != ch.Name ||
			(path.IsAbs(p) && path.Dir(ch.Path) != path.Clean(p)) {
			return nil, e.badReply("list_dir %s: entry %q has path %q", p, ch.Name, ch.Path)
		}
	}
	return dl.GetEntries(), nil
}

func (e remoteEndpoint) read(ctx context.Context, p string, off uint64) (*avenv1.FileChunk, error) {
	resp, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadFile{ReadFile: &avenv1.ReadFileRequest{Path: p, Offset: off, Length: chunkSize}}})
	if err != nil {
		return nil, err
	}
	ch := resp.GetFileChunk()
	if ch == nil {
		return nil, e.badReply("read_file %s: no chunk", p)
	}
	if len(ch.Data) > chunkSize {
		return nil, e.badReply("read_file %s: %d bytes for a %d-byte read", p, len(ch.Data), chunkSize)
	}
	return ch, nil
}

func (e remoteEndpoint) write(ctx context.Context, p string, data []byte, off uint64, truncate bool, mode uint32) error {
	_, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteFile{WriteFile: &avenv1.WriteFileRequest{
		Path: p, Data: data, Offset: off, Truncate: truncate, CreateParents: true,
		Mode: mode, SetMode: off == 0 && mode != 0,
	}}})
	return err
}

func (e remoteEndpoint) mkdir(ctx context.Context, p string, mode uint32) error {
	_, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_MakeDir{MakeDir: &avenv1.MakeDirRequest{Path: p, Parents: true, Mode: mode}}})
	return err
}

func (e remoteEndpoint) rename(ctx context.Context, from, to string) error {
	_, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_RenamePath{RenamePath: &avenv1.RenamePathRequest{From: from, To: to, Overwrite: true}}})
	return err
}

// chmod is an empty write with set_mode (there is no chmod call).
func (e remoteEndpoint) chmod(ctx context.Context, p string, mode uint32) error {
	_, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteFile{WriteFile: &avenv1.WriteFileRequest{
		Path: p, Mode: mode, SetMode: true,
	}}})
	return err
}

func (e remoteEndpoint) remove(ctx context.Context, p string) error {
	_, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_DeletePath{DeletePath: &avenv1.DeletePathRequest{Path: p}}})
	if isNotFound(err) {
		return nil
	}
	return err
}

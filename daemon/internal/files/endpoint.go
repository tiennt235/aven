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
	stat(ctx context.Context, p string) (*avenv1.FileEntry, error)
	// list returns every entry, hidden ones included.
	list(ctx context.Context, p string) ([]*avenv1.FileEntry, error)
	read(ctx context.Context, p string, off uint64) (*avenv1.FileChunk, error)
	// write writes data at off, creating parents; truncate cuts the file
	// after data.
	write(ctx context.Context, p string, data []byte, off uint64, truncate bool) error
	mkdir(ctx context.Context, p string) error
	// rename replaces to.
	rename(ctx context.Context, from, to string) error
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

func (localEndpoint) write(_ context.Context, p string, data []byte, off uint64, truncate bool) error {
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		return fsErr(err)
	}
	return fsErr(writeAt(p, data, int64(off), truncate))
}

func (localEndpoint) mkdir(_ context.Context, p string) error { return makeDir(p, true) }

func (localEndpoint) rename(_ context.Context, from, to string) error {
	return fsErr(os.Rename(from, to))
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
	return resp.GetFileEntry(), nil
}

func (e remoteEndpoint) list(ctx context.Context, p string) ([]*avenv1.FileEntry, error) {
	resp, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListDir{ListDir: &avenv1.ListDirRequest{Path: p, ShowHidden: true}}})
	if err != nil {
		return nil, err
	}
	if resp.GetDirListing().GetTruncated() {
		return nil, fmt.Errorf("%s holds more than %d entries; transfer it in parts", p, maxListEntries)
	}
	return resp.GetDirListing().GetEntries(), nil
}

func (e remoteEndpoint) read(ctx context.Context, p string, off uint64) (*avenv1.FileChunk, error) {
	resp, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadFile{ReadFile: &avenv1.ReadFileRequest{Path: p, Offset: off, Length: chunkSize}}})
	if err != nil {
		return nil, err
	}
	return resp.GetFileChunk(), nil
}

func (e remoteEndpoint) write(ctx context.Context, p string, data []byte, off uint64, truncate bool) error {
	_, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_WriteFile{WriteFile: &avenv1.WriteFileRequest{
		Path: p, Data: data, Offset: off, Truncate: truncate, CreateParents: true,
	}}})
	return err
}

func (e remoteEndpoint) mkdir(ctx context.Context, p string) error {
	_, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_MakeDir{MakeDir: &avenv1.MakeDirRequest{Path: p, Parents: true}}})
	return err
}

func (e remoteEndpoint) rename(ctx context.Context, from, to string) error {
	_, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_RenamePath{RenamePath: &avenv1.RenamePathRequest{From: from, To: to, Overwrite: true}}})
	return err
}

func (e remoteEndpoint) remove(ctx context.Context, p string) error {
	_, err := e.call(ctx, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_DeletePath{DeletePath: &avenv1.DeletePathRequest{Path: p}}})
	if isNotFound(err) {
		return nil
	}
	return err
}

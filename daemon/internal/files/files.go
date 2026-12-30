// Package files serves file access on this daemon's machine (list_dir,
// stat_path, read_file, write_file, make_dir, rename_path, delete_path,
// watch_path), search (find_files, search_content, git_path_status) and,
// on the host daemon, transfers between machines
// (start/list/cancel_transfer, transfer_upserted events) and rendered HTML
// files over HTTP (open_file_preview, preview.go).
//
// File calls act as the daemon's user with no sandboxing beyond requiring
// absolute paths: it is the user's own machine.
package files

import (
	"context"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Remote sends one unary call to another machine's daemon and returns its
// final frame. *machines.Service implements it on the host.
type Remote interface {
	Call(ctx context.Context, machineID string, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error)
}

// Options configures the service.
type Options struct {
	// Remote enables transfers to and from remote machines. Nil limits
	// transfers to this machine.
	Remote Remote
	// OnChange, when set, is told the path of each change a watch_path
	// stream reports (projects.Service.TouchPath). It must not block.
	OnChange func(path string)

	// searchEngine forces a search_content engine (tests): engineRg,
	// engineGit or engineWalk. Empty picks the first available.
	searchEngine string
}

// Service is safe for concurrent use.
type Service struct {
	bus       *events.Bus
	opts      Options
	transfers *transfers
	fileLists fileLists
	previews  previews
}

// New returns the service.
func New(bus *events.Bus, opts Options) *Service {
	s := &Service{bus: bus, opts: opts, previews: previews{byTok: map[string]*preview{}, now: time.Now}}
	s.transfers = newTransfers(bus, opts.Remote)
	return s
}

// Register serves the file and transfer calls on s.
func (s *Service) Register(srv *rpc.Server) {
	srv.Unary("list_dir", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetListDir()
		p, err := resolvePath(req.GetPath())
		if err != nil {
			return nil, err
		}
		l, err := listDir(p, req.GetShowHidden(), req.GetLimit())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_DirListing{DirListing: l}}, nil
	})
	srv.Unary("stat_path", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		p, err := resolvePath(f.GetStatPath().GetPath())
		if err != nil {
			return nil, err
		}
		return entryFrame(statPath(p))
	})
	srv.Unary("read_file", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetReadFile()
		p, err := resolvePath(req.GetPath())
		if err != nil {
			return nil, err
		}
		c, err := readFile(p, req.GetOffset(), req.GetLength())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_FileChunk{FileChunk: c}}, nil
	})
	srv.Unary("write_file", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetWriteFile()
		p, err := resolvePath(req.GetPath())
		if err != nil {
			return nil, err
		}
		return entryFrame(writeFile(req, p))
	})
	srv.Unary("make_dir", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetMakeDir()
		p, err := resolvePath(req.GetPath())
		if err != nil {
			return nil, err
		}
		return nil, makeDir(p, req.GetParents(), req.GetMode())
	})
	srv.Unary("rename_path", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetRenamePath()
		from, err := resolvePath(req.GetFrom())
		if err != nil {
			return nil, err
		}
		to, err := resolvePath(req.GetTo())
		if err != nil {
			return nil, err
		}
		return nil, renamePath(from, to, req.GetOverwrite())
	})
	srv.Unary("delete_path", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetDeletePath()
		p, err := resolvePath(req.GetPath())
		if err != nil {
			return nil, err
		}
		return nil, deletePath(p, req.GetRecursive())
	})
	srv.Stream("watch_path", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		req := f.GetWatchPath()
		p, err := resolvePath(req.GetPath())
		if err != nil {
			return err
		}
		return watch(ctx, p, req.GetRecursive(), func(c *avenv1.FileChange) error {
			if s.opts.OnChange != nil {
				s.opts.OnChange(c.GetPath())
			}
			return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_FileChange{FileChange: c}})
		})
	})
	srv.Stream("find_files", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		found, err := s.findFiles(ctx, f.GetFindFiles())
		if err != nil {
			return err
		}
		return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_FoundFiles{FoundFiles: found}})
	})
	srv.Stream("search_content", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		return s.searchContent(ctx, f.GetSearchContent(), func(m *avenv1.ContentMatches) error {
			return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_ContentMatches{ContentMatches: m}})
		})
	})
	srv.Unary("resolve_paths", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		r, err := s.resolvePaths(ctx, f.GetResolvePaths())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ResolvedPaths{ResolvedPaths: r}}, nil
	})
	srv.Unary("git_path_status", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		l, err := gitPathStatus(ctx, f.GetGitPathStatus().GetRoot())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_GitPathStatusList{GitPathStatusList: l}}, nil
	})
	srv.Unary("open_file_preview", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		p, err := s.openPreview(ctx, f.GetOpenFilePreview())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_FilePreview{FilePreview: p}}, nil
	})

	srv.Unary("start_transfer", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		t, err := s.transfers.start(f.GetStartTransfer())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_Transfer{Transfer: t}}, nil
	})
	srv.Unary("list_transfers", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_TransferList{TransferList: &avenv1.TransferList{Transfers: s.transfers.list()}}}, nil
	})
	srv.Unary("cancel_transfer", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.transfers.cancel(f.GetCancelTransfer().GetTransferId())
	})
}

func entryFrame(e *avenv1.FileEntry, err error) (*avenv1.ServerFrame, error) {
	if err != nil {
		return nil, err
	}
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_FileEntry{FileEntry: e}}, nil
}

// Close ends the previews, cancels running transfers and waits for them to stop.
func (s *Service) Close() {
	s.previews.close()
	s.transfers.close()
}

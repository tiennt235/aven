package files

import (
	"bytes"
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"hash"
	"io"
	"os"
	"path"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	chunkSize        = 4 << 20
	maxRunning       = 2
	keepTransfers    = 100
	progressInterval = 200 * time.Millisecond // at most ~5 progress events/s
	partSuffix       = ".aven-part"
	cleanupTimeout   = 30 * time.Second
)

// transfers runs copies between machines, at most maxRunning at a time,
// and remembers the last keepTransfers in memory.
type transfers struct {
	bus    *events.Bus
	remote Remote
	ctx    context.Context
	stop   context.CancelFunc
	wg     sync.WaitGroup

	mu      sync.Mutex
	all     []*transfer // oldest first
	byID    map[string]*transfer
	queue   []*transfer // waiting for a slot, in start order
	running int
}

type transfer struct {
	m         *transfers
	cancel    context.CancelFunc
	overwrite bool
	// Closed when the transfer gets a running slot.
	ready chan struct{}

	// Guarded by m.mu.
	pb          *avenv1.Transfer
	lastPublish time.Time
}

func newTransfers(bus *events.Bus, remote Remote) *transfers {
	ctx, stop := context.WithCancel(context.Background())
	return &transfers{bus: bus, remote: remote, ctx: ctx, stop: stop, byID: map[string]*transfer{}}
}

func (m *transfers) endpoint(machine string) (endpoint, error) {
	if machine == "" {
		return localEndpoint{}, nil
	}
	if m.remote == nil {
		return nil, rpc.InvalidArgument("remote machines unavailable")
	}
	return remoteEndpoint{r: m.remote, machine: machine}, nil
}

// transferPath checks a path for machine: local paths resolve here, remote
// ones are cleaned and left for the remote daemon to expand.
func transferPath(machine, p string) (string, error) {
	if machine == "" {
		return resolvePath(p)
	}
	if p != "~" && !strings.HasPrefix(p, "~/") && !strings.HasPrefix(p, "/") {
		return "", rpc.InvalidArgument("path must be absolute or start with ~/: %q", p)
	}
	return path.Clean(p), nil
}

func (m *transfers) start(req *avenv1.StartTransferRequest) (*avenv1.Transfer, error) {
	src, err := m.endpoint(req.GetSrcMachine())
	if err != nil {
		return nil, err
	}
	dst, err := m.endpoint(req.GetDstMachine())
	if err != nil {
		return nil, err
	}
	srcPath, err := transferPath(req.GetSrcMachine(), req.GetSrcPath())
	if err != nil {
		return nil, err
	}
	dstPath, err := transferPath(req.GetDstMachine(), req.GetDstPath())
	if err != nil {
		return nil, err
	}
	if req.GetSrcMachine() == req.GetDstMachine() && srcPath == dstPath {
		return nil, rpc.InvalidArgument("source and destination are the same")
	}
	if m.ctx.Err() != nil {
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "daemon is shutting down")
	}

	now := time.Now().UnixMilli()
	ctx, cancel := context.WithCancel(m.ctx)
	t := &transfer{m: m, cancel: cancel, overwrite: req.GetOverwrite(), ready: make(chan struct{}), pb: &avenv1.Transfer{
		Id:              ids.New("xfr"),
		SrcMachine:      req.GetSrcMachine(),
		SrcPath:         srcPath,
		DstMachine:      req.GetDstMachine(),
		DstPath:         dstPath,
		State:           avenv1.TransferState_TRANSFER_STATE_QUEUED,
		StartedAtUnixMs: now,
		UpdatedAtUnixMs: now,
	}}

	m.mu.Lock()
	m.all = append(m.all, t)
	m.byID[t.pb.Id] = t
	m.queue = append(m.queue, t)
	m.trimLocked()
	snap := proto.Clone(t.pb).(*avenv1.Transfer)
	m.mu.Unlock()
	m.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_TransferUpserted{TransferUpserted: snap}})

	m.wg.Add(1)
	go t.run(ctx, src, dst)
	m.mu.Lock()
	m.scheduleLocked()
	m.mu.Unlock()
	return snap, nil
}

// scheduleLocked hands free slots to queued transfers, oldest first.
func (m *transfers) scheduleLocked() {
	for m.running < maxRunning && len(m.queue) > 0 {
		t := m.queue[0]
		m.queue = m.queue[1:]
		m.running++
		close(t.ready)
	}
}

// release gives up t's slot, or its place in the queue, and forgets old
// finished transfers.
func (m *transfers) release(t *transfer) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if i := slices.Index(m.queue, t); i >= 0 {
		m.queue = slices.Delete(m.queue, i, i+1)
	} else {
		m.running--
	}
	m.scheduleLocked()
	m.trimLocked()
}

// trimLocked forgets the oldest finished transfers beyond keepTransfers.
func (m *transfers) trimLocked() {
	for i := 0; len(m.all) > keepTransfers && i < len(m.all); {
		t := m.all[i]
		if finished(t.pb.State) {
			delete(m.byID, t.pb.Id)
			m.all = append(m.all[:i], m.all[i+1:]...)
			continue
		}
		i++
	}
}

func finished(s avenv1.TransferState) bool {
	return s == avenv1.TransferState_TRANSFER_STATE_DONE ||
		s == avenv1.TransferState_TRANSFER_STATE_FAILED ||
		s == avenv1.TransferState_TRANSFER_STATE_CANCELLED
}

// list returns the remembered transfers, newest first.
func (m *transfers) list() []*avenv1.Transfer {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := make([]*avenv1.Transfer, 0, len(m.all))
	for i := len(m.all) - 1; i >= 0; i-- {
		out = append(out, proto.Clone(m.all[i].pb).(*avenv1.Transfer))
	}
	return out
}

func (m *transfers) cancel(id string) error {
	m.mu.Lock()
	t := m.byID[id]
	m.mu.Unlock()
	if t == nil {
		return rpc.NotFound("no transfer %q", id)
	}
	t.cancel()
	return nil
}

func (m *transfers) close() {
	m.stop()
	m.wg.Wait()
}

// update changes the transfer under the lock and publishes it when force
// is set or the last publish is older than progressInterval.
func (t *transfer) update(force bool, fn func(*avenv1.Transfer)) {
	t.m.mu.Lock()
	fn(t.pb)
	now := time.Now()
	t.pb.UpdatedAtUnixMs = now.UnixMilli()
	if !force && now.Sub(t.lastPublish) < progressInterval {
		t.m.mu.Unlock()
		return
	}
	t.lastPublish = now
	snap := proto.Clone(t.pb).(*avenv1.Transfer)
	t.m.mu.Unlock()
	t.m.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_TransferUpserted{TransferUpserted: snap}})
}

func (t *transfer) run(ctx context.Context, src, dst endpoint) {
	defer t.m.wg.Done()
	defer t.cancel()
	select {
	case <-t.ready:
	case <-ctx.Done():
		t.m.release(t)
		t.update(true, func(pb *avenv1.Transfer) { pb.State = avenv1.TransferState_TRANSFER_STATE_CANCELLED })
		return
	}
	t.update(true, func(pb *avenv1.Transfer) { pb.State = avenv1.TransferState_TRANSFER_STATE_RUNNING })
	c := &copier{t: t, src: src, dst: dst, bothLocal: src.local() && dst.local(), parts: map[string]bool{}}
	err := c.run(ctx)
	if err != nil {
		c.removeParts()
	}
	t.update(true, func(pb *avenv1.Transfer) {
		switch {
		case ctx.Err() != nil:
			pb.State = avenv1.TransferState_TRANSFER_STATE_CANCELLED
		case err != nil:
			pb.State = avenv1.TransferState_TRANSFER_STATE_FAILED
			pb.Error = err.Error()
		default:
			pb.State = avenv1.TransferState_TRANSFER_STATE_DONE
		}
	})
	t.m.release(t)
}

// item is one entry of the copy plan; rel is slash-separated.
type item struct {
	rel  string
	kind avenv1.FileKind
	size uint64
	mode uint32
	link string
}

type copier struct {
	t         *transfer
	src, dst  endpoint
	bothLocal bool
	// .aven-part files written but not yet renamed into place.
	parts map[string]bool
}

func (c *copier) run(ctx context.Context) error {
	pb := c.t.snapshot()
	root, err := c.src.stat(ctx, pb.SrcPath)
	if err != nil {
		if isNotFound(err) {
			return fmt.Errorf("source not found: %s", pb.SrcPath)
		}
		return err
	}
	// A symlink named as the source itself is followed unless it can be
	// recreated as a link.
	if root.Kind == avenv1.FileKind_FILE_KIND_SYMLINK && !c.bothLocal {
		if root.LinkTargetKind == avenv1.FileKind_FILE_KIND_UNSPECIFIED {
			return fmt.Errorf("source is a broken symlink: %s", pb.SrcPath)
		}
		root.Kind = root.LinkTargetKind
	}

	var plan []item
	if err := c.walk(ctx, pb.SrcPath, "", root, &plan); err != nil {
		return err
	}
	var files uint32
	var size uint64
	for _, it := range plan {
		if it.kind != avenv1.FileKind_FILE_KIND_DIR {
			files++
			size += it.size
		}
	}
	c.t.update(true, func(pb *avenv1.Transfer) { pb.FilesTotal, pb.BytesTotal = files, size })

	if _, err := c.dst.stat(ctx, pb.DstPath); err == nil {
		if !c.t.overwrite {
			return errors.New("destination exists")
		}
	} else if !isNotFound(err) {
		return err
	}

	for _, it := range plan {
		if err := ctx.Err(); err != nil {
			return err
		}
		from, to := c.src.join(pb.SrcPath, it.rel), c.dst.join(pb.DstPath, it.rel)
		if !c.dst.inside(pb.DstPath, to) {
			return fmt.Errorf("%s: entry leaves the destination", it.rel)
		}
		switch it.kind {
		case avenv1.FileKind_FILE_KIND_DIR:
			// Owner rwx while copying; local directories get their exact
			// mode at the end (remote ones have no chmod call for dirs).
			err = c.dst.mkdir(ctx, to, it.mode|0o700)
		case avenv1.FileKind_FILE_KIND_SYMLINK:
			// Links are only recreated between local paths: a link that
			// a remote describes is never made, wherever it points.
			if !c.bothLocal {
				return fmt.Errorf("%s: symlink from a remote source", it.rel)
			}
			err = replaceSymlink(it.link, to)
		default:
			err = c.copyFile(ctx, from, to, it)
		}
		if err != nil {
			return err
		}
		if it.kind != avenv1.FileKind_FILE_KIND_DIR {
			c.t.update(false, func(pb *avenv1.Transfer) { pb.FilesDone++ })
		}
	}
	// Directory modes last, so a read-only directory still took its files.
	if c.dst.local() {
		for i := len(plan) - 1; i >= 0; i-- {
			if it := plan[i]; it.kind == avenv1.FileKind_FILE_KIND_DIR && it.mode != 0 {
				if err := os.Chmod(c.dst.join(pb.DstPath, it.rel), fileMode(it.mode)); err != nil {
					return fsErr(err)
				}
			}
		}
	}
	return nil
}

func (t *transfer) snapshot() *avenv1.Transfer {
	t.m.mu.Lock()
	defer t.m.mu.Unlock()
	return proto.Clone(t.pb).(*avenv1.Transfer)
}

// walk appends the plan for e (at p, relative path rel) and its children.
// Symlinks are recreated when both ends are local; otherwise a link to a
// file is copied as that file, and links to directories (which may loop)
// and broken links are skipped.
func (c *copier) walk(ctx context.Context, p, rel string, e *avenv1.FileEntry, plan *[]item) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	it := item{rel: rel, kind: e.Kind, size: e.Size, mode: e.Mode, link: e.LinkTarget}
	switch e.Kind {
	case avenv1.FileKind_FILE_KIND_FILE:
		*plan = append(*plan, it)
	case avenv1.FileKind_FILE_KIND_SYMLINK:
		if c.bothLocal {
			it.size = 0
			*plan = append(*plan, it)
		} else if e.LinkTargetKind == avenv1.FileKind_FILE_KIND_FILE {
			it.kind = avenv1.FileKind_FILE_KIND_FILE
			*plan = append(*plan, it)
		}
	case avenv1.FileKind_FILE_KIND_DIR:
		*plan = append(*plan, it)
		children, err := c.src.list(ctx, p)
		if err != nil {
			return err
		}
		for _, ch := range children {
			// A remote daemon's names are not trusted: one that is not a
			// single path component could place the entry outside the
			// destination. Local names come from this machine's own
			// directory listing.
			if !c.src.local() {
				if err := checkEntryName(ch.GetName()); err != nil {
					return fmt.Errorf("%s: %w", p, err)
				}
			}
			r := ch.Name
			if rel != "" {
				r = rel + "/" + ch.Name
			}
			if err := c.walk(ctx, ch.Path, r, ch, plan); err != nil {
				return err
			}
		}
	}
	return nil
}

// checkEntryName accepts a name only if it is one path component on every
// platform a transfer can land on: not empty, "." or "..", no slash or
// backslash, no NUL, no drive or other absolute form.
func checkEntryName(n string) error {
	switch {
	case n == "", n == ".", n == "..",
		strings.ContainsAny(n, "/\\\x00"),
		path.IsAbs(n), filepath.IsAbs(n), filepath.VolumeName(n) != "":
		return fmt.Errorf("invalid entry name %q from source", n)
	}
	return nil
}

// insideLocal reports whether p is root or lies under it, after Clean.
func insideLocal(root, p string) bool {
	rel, err := filepath.Rel(filepath.Clean(root), filepath.Clean(p))
	return err == nil && rel != ".." && !strings.HasPrefix(rel, ".."+string(filepath.Separator)) && !filepath.IsAbs(rel)
}

// insideSlash is insideLocal for slash-separated remote paths.
func insideSlash(root, p string) bool {
	root, p = path.Clean(root), path.Clean(p)
	return p == root || strings.HasPrefix(p, strings.TrimSuffix(root, "/")+"/")
}

// copyFile copies one file through "<to>.aven-part" in chunkSize pieces,
// verifies it and renames it into place.
func (c *copier) copyFile(ctx context.Context, from, to string, it item) error {
	part := to + partSuffix
	c.parts[part] = true
	var h hash.Hash
	if c.bothLocal {
		h = sha256.New()
	}
	var off uint64
	for {
		chunk, err := c.src.read(ctx, from, off)
		if err != nil {
			return err
		}
		if len(chunk.Data) > 0 || off == 0 {
			if err := c.dst.write(ctx, part, chunk.Data, off, off == 0, it.mode|0o600); err != nil {
				return err
			}
		}
		if h != nil {
			h.Write(chunk.Data)
		}
		n := uint64(len(chunk.Data))
		off += n
		c.t.update(false, func(pb *avenv1.Transfer) { pb.BytesDone += n })
		if chunk.Eof {
			break
		}
		if n == 0 {
			return fmt.Errorf("short read from %s at %d", from, off)
		}
	}

	written, err := c.dst.stat(ctx, part)
	if err != nil {
		return err
	}
	if written.Size != off {
		return fmt.Errorf("%s: wrote %d bytes but destination has %d", to, off, written.Size)
	}
	if now, err := c.src.stat(ctx, from); err == nil && now.Size != off {
		return fmt.Errorf("%s changed during the copy", from)
	}
	// The part file stayed owner-writable for the chunk writes.
	if it.mode != 0 && it.mode != it.mode|0o600 {
		if err := c.dst.chmod(ctx, part, it.mode); err != nil {
			return err
		}
	}
	if err := c.dst.rename(ctx, part, to); err != nil {
		return err
	}
	delete(c.parts, part)
	if h != nil {
		sum, err := fileSHA256(to)
		if err != nil {
			return fsErr(err)
		}
		if !bytes.Equal(sum, h.Sum(nil)) {
			return fmt.Errorf("%s: checksum mismatch after copy", to)
		}
	}
	return nil
}

// removeParts deletes unfinished .aven-part files after a cancel or error.
func (c *copier) removeParts() {
	ctx, cancel := context.WithTimeout(context.Background(), cleanupTimeout)
	defer cancel()
	for p := range c.parts {
		_ = c.dst.remove(ctx, p)
	}
}

func replaceSymlink(target, at string) error {
	if fi, err := os.Lstat(at); err == nil && !fi.IsDir() {
		if err := os.Remove(at); err != nil {
			return fsErr(err)
		}
	}
	return fsErr(os.Symlink(target, at))
}

func fileSHA256(p string) ([]byte, error) {
	f, err := os.Open(p)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return nil, err
	}
	return h.Sum(nil), nil
}

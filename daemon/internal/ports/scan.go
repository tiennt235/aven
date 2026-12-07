package ports

import (
	"context"
	"path/filepath"
	"runtime"
	"sort"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// listener is one listening TCP socket as the platform scanner sees it.
type listener struct {
	port uint32
	addr string
	pid  uint32 // 0 when the owning process is not visible
	uid  int    // socket owner; -1 when unknown
}

// procInfo describes a process for mapping ports to worktrees and sessions.
type procInfo struct {
	ppid    uint32
	uid     int
	name    string
	command string
	cwd     string
}

// procs answers process questions during one scan. Implementations cache.
type procs interface {
	info(pid uint32) *procInfo
}

// scan lists listening ports with process, worktree and session details.
// Without all, only sockets owned by this daemon's user are reported.
func (s *Service) scan(ctx context.Context, all bool) ([]*avenv1.ListeningPort, error) {
	ls, pr, err := scanListeners(ctx)
	if err != nil {
		return nil, err
	}
	uid := currentUID()

	var wts []*avenv1.Worktree
	if s.wts != nil {
		wts, _ = s.wts.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{})
	}
	sessionByPid := map[uint32]string{}
	if s.sess != nil {
		for _, se := range s.sess.List("") {
			if se.Pid != 0 {
				sessionByPid[se.Pid] = se.Id
			}
		}
	}

	seen := map[listener]bool{}
	var out []*avenv1.ListeningPort
	for _, l := range ls {
		owner := l.uid
		var pi *procInfo
		if l.pid != 0 {
			pi = pr.info(l.pid)
			if owner < 0 && pi != nil {
				owner = pi.uid
			}
		}
		if !all && owner != uid {
			continue
		}
		key := listener{port: l.port, addr: l.addr, pid: l.pid}
		if seen[key] {
			continue
		}
		seen[key] = true
		p := &avenv1.ListeningPort{Port: l.port, Address: l.addr, Pid: l.pid}
		if pi != nil {
			p.ProcessName = pi.name
			p.Command = pi.command
			if pi.cwd != "" {
				p.WorktreeId = worktreeFor(wts, pi.cwd)
			} else {
				p.WorktreeId = worktreeInCommand(wts, pi.command)
			}
			p.SessionId = sessionFor(pr, sessionByPid, l.pid)
		}
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool {
		a, b := out[i], out[j]
		if a.Port != b.Port {
			return a.Port < b.Port
		}
		if a.Address != b.Address {
			return a.Address < b.Address
		}
		return a.Pid < b.Pid
	})
	return out, nil
}

// worktreeFor returns the worktree with the longest path containing cwd.
func worktreeFor(wts []*avenv1.Worktree, cwd string) string {
	if cwd == "" {
		return ""
	}
	best, bestLen := "", -1
	for _, w := range wts {
		p := filepath.Clean(w.Path)
		if (cwd == p || strings.HasPrefix(cwd, p+string(filepath.Separator))) && len(p) > bestLen {
			best, bestLen = w.Id, len(p)
		}
	}
	return best
}

// worktreeInCommand is the fallback where a process's cwd cannot be read
// (Windows): the worktree with the longest path that appears in the
// command line as a whole path component (e.g. "node C:\w\app\server.js").
// Case-insensitive on Windows.
func worktreeInCommand(wts []*avenv1.Worktree, command string) string {
	if command == "" {
		return ""
	}
	fold := func(s string) string { return s }
	if runtime.GOOS == "windows" {
		fold = strings.ToLower
	}
	cmd := fold(command)
	best, bestLen := "", -1
	for _, w := range wts {
		p := fold(filepath.Clean(w.Path))
		for i := 0; ; {
			j := strings.Index(cmd[i:], p)
			if j < 0 {
				break
			}
			end := i + j + len(p)
			if end == len(cmd) || strings.ContainsRune(`\/"' `, rune(cmd[end])) {
				if len(p) > bestLen {
					best, bestLen = w.Id, len(p)
				}
				break
			}
			i = i + j + 1
		}
	}
	return best
}

// sessionFor walks from pid up its parents to a session's shell.
func sessionFor(pr procs, sessions map[uint32]string, pid uint32) string {
	if len(sessions) == 0 {
		return ""
	}
	for i := 0; pid > 1 && i < 64; i++ {
		if id, ok := sessions[pid]; ok {
			return id
		}
		pi := pr.info(pid)
		if pi == nil {
			return ""
		}
		pid = pi.ppid
	}
	return ""
}

func samePorts(a, b []*avenv1.ListeningPort) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		x, y := a[i], b[i]
		if x.Port != y.Port || x.Address != y.Address || x.Pid != y.Pid || x.WorktreeId != y.WorktreeId || x.SessionId != y.SessionId {
			return false
		}
	}
	return true
}

package ports

import (
	"bufio"
	"context"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
)

// scanListeners reads /proc/net/tcp{,6} for sockets in LISTEN state and
// maps their inodes to processes through /proc/<pid>/fd.
func scanListeners(ctx context.Context) ([]listener, procs, error) {
	byInode := map[string]sock{}
	for _, f := range []string{"/proc/net/tcp", "/proc/net/tcp6"} {
		rows, err := readProcNet(f)
		if err != nil {
			if os.IsNotExist(err) {
				continue // no IPv6
			}
			return nil, nil, err
		}
		for _, r := range rows {
			byInode[r.inode] = sock{r.port, r.addr, r.uid}
		}
	}
	pids := inodePids(ctx, byInode)
	var out []listener
	for inode, s := range byInode {
		out = append(out, listener{port: s.port, addr: s.addr, uid: s.uid, pid: pids[inode]})
	}
	return out, &linuxProcs{cache: map[uint32]*procInfo{}}, nil
}

type sock struct {
	port uint32
	addr string
	uid  int
}

type netRow struct {
	port  uint32
	addr  string
	uid   int
	inode string
}

const tcpListen = "0A"

func readProcNet(path string) ([]netRow, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	var rows []netRow
	sc := bufio.NewScanner(f)
	sc.Scan() // header
	for sc.Scan() {
		// sl local rem st tx:rx tr:when retrnsmt uid timeout inode ...
		fs := strings.Fields(sc.Text())
		if len(fs) < 10 || fs[3] != tcpListen {
			continue
		}
		addr, port, err := parseHexAddr(fs[1])
		if err != nil {
			continue
		}
		uid, err := strconv.Atoi(fs[7])
		if err != nil {
			uid = -1
		}
		rows = append(rows, netRow{port: port, addr: addr, uid: uid, inode: fs[9]})
	}
	return rows, sc.Err()
}

// parseHexAddr decodes "0100007F:1F90" (address words in host order,
// little-endian on every platform Aven runs on) into "127.0.0.1", 8080.
func parseHexAddr(s string) (string, uint32, error) {
	h, p, ok := strings.Cut(s, ":")
	if !ok {
		return "", 0, fmt.Errorf("bad address %q", s)
	}
	port, err := strconv.ParseUint(p, 16, 16)
	if err != nil {
		return "", 0, err
	}
	b, err := hex.DecodeString(h)
	if err != nil || (len(b) != 4 && len(b) != 16) {
		return "", 0, fmt.Errorf("bad address %q", s)
	}
	// Reverse each 32-bit word.
	for i := 0; i < len(b); i += 4 {
		b[i], b[i+1], b[i+2], b[i+3] = b[i+3], b[i+2], b[i+1], b[i]
	}
	ip := net.IP(b)
	if v4 := ip.To4(); v4 != nil && len(b) == 16 && !ip.Equal(net.IPv6zero) && !ip.Equal(net.IPv6loopback) {
		ip = v4 // ::ffff:a.b.c.d
	}
	return ip.String(), uint32(port), nil
}

// inodePids finds, for each socket inode, the lowest pid holding it (forked
// children share their parent's listener).
func inodePids(ctx context.Context, inodes map[string]sock) map[string]uint32 {
	out := map[string]uint32{}
	if len(inodes) == 0 {
		return out
	}
	des, _ := os.ReadDir("/proc")
	for _, de := range des {
		if ctx.Err() != nil {
			break
		}
		pid64, err := strconv.ParseUint(de.Name(), 10, 32)
		if err != nil {
			continue
		}
		pid := uint32(pid64)
		fdDir := filepath.Join("/proc", de.Name(), "fd")
		fds, err := os.ReadDir(fdDir)
		if err != nil {
			continue // other users' processes
		}
		for _, fd := range fds {
			link, err := os.Readlink(filepath.Join(fdDir, fd.Name()))
			if err != nil || !strings.HasPrefix(link, "socket:[") {
				continue
			}
			inode := link[len("socket:[") : len(link)-1]
			if _, ok := inodes[inode]; !ok {
				continue
			}
			if cur, ok := out[inode]; !ok || pid < cur {
				out[inode] = pid
			}
		}
	}
	return out
}

type linuxProcs struct {
	cache map[uint32]*procInfo
}

func (p *linuxProcs) info(pid uint32) *procInfo {
	if pi, ok := p.cache[pid]; ok {
		return pi
	}
	pi := readProc(pid)
	p.cache[pid] = pi
	return pi
}

func readProc(pid uint32) *procInfo {
	dir := filepath.Join("/proc", strconv.FormatUint(uint64(pid), 10))
	stat, err := os.ReadFile(filepath.Join(dir, "stat"))
	if err != nil {
		return nil
	}
	// pid (comm) state ppid ...; comm may hold spaces and parens.
	s := string(stat)
	open, close := strings.IndexByte(s, '('), strings.LastIndexByte(s, ')')
	if open < 0 || close < open {
		return nil
	}
	pi := &procInfo{name: s[open+1 : close], uid: -1}
	if fs := strings.Fields(s[close+1:]); len(fs) >= 2 {
		if v, err := strconv.ParseUint(fs[1], 10, 32); err == nil {
			pi.ppid = uint32(v)
		}
	}
	if fi, err := os.Stat(dir); err == nil {
		pi.uid = fileUID(fi)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "cmdline")); err == nil {
		pi.command = strings.TrimSpace(strings.ReplaceAll(string(b), "\x00", " "))
	}
	pi.cwd, _ = os.Readlink(filepath.Join(dir, "cwd"))
	return pi
}

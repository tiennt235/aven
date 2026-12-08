package ports

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"os/exec"
	"strconv"
	"strings"
	"time"
)

const lsofTimeout = 5 * time.Second

// scanListeners asks lsof for listening TCP sockets, then ps for the
// process table (parents, command lines) and lsof again for the cwd of
// each listening process.
func scanListeners(ctx context.Context) ([]listener, procs, error) {
	out, err := runTool(ctx, "lsof", "-nP", "-iTCP", "-sTCP:LISTEN", "-F", "pcutn")
	if err != nil {
		return nil, nil, err
	}
	ls, names := parseLsof(out)
	pr := &darwinProcs{table: psTable(ctx), names: names}
	var pids []string
	for pid := range names {
		pids = append(pids, strconv.FormatUint(uint64(pid), 10))
	}
	pr.cwds = lsofCwds(ctx, pids)
	return ls, pr, nil
}

// runTool runs a command with a timeout. lsof exits 1 when it finds
// nothing, which is not an error here.
func runTool(ctx context.Context, name string, args ...string) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, lsofTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, name, args...).Output()
	var ee *exec.ExitError
	if errors.As(err, &ee) && ee.ExitCode() == 1 && len(bytes.TrimSpace(ee.Stderr)) == 0 {
		return out, nil
	}
	return out, err
}

func psTable(ctx context.Context) map[uint32]*procInfo {
	out, err := runTool(ctx, "ps", "-axo", "pid=,ppid=,uid=,args=")
	table := map[uint32]*procInfo{}
	if err != nil {
		return table
	}
	sc := bufio.NewScanner(bytes.NewReader(out))
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		fs := strings.Fields(sc.Text())
		if len(fs) < 3 {
			continue
		}
		pid, err1 := strconv.ParseUint(fs[0], 10, 32)
		ppid, err2 := strconv.ParseUint(fs[1], 10, 32)
		uid, err3 := strconv.Atoi(fs[2])
		if err1 != nil || err2 != nil || err3 != nil {
			continue
		}
		table[uint32(pid)] = &procInfo{ppid: uint32(ppid), uid: uid, command: strings.Join(fs[3:], " ")}
	}
	return table
}

func lsofCwds(ctx context.Context, pids []string) map[uint32]string {
	cwds := map[uint32]string{}
	if len(pids) == 0 {
		return cwds
	}
	out, err := runTool(ctx, "lsof", "-a", "-nP", "-d", "cwd", "-F", "pn", "-p", strings.Join(pids, ","))
	if err != nil {
		return cwds
	}
	var pid uint32
	for _, line := range strings.Split(string(out), "\n") {
		if len(line) < 2 {
			continue
		}
		switch line[0] {
		case 'p':
			n, _ := strconv.ParseUint(line[1:], 10, 32)
			pid = uint32(n)
		case 'n':
			cwds[pid] = line[1:]
		}
	}
	return cwds
}

type darwinProcs struct {
	table map[uint32]*procInfo
	names map[uint32]string
	cwds  map[uint32]string
}

func (p *darwinProcs) info(pid uint32) *procInfo {
	pi := p.table[pid]
	if pi == nil {
		return nil
	}
	if n, ok := p.names[pid]; ok {
		pi.name = n
	} else if pi.name == "" && pi.command != "" {
		f := strings.Fields(pi.command)[0]
		pi.name = f[strings.LastIndexByte(f, '/')+1:]
	}
	pi.cwd = p.cwds[pid]
	return pi
}

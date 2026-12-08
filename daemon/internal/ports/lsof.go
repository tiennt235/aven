package ports

import (
	"bufio"
	"bytes"
	"net"
	"strconv"
)

// parseLsof reads `lsof -F pcutn` output: a 'p' line starts a process
// (followed by c, u), then f/t/n lines per socket.
func parseLsof(out []byte) ([]listener, map[uint32]string) {
	var ls []listener
	names := map[uint32]string{}
	var pid uint32
	uid := -1
	typ := ""
	sc := bufio.NewScanner(bytes.NewReader(out))
	for sc.Scan() {
		line := sc.Text()
		if line == "" {
			continue
		}
		v := line[1:]
		switch line[0] {
		case 'p':
			n, _ := strconv.ParseUint(v, 10, 32)
			pid, uid = uint32(n), -1
		case 'c':
			names[pid] = v
		case 'u':
			if n, err := strconv.Atoi(v); err == nil {
				uid = n
			}
		case 't':
			typ = v
		case 'n':
			host, port, err := net.SplitHostPort(v)
			if err != nil {
				continue
			}
			p, err := strconv.ParseUint(port, 10, 16)
			if err != nil {
				continue
			}
			if host == "*" {
				host = "0.0.0.0"
				if typ == "IPv6" {
					host = "::"
				}
			}
			ls = append(ls, listener{port: uint32(p), addr: host, pid: pid, uid: uid})
		}
	}
	return ls, names
}

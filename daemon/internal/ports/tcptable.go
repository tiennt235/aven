package ports

import (
	"encoding/binary"
	"errors"
	"net"
)

// Row sizes of MIB_TCPROW_OWNER_PID and MIB_TCP6ROW_OWNER_PID, the rows
// GetExtendedTcpTable returns for TCP_TABLE_OWNER_PID_LISTENER. Parsed
// here (not in scan_windows.go) so tests run on every platform.
const (
	tcpRowSize  = 24
	tcp6RowSize = 56
)

// parseTCPTable reads a MIB_TCPTABLE_OWNER_PID (v6=false) or
// MIB_TCP6TABLE_OWNER_PID buffer: a uint32 count, then rows. Ports are in
// network byte order in the low 16 bits; addresses are raw bytes.
func parseTCPTable(b []byte, v6 bool) ([]listener, error) {
	if len(b) < 4 {
		return nil, errors.New("short TCP table")
	}
	n := int(binary.LittleEndian.Uint32(b))
	size := tcpRowSize
	if v6 {
		size = tcp6RowSize
	}
	// Rows start after the count, 4-byte aligned.
	if len(b) < 4+n*size {
		return nil, errors.New("truncated TCP table")
	}
	out := make([]listener, 0, n)
	for i := 0; i < n; i++ {
		r := b[4+i*size : 4+(i+1)*size]
		var ip net.IP
		var port, pid uint32
		if v6 {
			ip = net.IP(append([]byte(nil), r[0:16]...))
			port = binary.LittleEndian.Uint32(r[20:24])
			pid = binary.LittleEndian.Uint32(r[52:56])
		} else {
			ip = net.IPv4(r[4], r[5], r[6], r[7]).To4()
			port = binary.LittleEndian.Uint32(r[8:12])
			pid = binary.LittleEndian.Uint32(r[20:24])
		}
		port = (port&0xff)<<8 | (port>>8)&0xff
		out = append(out, listener{port: port, addr: ip.String(), pid: pid, uid: -1})
	}
	return out, nil
}

package ports

import (
	"encoding/binary"
	"testing"
)

func TestParseTCPTable(t *testing.T) {
	// Two IPv4 rows: 127.0.0.1:8080 (pid 42), 0.0.0.0:22 (pid 7).
	b := make([]byte, 4+2*tcpRowSize)
	binary.LittleEndian.PutUint32(b, 2)
	row := func(i int, state uint32, ip [4]byte, port uint16, pid uint32) {
		r := b[4+i*tcpRowSize:]
		binary.LittleEndian.PutUint32(r[0:], state)
		copy(r[4:8], ip[:])
		binary.BigEndian.PutUint16(r[8:], port) // network order in memory
		binary.LittleEndian.PutUint32(r[20:], pid)
	}
	row(0, 2, [4]byte{127, 0, 0, 1}, 8080, 42)
	row(1, 2, [4]byte{0, 0, 0, 0}, 22, 7)
	ls, err := parseTCPTable(b, false)
	if err != nil {
		t.Fatal(err)
	}
	if len(ls) != 2 || ls[0] != (listener{port: 8080, addr: "127.0.0.1", pid: 42, uid: -1}) || ls[1] != (listener{port: 22, addr: "0.0.0.0", pid: 7, uid: -1}) {
		t.Fatalf("v4 rows = %+v", ls)
	}

	// One IPv6 row: [::1]:3000, pid 99.
	b6 := make([]byte, 4+tcp6RowSize)
	binary.LittleEndian.PutUint32(b6, 1)
	r := b6[4:]
	r[15] = 1
	binary.BigEndian.PutUint16(r[20:], 3000)
	binary.LittleEndian.PutUint32(r[52:], 99)
	ls, err = parseTCPTable(b6, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(ls) != 1 || ls[0] != (listener{port: 3000, addr: "::1", pid: 99, uid: -1}) {
		t.Fatalf("v6 rows = %+v", ls)
	}

	if _, err := parseTCPTable(b[:10], false); err == nil {
		t.Fatal("truncated table accepted")
	}
}

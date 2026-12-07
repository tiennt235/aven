package ports

import (
	"context"
	"errors"
	"path/filepath"
	"unsafe"

	"golang.org/x/sys/windows"
)

var (
	iphlpapi                = windows.NewLazySystemDLL("iphlpapi.dll")
	procGetExtendedTcpTable = iphlpapi.NewProc("GetExtendedTcpTable")
)

const tcpTableOwnerPIDListener = 3 // TCP_TABLE_OWNER_PID_LISTENER

// scanListeners asks iphlpapi for listening TCP sockets (IPv4 and IPv6)
// and a Toolhelp snapshot for the process table. Windows has no cheap way
// to read another process's cwd, so procInfo.cwd stays empty and scan maps
// worktrees by command line instead.
//
// uid on Windows: 0 = a process of the current user, 1 = another user's,
// -1 = unknown (see currentUID).
func scanListeners(ctx context.Context) ([]listener, procs, error) {
	var out []listener
	for _, af := range []struct {
		family uint32
		v6     bool
	}{{windows.AF_INET, false}, {windows.AF_INET6, true}} {
		b, err := extendedTCPTable(af.family)
		if err != nil {
			return nil, nil, err
		}
		ls, err := parseTCPTable(b, af.v6)
		if err != nil {
			return nil, nil, err
		}
		out = append(out, ls...)
	}
	pr := &winProcs{table: processTable(), cache: map[uint32]*procInfo{}}
	pr.self, _ = currentSID()
	for i := range out {
		if pi := pr.info(out[i].pid); pi != nil {
			out[i].uid = pi.uid
		}
	}
	return out, pr, nil
}

func extendedTCPTable(family uint32) ([]byte, error) {
	size := uint32(16 << 10)
	for range 8 {
		b := make([]byte, size)
		r, _, _ := procGetExtendedTcpTable.Call(
			uintptr(unsafe.Pointer(&b[0])),
			uintptr(unsafe.Pointer(&size)),
			0, // unsorted
			uintptr(family),
			tcpTableOwnerPIDListener,
			0,
		)
		switch windows.Errno(r) {
		case 0:
			return b[:size], nil
		case windows.ERROR_INSUFFICIENT_BUFFER:
			size += 4 << 10 // the table may grow between calls
		default:
			return nil, windows.Errno(r)
		}
	}
	return nil, errors.New("GetExtendedTcpTable: table keeps growing")
}

type winEntry struct {
	ppid uint32
	exe  string
}

// processTable maps every pid to its parent and executable name.
func processTable() map[uint32]winEntry {
	out := map[uint32]winEntry{}
	snap, err := windows.CreateToolhelp32Snapshot(windows.TH32CS_SNAPPROCESS, 0)
	if err != nil {
		return out
	}
	defer windows.CloseHandle(snap)
	var e windows.ProcessEntry32
	e.Size = uint32(unsafe.Sizeof(e))
	for err = windows.Process32First(snap, &e); err == nil; err = windows.Process32Next(snap, &e) {
		out[e.ProcessID] = winEntry{ppid: e.ParentProcessID, exe: windows.UTF16ToString(e.ExeFile[:])}
	}
	return out
}

type winProcs struct {
	table map[uint32]winEntry
	cache map[uint32]*procInfo
	self  *windows.SID
}

func (p *winProcs) info(pid uint32) *procInfo {
	if pi, ok := p.cache[pid]; ok {
		return pi
	}
	var pi *procInfo
	if e, ok := p.table[pid]; ok {
		pi = &procInfo{ppid: e.ppid, name: e.exe, uid: -1}
		if h, err := windows.OpenProcess(windows.PROCESS_QUERY_LIMITED_INFORMATION, false, pid); err == nil {
			pi.command = commandLine(h)
			if pi.command == "" {
				pi.command = imagePath(h)
			}
			pi.uid = ownerClass(h, p.self)
			windows.CloseHandle(h)
		}
		if pi.name == "" && pi.command != "" {
			pi.name = filepath.Base(pi.command)
		}
	}
	p.cache[pid] = pi
	return pi
}

// commandLine reads a process's command line (Windows 8.1+).
func commandLine(h windows.Handle) string {
	size := uint32(4 << 10)
	for range 4 {
		buf := make([]byte, size)
		var ret uint32
		err := windows.NtQueryInformationProcess(h, windows.ProcessCommandLineInformation, unsafe.Pointer(&buf[0]), size, &ret)
		if err == nil {
			// The buffer starts with a UNICODE_STRING pointing into itself.
			us := (*windows.NTUnicodeString)(unsafe.Pointer(&buf[0]))
			return us.String()
		}
		if ret <= size {
			return ""
		}
		size = ret
	}
	return ""
}

func imagePath(h windows.Handle) string {
	buf := make([]uint16, windows.MAX_LONG_PATH)
	n := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(h, 0, &buf[0], &n); err != nil {
		return ""
	}
	return windows.UTF16ToString(buf[:n])
}

// ownerClass is 0 when the process runs as self, 1 for another user, -1
// when its token cannot be read.
func ownerClass(h windows.Handle, self *windows.SID) int {
	if self == nil {
		return -1
	}
	var tok windows.Token
	if err := windows.OpenProcessToken(h, windows.TOKEN_QUERY, &tok); err != nil {
		return -1
	}
	defer tok.Close()
	u, err := tok.GetTokenUser()
	if err != nil {
		return -1
	}
	if u.User.Sid.Equals(self) {
		return 0
	}
	return 1
}

func currentSID() (*windows.SID, error) {
	u, err := windows.GetCurrentProcessToken().GetTokenUser()
	if err != nil {
		return nil, err
	}
	return u.User.Sid.Copy()
}

// currentUID is the uid scanListeners gives the current user's processes.
func currentUID() int { return 0 }

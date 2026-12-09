package stats

import (
	"path/filepath"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

// Windows host, best effort: CPU (GetSystemTimes), memory
// (GlobalMemoryStatusEx) and disk; load and network are unavailable.
type windowsReader struct{}

func osReader() reader { return windowsReader{} }

var (
	kernel32             = windows.NewLazySystemDLL("kernel32.dll")
	procGetSystemTimes   = kernel32.NewProc("GetSystemTimes")
	procGlobalMemoryStat = kernel32.NewProc("GlobalMemoryStatusEx")
)

func ft(f windows.Filetime) uint64 { return uint64(f.HighDateTime)<<32 | uint64(f.LowDateTime) }

func (windowsReader) counters() counters {
	c := counters{at: time.Now()}
	var idle, kernel, user windows.Filetime
	r, _, _ := procGetSystemTimes.Call(uintptr(unsafe.Pointer(&idle)), uintptr(unsafe.Pointer(&kernel)), uintptr(unsafe.Pointer(&user)))
	if r != 0 {
		// Kernel time includes idle time.
		c.cpuTotal = ft(kernel) + ft(user)
		c.cpuBusy = c.cpuTotal - ft(idle)
		c.cpuOK = true
	}
	return c
}

func (windowsReader) load() ([]float64, bool) { return nil, false }

type memoryStatusEx struct {
	Length               uint32
	MemoryLoad           uint32
	TotalPhys            uint64
	AvailPhys            uint64
	TotalPageFile        uint64
	AvailPageFile        uint64
	TotalVirtual         uint64
	AvailVirtual         uint64
	AvailExtendedVirtual uint64
}

func (windowsReader) memory() memory {
	st := memoryStatusEx{}
	st.Length = uint32(unsafe.Sizeof(st))
	var m memory
	if r, _, _ := procGlobalMemoryStat.Call(uintptr(unsafe.Pointer(&st))); r != 0 {
		m.total, m.used, m.ok = st.TotalPhys, st.TotalPhys-st.AvailPhys, true
		// The page file counts physical memory too.
		if st.TotalPageFile > st.TotalPhys {
			m.swapTotal = st.TotalPageFile - st.TotalPhys
			used := (st.TotalPageFile - st.AvailPageFile) - (st.TotalPhys - st.AvailPhys)
			m.swapUsed = min(used, m.swapTotal)
			m.swapOK = true
		}
	}
	return m
}

func (windowsReader) disk(path string) (uint64, uint64, string, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return 0, 0, "", err
	}
	var avail, total, free uint64
	if err := windows.GetDiskFreeSpaceEx(p, &avail, &total, &free); err != nil {
		return 0, 0, "", err
	}
	return total - free, total, strings.ToUpper(filepath.VolumeName(path)), nil
}

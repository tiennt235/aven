package stats

import (
	"context"
	"encoding/binary"
	"os/exec"
	"strconv"
	"strings"
	"time"
	"unsafe"

	"golang.org/x/net/route"
	"golang.org/x/sys/unix"
)

// macOS without cgo: sysctl for load, memory and swap, the routing
// socket's interface list (NET_RT_IFLIST2) for network bytes, and `ps`
// for CPU, since host_processor_info needs cgo.
type darwinReader struct{}

func osReader() reader { return darwinReader{} }

func (darwinReader) counters() counters {
	c := counters{at: time.Now()}
	if p, ok := psCPU(); ok {
		c.cpuPercent, c.cpuDirect = p, true
	}
	c.rx, c.tx, c.netOK = ifBytes()
	return c
}

// psCPU sums every process's %cpu (a short decaying average, per core)
// and divides by the core count.
func psCPU() (float64, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-A", "-o", "%cpu=").Output()
	if err != nil {
		return 0, false
	}
	var sum float64
	for _, f := range strings.Fields(string(out)) {
		v, err := strconv.ParseFloat(strings.Replace(f, ",", ".", 1), 64)
		if err == nil {
			sum += v
		}
	}
	return sum / float64(max(cpuCount(), 1)), true
}

// ifBytes sums ibytes and obytes of if_msghdr2 records, loopback skipped.
func ifBytes() (rx, tx uint64, ok bool) {
	// By number: the MIB node for PF_ROUTE is named "net.routetable", so
	// a lookup of "net.route" failed and network was always unavailable.
	b, err := route.FetchRIB(0, unix.NET_RT_IFLIST2, 0)
	if err != nil {
		return 0, 0, false
	}
	for len(b) >= 4 {
		l := int(binary.LittleEndian.Uint16(b[0:2]))
		if l == 0 || l > len(b) {
			break
		}
		if b[3] == unix.RTM_IFINFO2 && l >= unix.SizeofIfMsghdr2 {
			m := (*unix.IfMsghdr2)(unsafe.Pointer(&b[0]))
			if m.Flags&unix.IFF_LOOPBACK == 0 {
				rx += m.Data.Ibytes
				tx += m.Data.Obytes
				ok = true
			}
		}
		b = b[l:]
	}
	return rx, tx, ok
}

func (darwinReader) load() ([]float64, bool) {
	// struct loadavg { fixpt_t ldavg[3]; long fscale; }
	b, err := unix.SysctlRaw("vm.loadavg")
	if err != nil || len(b) < 24 {
		return nil, false
	}
	scale := float64(binary.LittleEndian.Uint64(b[16:24]))
	if scale == 0 {
		return nil, false
	}
	out := make([]float64, 3)
	for i := range out {
		out[i] = float64(binary.LittleEndian.Uint32(b[i*4:])) / scale
	}
	return out, true
}

// memory: used is total minus free, speculative and file-backed pages,
// close to Activity Monitor's "Memory Used".
func (darwinReader) memory() memory {
	var m memory
	total, err := unix.SysctlUint64("hw.memsize")
	page, err2 := unix.SysctlUint32("hw.pagesize")
	if err == nil && err2 == nil {
		var free uint64
		for _, n := range []string{"vm.page_free_count", "vm.page_speculative_count", "vm.page_pageable_external_count"} {
			if v, err := unix.SysctlUint32(n); err == nil {
				free += uint64(v)
			}
		}
		free *= uint64(page)
		m.total, m.used, m.ok = total, total-min(free, total), true
	}
	// struct xsw_usage { u_int64_t xsu_total, xsu_avail, xsu_used; ... }
	if b, err := unix.SysctlRaw("vm.swapusage"); err == nil && len(b) >= 24 {
		m.swapTotal = binary.LittleEndian.Uint64(b[0:8])
		m.swapUsed = binary.LittleEndian.Uint64(b[16:24])
		m.swapOK = true
	}
	return m
}

func (darwinReader) disk(path string) (uint64, uint64, string, error) { return statfsDisk(path) }

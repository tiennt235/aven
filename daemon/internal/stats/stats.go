// Package stats serves watch_machine_stats: CPU, load, memory, swap, disk
// and network rates of this machine, sampled only while a client watches.
//
// Linux reads /proc; macOS uses sysctl, the routing socket's interface
// list and `ps` for CPU (no cgo, so no host_statistics); Windows reads
// what kernel32 offers (CPU, memory, disk) and reports load and network
// as unavailable. No third-party library: each reader is a few dozen
// lines, where gopsutil would add several MB to every remote binary.
package stats

import (
	"context"
	"os"
	"slices"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	defaultInterval = 2 * time.Second
	minInterval     = time.Second
	// firstSampleAfter is the baseline for the first frame's rates.
	firstSampleAfter = 500 * time.Millisecond
)

// Options configures the service.
type Options struct {
	// Home is measured for disk usage (default: the user's home).
	Home string
	// Roots returns project roots; those on another filesystem than Home
	// are measured too. Nil measures Home only.
	Roots func(ctx context.Context) []string
	// reader overrides the OS readers (tests).
	reader reader
}

// counters are cumulative values; rates come from two of them.
type counters struct {
	at time.Time
	// CPU ticks, busy and total, summed over cores.
	cpuBusy, cpuTotal uint64
	cpuOK             bool
	// cpuPercent is set by readers that measure it directly (macOS);
	// cpuDirect says so.
	cpuPercent float64
	cpuDirect  bool
	rx, tx     uint64
	netOK      bool
}

type memory struct {
	used, total, swapUsed, swapTotal uint64
	ok, swapOK                       bool
}

// reader is one OS's way of reading the machine.
type reader interface {
	counters() counters
	load() ([]float64, bool)
	memory() memory
	// disk returns used and total bytes of the filesystem holding path,
	// and an id that is equal for paths on one filesystem.
	disk(path string) (used, total uint64, fs string, err error)
}

// Service is safe for concurrent use.
type Service struct {
	opts Options
	r    reader
}

func New(opts Options) *Service {
	if opts.Home == "" {
		opts.Home, _ = os.UserHomeDir()
	}
	r := opts.reader
	if r == nil {
		r = osReader()
	}
	return &Service{opts: opts, r: r}
}

// Register serves watch_machine_stats.
func (s *Service) Register(srv *rpc.Server) {
	srv.Stream("watch_machine_stats", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		return s.Watch(ctx, time.Duration(f.GetWatchMachineStats().GetIntervalMs())*time.Millisecond, func(st *avenv1.MachineStats) error {
			return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_MachineStats{MachineStats: st}})
		})
	})
}

// Watch samples every interval (default 2s, at least 1s) until ctx is
// done or send fails.
func (s *Service) Watch(ctx context.Context, interval time.Duration, send func(*avenv1.MachineStats) error) error {
	if interval == 0 {
		interval = defaultInterval
	}
	interval = max(interval, minInterval)
	prev := s.r.counters()
	wait := firstSampleAfter
	for {
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(wait):
		}
		wait = interval
		cur := s.r.counters()
		if err := send(s.sample(ctx, prev, cur)); err != nil {
			return err
		}
		prev = cur
	}
}

// sample builds one frame from two counter readings and fresh gauges.
func (s *Service) sample(ctx context.Context, prev, cur counters) *avenv1.MachineStats {
	st := &avenv1.MachineStats{SampledAtUnixMs: cur.at.UnixMilli(), CpuCount: uint32(cpuCount())}
	var unavailable []string
	switch {
	case cur.cpuDirect:
		st.CpuPercent = clamp(cur.cpuPercent)
	case cur.cpuOK && prev.cpuOK && cur.cpuTotal > prev.cpuTotal:
		st.CpuPercent = clamp(100 * float64(cur.cpuBusy-min(prev.cpuBusy, cur.cpuBusy)) / float64(cur.cpuTotal-prev.cpuTotal))
	case cur.cpuOK && prev.cpuOK:
		// No ticks passed (a very short interval): idle.
	default:
		unavailable = append(unavailable, "cpu")
	}
	if l, ok := s.r.load(); ok {
		st.LoadAverage = l
	} else {
		unavailable = append(unavailable, "load")
	}
	m := s.r.memory()
	if m.ok {
		st.MemUsedBytes, st.MemTotalBytes = m.used, m.total
	} else {
		unavailable = append(unavailable, "memory")
	}
	if m.swapOK {
		st.SwapUsedBytes, st.SwapTotalBytes = m.swapUsed, m.swapTotal
	} else {
		unavailable = append(unavailable, "swap")
	}
	st.Disks = s.disks(ctx)
	if len(st.Disks) == 0 {
		unavailable = append(unavailable, "disk")
	}
	if secs := cur.at.Sub(prev.at).Seconds(); cur.netOK && prev.netOK && secs > 0 {
		// Counters can restart (an interface went away): never negative.
		if cur.rx >= prev.rx {
			st.NetRxBytesPerSec = float64(cur.rx-prev.rx) / secs
		}
		if cur.tx >= prev.tx {
			st.NetTxBytesPerSec = float64(cur.tx-prev.tx) / secs
		}
	} else {
		unavailable = append(unavailable, "net")
	}
	st.Unavailable = unavailable
	return st
}

// disks measures Home, then each project root on a filesystem not yet
// measured.
func (s *Service) disks(ctx context.Context) []*avenv1.DiskUsage {
	paths := []string{s.opts.Home}
	if s.opts.Roots != nil {
		paths = append(paths, s.opts.Roots(ctx)...)
	}
	var out []*avenv1.DiskUsage
	var seen []string
	for _, p := range paths {
		if p == "" {
			continue
		}
		used, total, fs, err := s.r.disk(p)
		if err != nil || total == 0 || slices.Contains(seen, fs) {
			continue
		}
		seen = append(seen, fs)
		out = append(out, &avenv1.DiskUsage{Path: p, UsedBytes: used, TotalBytes: total})
	}
	return out
}

func clamp(p float64) float64 { return min(max(p, 0), 100) }

// AvailableMemory is the memory new processes can use without swapping:
// MemAvailable on Linux, free + inactive + speculative pages on macOS (the
// same figures the stats panel shows as total minus used). ok is false when
// the OS gave no figure.
func AvailableMemory() (avail uint64, ok bool) {
	m := osReader().memory()
	if !m.ok || m.used > m.total {
		return 0, false
	}
	return m.total - m.used, true
}

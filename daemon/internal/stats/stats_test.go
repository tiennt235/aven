package stats

import (
	"context"
	"errors"
	"os"
	"slices"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func readFixture(t *testing.T, name string) []byte {
	t.Helper()
	b, err := os.ReadFile("testdata/proc/" + name)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func TestParseProc(t *testing.T) {
	busy, total, ok := parseProcStat(readFixture(t, "stat"))
	// user+nice+system+idle+iowait+irq+softirq+steal
	wantTotal := uint64(10132153 + 290696 + 3084719 + 46828483 + 16683 + 0 + 25195 + 0)
	if !ok || total != wantTotal || busy != wantTotal-46828483-16683 {
		t.Fatalf("stat: busy %d total %d ok %v", busy, total, ok)
	}
	if l, ok := parseLoadavg(readFixture(t, "loadavg")); !ok || !slices.Equal(l, []float64{0.75, 0.35, 0.25}) {
		t.Fatalf("loadavg = %v", l)
	}
	m := parseMeminfo(readFixture(t, "meminfo"))
	if !m.ok || m.total != 16314012<<10 || m.used != (16314012-10011240)<<10 {
		t.Fatalf("memory = %+v", m)
	}
	if !m.swapOK || m.swapTotal != 2097148<<10 || m.swapUsed != (2097148-1572860)<<10 {
		t.Fatalf("swap = %+v", m)
	}
	rx, tx, ok := parseNetDev(readFixture(t, "net/dev"))
	if !ok || rx != 1050000 || tx != 320000 {
		t.Fatalf("net: rx %d tx %d", rx, tx)
	}
	// Kernels without MemAvailable.
	m = parseMeminfo([]byte("MemTotal: 1000 kB\nMemFree: 100 kB\nBuffers: 50 kB\nCached: 250 kB\n"))
	if m.used != 600<<10 || m.swapOK {
		t.Fatalf("old kernel = %+v", m)
	}
	if _, _, ok := parseProcStat(nil); ok {
		t.Fatal("empty stat parsed")
	}
}

// fakeReader returns counters that advance by step each read.
type fakeReader struct {
	mu    sync.Mutex
	reads int
	at    time.Time
}

func (f *fakeReader) counters() counters {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reads++
	n := uint64(f.reads)
	f.at = f.at.Add(2 * time.Second)
	// 25% busy; 2 MB in, 1 MB out per 2 s.
	return counters{at: f.at, cpuBusy: n * 25, cpuTotal: n * 100, cpuOK: true, rx: n * 2_000_000, tx: n * 1_000_000, netOK: true}
}
func (f *fakeReader) load() ([]float64, bool) { return []float64{1, 2, 3}, true }
func (f *fakeReader) memory() memory {
	return memory{used: 6 << 30, total: 16 << 30, ok: true}
}
func (f *fakeReader) disk(path string) (uint64, uint64, string, error) {
	switch path {
	case "/home/u", "/home/u/src/a":
		return 78, 100, "fs1", nil
	case "/data/b":
		return 10, 1000, "fs2", nil
	}
	return 0, 0, "", errors.New("no such path")
}

func TestSample(t *testing.T) {
	r := &fakeReader{at: time.Unix(1000, 0)}
	s := New(Options{Home: "/home/u", reader: r, Roots: func(context.Context) []string {
		return []string{"/home/u/src/a", "/data/b", "/gone"}
	}})
	prev := r.counters()
	st := s.sample(context.Background(), prev, r.counters())
	if st.CpuPercent != 25 || st.NetRxBytesPerSec != 1_000_000 || st.NetTxBytesPerSec != 500_000 {
		t.Fatalf("rates: %v", st)
	}
	if st.MemUsedBytes != 6<<30 || !slices.Equal(st.LoadAverage, []float64{1, 2, 3}) {
		t.Fatalf("gauges: %v", st)
	}
	if len(st.Disks) != 2 || st.Disks[0].Path != "/home/u" || st.Disks[1].Path != "/data/b" {
		t.Fatalf("disks: %v", st.Disks)
	}
	if !slices.Equal(st.Unavailable, []string{"swap"}) {
		t.Fatalf("unavailable = %v", st.Unavailable)
	}
	// A reader without CPU and network says so.
	st = s.sample(context.Background(), counters{at: time.Unix(1, 0)}, counters{at: time.Unix(3, 0)})
	if !slices.Contains(st.Unavailable, "cpu") || !slices.Contains(st.Unavailable, "net") {
		t.Fatalf("unavailable = %v", st.Unavailable)
	}
}

// Handler test: the stream sends frames until cancelled; nothing is read
// once it stops.
func TestWatchMachineStatsStream(t *testing.T) {
	r := &fakeReader{at: time.Unix(1000, 0)}
	s := New(Options{Home: "/home/u", reader: r})
	srv := rpc.NewTestServer(t)
	s.Register(srv)
	c := rpc.StartTest(t, srv)
	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchMachineStats{WatchMachineStats: &avenv1.WatchMachineStatsRequest{IntervalMs: 10}}})
	f := c.Next(id)
	st := f.GetMachineStats()
	if st == nil || st.CpuPercent != 25 || st.MemTotalBytes != 16<<30 || len(st.Disks) != 1 {
		t.Fatalf("first frame = %v", f)
	}
	// Interval is clamped to 1s: the second frame takes about that long.
	start := time.Now()
	if c.Next(id).GetMachineStats() == nil {
		t.Fatal("no second frame")
	}
	if d := time.Since(start); d < 900*time.Millisecond {
		t.Fatalf("second frame after %v; interval not clamped", d)
	}
	c.Cancel(id)
	for {
		if f := c.Next(id); f.End {
			break
		}
	}
	r.mu.Lock()
	n := r.reads
	r.mu.Unlock()
	time.Sleep(1200 * time.Millisecond)
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.reads != n {
		t.Fatalf("still sampling after cancel: %d -> %d reads", n, r.reads)
	}
}

// The real reader of this OS returns something sensible.
func TestOSReader(t *testing.T) {
	home, _ := os.UserHomeDir()
	s := New(Options{Home: home})
	prev := s.r.counters()
	time.Sleep(200 * time.Millisecond)
	st := s.sample(context.Background(), prev, s.r.counters())
	t.Logf("stats: %v", st)
	if st.CpuPercent < 0 || st.CpuPercent > 100 {
		t.Fatalf("cpu = %v", st.CpuPercent)
	}
	if len(st.Disks) == 0 {
		t.Fatal("no disk for home")
	}
}

// The Linux reader on fixture files.
func TestProcReaderFixture(t *testing.T) {
	p := procFixture()
	if p == nil {
		t.Skip("linux only")
	}
	c := p.counters()
	if !c.cpuOK || !c.netOK || c.rx != 1050000 {
		t.Fatalf("counters = %+v", c)
	}
	if m := p.memory(); !m.ok {
		t.Fatal("memory")
	}
}

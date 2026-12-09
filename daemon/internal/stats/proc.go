package stats

import (
	"bufio"
	"bytes"
	"runtime"
	"strconv"
	"strings"
)

// The /proc parsers are OS-independent so their fixture tests run
// everywhere; only stats_linux.go reads the files.

func cpuCount() int { return runtime.NumCPU() }

// parseProcStat reads the aggregate "cpu" line of /proc/stat: busy is
// everything but idle and iowait; guest time is already in user and nice.
func parseProcStat(b []byte) (busy, total uint64, ok bool) {
	for line := range bytes.SplitSeq(b, []byte("\n")) {
		f := strings.Fields(string(line))
		if len(f) < 5 || f[0] != "cpu" {
			continue
		}
		var v [10]uint64
		for i := 1; i < len(f) && i <= 10; i++ {
			v[i-1], _ = strconv.ParseUint(f[i], 10, 64)
		}
		// user nice system idle iowait irq softirq steal guest guest_nice
		total = v[0] + v[1] + v[2] + v[3] + v[4] + v[5] + v[6] + v[7]
		return total - v[3] - v[4], total, true
	}
	return 0, 0, false
}

// parseLoadavg reads the first three fields of /proc/loadavg.
func parseLoadavg(b []byte) ([]float64, bool) {
	f := strings.Fields(string(b))
	if len(f) < 3 {
		return nil, false
	}
	out := make([]float64, 3)
	for i := range out {
		v, err := strconv.ParseFloat(f[i], 64)
		if err != nil {
			return nil, false
		}
		out[i] = v
	}
	return out, true
}

// parseMeminfo reads /proc/meminfo: used is MemTotal - MemAvailable (what
// `free` calls used, without reclaimable cache).
func parseMeminfo(b []byte) memory {
	kb := map[string]uint64{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), ":")
		if !ok {
			continue
		}
		f := strings.Fields(v)
		if len(f) == 0 {
			continue
		}
		n, err := strconv.ParseUint(f[0], 10, 64)
		if err == nil {
			kb[k] = n
		}
	}
	var m memory
	if total, ok := kb["MemTotal"]; ok {
		avail, ok := kb["MemAvailable"]
		if !ok { // kernels before 3.14
			avail = kb["MemFree"] + kb["Buffers"] + kb["Cached"]
		}
		m.total, m.used, m.ok = total<<10, (total-min(avail, total))<<10, true
	}
	if total, ok := kb["SwapTotal"]; ok {
		m.swapTotal, m.swapUsed, m.swapOK = total<<10, (total-min(kb["SwapFree"], total))<<10, true
	}
	return m
}

// parseNetDev sums received and sent bytes of /proc/net/dev over every
// interface but loopback.
func parseNetDev(b []byte) (rx, tx uint64, ok bool) {
	for line := range bytes.SplitSeq(b, []byte("\n")) {
		name, rest, found := strings.Cut(string(line), ":")
		if !found {
			continue
		}
		name = strings.TrimSpace(name)
		f := strings.Fields(rest)
		if name == "lo" || len(f) < 9 {
			continue
		}
		r, err1 := strconv.ParseUint(f[0], 10, 64)
		t, err2 := strconv.ParseUint(f[8], 10, 64)
		if err1 != nil || err2 != nil {
			continue
		}
		rx, tx, ok = rx+r, tx+t, true
	}
	return rx, tx, ok
}

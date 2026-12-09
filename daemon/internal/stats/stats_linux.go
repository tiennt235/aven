package stats

import (
	"os"
	"path/filepath"
	"time"
)

// procReader reads /proc under root ("/" normally; a fixture in tests).
type procReader struct{ root string }

func osReader() reader { return procReader{root: "/"} }

func (p procReader) read(name string) []byte {
	b, _ := os.ReadFile(filepath.Join(p.root, "proc", name))
	return b
}

func (p procReader) counters() counters {
	c := counters{at: time.Now()}
	c.cpuBusy, c.cpuTotal, c.cpuOK = parseProcStat(p.read("stat"))
	c.rx, c.tx, c.netOK = parseNetDev(p.read("net/dev"))
	return c
}

func (p procReader) load() ([]float64, bool) { return parseLoadavg(p.read("loadavg")) }

func (p procReader) memory() memory { return parseMeminfo(p.read("meminfo")) }

func (procReader) disk(path string) (uint64, uint64, string, error) { return statfsDisk(path) }

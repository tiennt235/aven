//go:build !linux && !darwin && !windows

package stats

import "time"

// Other systems: disk only.
type otherReader struct{}

func osReader() reader { return otherReader{} }

func (otherReader) counters() counters                               { return counters{at: time.Now()} }
func (otherReader) load() ([]float64, bool)                          { return nil, false }
func (otherReader) memory() memory                                   { return memory{} }
func (otherReader) disk(path string) (uint64, uint64, string, error) { return statfsDisk(path) }

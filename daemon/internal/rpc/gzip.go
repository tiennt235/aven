package rpc

import (
	"bytes"
	"compress/gzip"
	"sync"
)

// gzipMinBytes: smaller messages (keystroke echoes, most events) go as
// they are; they fit in one packet either way.
const gzipMinBytes = 1024

var gzipWriters = sync.Pool{New: func() any {
	w, _ := gzip.NewWriterLevel(nil, gzip.BestSpeed)
	return w
}}

// gzipMessage returns b gzipped, or b itself when it is small or does not
// shrink (images, archives).
func gzipMessage(b []byte) []byte {
	if len(b) < gzipMinBytes {
		return b
	}
	var buf bytes.Buffer
	w := gzipWriters.Get().(*gzip.Writer)
	defer gzipWriters.Put(w)
	w.Reset(&buf)
	if _, err := w.Write(b); err != nil {
		return b
	}
	if err := w.Close(); err != nil || buf.Len() >= len(b) {
		return b
	}
	return buf.Bytes()
}

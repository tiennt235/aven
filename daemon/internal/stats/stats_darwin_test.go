package stats

import "testing"

// The macOS CI runner has a network interface besides loopback, so the
// routing socket must report bytes for it.
func TestIfBytesDarwin(t *testing.T) {
	rx, tx, ok := ifBytes()
	if !ok || rx+tx == 0 {
		t.Fatalf("ifBytes: rx %d tx %d ok %v", rx, tx, ok)
	}
}

//go:build unix

package files

import (
	"syscall"
	"testing"
)

// syscallUmask sets the process umask for the test and restores it.
func syscallUmask(t *testing.T, mask int) {
	old := syscall.Umask(mask)
	t.Cleanup(func() { syscall.Umask(old) })
}

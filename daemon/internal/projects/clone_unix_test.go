//go:build !windows

package projects

import (
	"syscall"
	"testing"
	"time"
)

// A helper that left git's process group keeps git's stderr open after
// the group is killed; the cancel must still end promptly.
func TestCloneCancelWithEscapedHelper(t *testing.T) {
	// set -m: the background job gets its own process group.
	marker := fakeGit(t, `set -m; sleep 30 & echo $! > "$marker"; set +m`)
	cc := newCloneClient(t)
	id, dest, helper := startCancellableClone(t, cc, marker)
	t.Cleanup(func() { _ = syscall.Kill(helper, syscall.SIGKILL) })
	start := time.Now()
	cancelClone(t, cc, id, dest)
	if d := time.Since(start); d > cloneWaitDelay+5*time.Second {
		t.Fatalf("cancel took %v", d)
	}
}

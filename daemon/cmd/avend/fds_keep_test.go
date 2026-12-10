//go:build !windows

package main

import (
	"os"
	"os/exec"
	"testing"

	"golang.org/x/sys/unix"
)

// closeInheritedFDs keeps only hand-off descriptors that are open without
// FD_CLOEXEC, and makes them close-on-exec. Runs in a child process: it
// closes descriptors.
func TestCloseInheritedFDsValidatesKept(t *testing.T) {
	if os.Getenv("AVEN_TEST_FDS_CHILD") == "1" {
		// fd 3: inherited without FD_CLOEXEC (ExtraFiles), as a hand-off
		// leaves it. own: opened here, close-on-exec (a runtime fd a
		// tampered state could name). 900: not open.
		own, err := os.Open(os.DevNull)
		if err != nil {
			t.Fatal(err)
		}
		ownFD := int(own.Fd())
		kept := closeInheritedFDs([]int{3, ownFD, 900})
		if !kept[3] || kept[ownFD] || kept[900] || len(kept) != 1 {
			t.Fatalf("kept %v (own %d)", kept, ownFD)
		}
		flags, err := unix.FcntlInt(3, unix.F_GETFD, 0)
		if err != nil || flags&unix.FD_CLOEXEC == 0 {
			t.Fatalf("fd 3: flags %d, %v", flags, err)
		}
		if _, err := unix.FcntlInt(uintptr(ownFD), unix.F_GETFD, 0); err != nil {
			t.Fatalf("closed a close-on-exec descriptor: %v", err)
		}
		return
	}
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	defer r.Close()
	defer w.Close()
	cmd := exec.Command(os.Args[0], "-test.run=^TestCloseInheritedFDsValidatesKept$", "-test.v")
	cmd.Env = append(os.Environ(), "AVEN_TEST_FDS_CHILD=1")
	cmd.ExtraFiles = []*os.File{r}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}

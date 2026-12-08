package main

import (
	"fmt"
	"os"
	"path/filepath"
)

// socketHeld reports whether any process holds the socket with inode ino,
// found in /proc/*/fd. Unlike binding the port again, it is not fooled by
// another test that took the same port after we released it.
func socketHeld(ino uint64, _ string) bool {
	want := fmt.Sprintf("socket:[%d]", ino)
	fds, _ := filepath.Glob("/proc/[0-9]*/fd/*")
	for _, fd := range fds {
		if l, err := os.Readlink(fd); err == nil && l == want {
			return true
		}
	}
	return false
}

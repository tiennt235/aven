//go:build !windows && !linux

package main

import "net"

// socketHeld reports whether the listener's port is still bound, by
// binding it again (there is no /proc to look the socket up in).
func socketHeld(_ uint64, addr string) bool {
	l, err := net.Listen("tcp", addr)
	if err != nil {
		return true
	}
	l.Close()
	return false
}

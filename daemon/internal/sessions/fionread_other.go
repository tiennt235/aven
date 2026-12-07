//go:build !windows && !linux && !darwin && !dragonfly && !freebsd && !netbsd && !openbsd

package sessions

// fionread 0: Pending reports an error and run falls back to a grace period.
const fionread = 0

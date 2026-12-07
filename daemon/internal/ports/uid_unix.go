//go:build linux || darwin

package ports

import "os"

// currentUID is the uid of this daemon's user, compared with socket owners.
func currentUID() int { return os.Getuid() }

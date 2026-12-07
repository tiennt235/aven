// Package paths resolves where avend keeps its state on disk.
package paths

import (
	"os"
	"path/filepath"
)

// DataDir is $AVEN_HOME, or ~/.aven when unset.
func DataDir() (string, error) {
	if d := os.Getenv("AVEN_HOME"); d != "" {
		return d, nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".aven"), nil
}

// SocketPath is the local control socket clients connect to.
func SocketPath() (string, error) {
	d, err := DataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, "run", "avend.sock"), nil
}

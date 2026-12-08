// Package paths resolves where avend keeps its state on disk.
package paths

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/user"
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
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

// SocketPath is the local control endpoint clients connect to: a unix
// socket under DataDir, or on Windows the named pipe from PipeName.
func SocketPath() (string, error) {
	if runtime.GOOS == "windows" {
		return PipeName(), nil
	}
	d, err := DataDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, "run", "avend.sock"), nil
}

var unsafePipeChars = regexp.MustCompile(`[^A-Za-z0-9._-]`)

// PipeName is `\\.\pipe\avend-<user>`, plus "-<8 hex>" (sha256 of
// $AVEN_HOME) when AVEN_HOME is set, so separate homes get separate
// daemons. apps/desktop computes the same name; keep them in step.
func PipeName() string {
	u := os.Getenv("USERNAME")
	if u == "" {
		if cu, err := user.Current(); err == nil {
			u = cu.Username
		}
	}
	u = u[strings.LastIndexAny(u, `\/`)+1:] // DOMAIN\user → user
	name := `\\.\pipe\avend-` + unsafePipeChars.ReplaceAllString(u, "_")
	if h := os.Getenv("AVEN_HOME"); h != "" {
		sum := sha256.Sum256([]byte(h))
		name += "-" + hex.EncodeToString(sum[:4])
	}
	return name
}

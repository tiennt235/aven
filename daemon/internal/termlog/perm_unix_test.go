//go:build !windows

package termlog

import (
	"os"
	"path/filepath"
	"syscall"
	"testing"
)

func TestPermissions(t *testing.T) {
	old := syscall.Umask(0)
	defer syscall.Umask(old)
	dir := filepath.Join(t.TempDir(), "logs", "sessions")
	p := Path(dir, "ses_p")
	w, err := Open(p, 10)
	if err != nil {
		t.Fatal(err)
	}
	w.Write([]byte("0123456789\nabc\n")) // rotates: the new file too
	w.Close()
	for path, want := range map[string]os.FileMode{dir: DirMode, p: FileMode, p + ".1": FileMode} {
		st, err := os.Stat(path)
		if err != nil {
			t.Fatal(err)
		}
		if got := st.Mode().Perm(); got != want {
			t.Errorf("%s: mode %o, want %o", path, got, want)
		}
	}
}

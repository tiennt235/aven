package files

import (
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCleanPasteDir(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	write := func(name string, age time.Duration) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, now.Add(-age), now.Add(-age)); err != nil {
			t.Fatal(err)
		}
		return p
	}
	old := write("20261101-101010-abcd.png", 8*24*time.Hour)
	fresh := write("20261208-101010-ef01.png", 6*24*time.Hour)
	// A dropped file's folder: the folder's own mtime decides.
	folder := func(name string, age time.Duration) string {
		d := filepath.Join(dir, name)
		if err := os.Mkdir(d, 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(d, "notes.txt"), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(d, now.Add(-age), now.Add(-age)); err != nil {
			t.Fatal(err)
		}
		return d
	}
	oldDir := folder("20261101-101010-1234", 30*24*time.Hour)
	freshDir := folder("20261208-101010-5678", time.Hour)
	target := write("target.png", 30*24*time.Hour)
	link := filepath.Join(dir, "link.png")
	if err := os.Symlink(target, link); err != nil {
		t.Skip("no symlinks:", err)
	}

	n, err := CleanPasteDir(dir, PasteMaxAge, now)
	if err != nil || n != 3 {
		t.Fatalf("CleanPasteDir = %d, %v; want 3, nil", n, err)
	}
	for _, p := range []string{old, oldDir, target} {
		if _, err := os.Stat(p); !os.IsNotExist(err) {
			t.Errorf("%s still there: %v", p, err)
		}
	}
	if _, err := os.Lstat(link); err != nil {
		t.Errorf("symlink removed: %v", err)
	}
	for _, p := range []string{fresh, freshDir} {
		if _, err := os.Stat(p); err != nil {
			t.Errorf("%s removed: %v", p, err)
		}
	}

	if n, err := CleanPasteDir(filepath.Join(dir, "missing"), PasteMaxAge, now); n != 0 || err != nil {
		t.Errorf("missing dir: %d, %v; want 0, nil", n, err)
	}
}

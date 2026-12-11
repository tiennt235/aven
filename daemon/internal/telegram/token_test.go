package telegram

import (
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func TestFileTokensAreOwnerOnly(t *testing.T) {
	path := filepath.Join(t.TempDir(), "telegram", "token")
	s := FileTokens(path)
	if tok, err := s.Load(); err != nil || tok != "" {
		t.Fatalf("empty: %q %v", tok, err)
	}
	if err := s.Save(testToken); err != nil {
		t.Fatal(err)
	}
	if tok, _ := s.Load(); tok != testToken {
		t.Fatalf("load %q", tok)
	}
	if runtime.GOOS != "windows" {
		fi, err := os.Stat(path)
		if err != nil || fi.Mode().Perm() != 0o600 {
			t.Fatalf("mode %v %v", fi.Mode(), err)
		}
	}
	if err := s.Delete(); err != nil {
		t.Fatal(err)
	}
	if err := s.Delete(); err != nil {
		t.Fatal("second delete:", err)
	}
}

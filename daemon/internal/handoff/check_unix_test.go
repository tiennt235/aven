//go:build !windows

package handoff

import (
	"context"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/tiennt235/aven/daemon/internal/sessions"
)

type fakeInfo struct {
	fs.FileInfo
	mode fs.FileMode
	uid  uint32
}

func (f fakeInfo) Mode() fs.FileMode { return f.mode }
func (f fakeInfo) Sys() any          { return &syscall.Stat_t{Uid: f.uid} }

func TestCheckOwner(t *testing.T) {
	me := uint32(os.Getuid())
	other := me + 1
	if other == 0 {
		other++
	}
	for _, c := range []struct {
		name string
		uid  uint32
		mode fs.FileMode
		ok   bool
	}{
		{"mine", me, 0o755, true},
		{"root's (admin install)", 0, 0o755, true},
		{"another user's", other, 0o755, false},
		{"root's, group-writable", 0, 0o775, false},
		{"mine, group-writable (umask 002)", me, 0o775, true},
	} {
		if err := checkOwner(fakeInfo{mode: c.mode, uid: c.uid}); (err == nil) != c.ok {
			t.Errorf("%s: %v", c.name, err)
		}
	}
}

// What runs is a copy of the file checked, in the run dir: replacing the
// installed binary after the check changes nothing.
func TestCheckExecsAPrivateCopy(t *testing.T) {
	bin := fakeBinary(t, "v9.0.0", []int{Format})
	runDir := filepath.Join(t.TempDir(), "run")
	nb, cp, err := Check(context.Background(), bin, runDir, Self())
	if err != nil {
		t.Fatal(err)
	}
	if nb.Version != "v9.0.0" || filepath.Dir(cp) != runDir {
		t.Fatalf("build %+v, copy %s", nb, cp)
	}
	if fi, err := os.Stat(cp); err != nil || fi.Mode().Perm() != 0o700 {
		t.Fatalf("copy %v %v", fi, err)
	}
	if fi, _ := os.Stat(runDir); fi.Mode().Perm() != 0o700 {
		t.Fatalf("run dir mode %v", fi.Mode())
	}
	orig, _ := os.ReadFile(bin)
	if err := os.WriteFile(bin, []byte("#!/bin/sh\necho swapped\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	if b, _ := os.ReadFile(cp); string(b) != string(orig) {
		t.Fatalf("copy changed with the original: %q", b)
	}

	// A refused binary leaves no copy.
	if _, _, err := Check(context.Background(), fakeBinary(t, "v9.0.0", []int{Format + 100}), runDir, Self()); err == nil {
		t.Fatal("other format accepted")
	}
	if left, _ := filepath.Glob(filepath.Join(runDir, copyPattern)); len(left) != 1 {
		t.Fatalf("copies %v", left)
	}
}

// Cleanup removes copies and state files from before this run only.
func TestCleanup(t *testing.T) {
	dir := t.TempDir()
	old := time.Now().Add(-time.Hour)
	mk := func(name string, at time.Time) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(p, at, at); err != nil {
			t.Fatal(err)
		}
		return p
	}
	staleState, staleCopy := mk("handoff-1.json", old), mk("avend-exec-1", old)
	since := time.Now().Add(-time.Minute)
	fresh, other := mk("handoff-2.json", time.Now()), mk("d.sock.lock", old)
	Cleanup(dir, since)
	for _, p := range []string{staleState, staleCopy} {
		if _, err := os.Stat(p); err == nil {
			t.Errorf("%s kept", p)
		}
	}
	for _, p := range []string{fresh, other} {
		if _, err := os.Stat(p); err != nil {
			t.Errorf("%s removed", p)
		}
	}
}

func TestKeepOnly(t *testing.T) {
	st := &State{Listener: 5, Sessions: []sessions.HandoffSession{
		{PTYMaster: 6, PTYSlave: 7},
		{PTYMaster: 8, PTYSlave: 9},
		{PTYMaster: -1, PTYSlave: -1, Exited: true},
	}}
	KeepOnly(st, map[int]bool{6: true, 7: true, 9: true})
	if st.Listener != -1 || st.Sessions[0].PTYMaster != 6 || st.Sessions[0].PTYSlave != 7 ||
		st.Sessions[1].PTYMaster != -1 || st.Sessions[1].PTYSlave != 9 || st.Sessions[2].PTYMaster != -1 {
		t.Fatalf("%+v", st)
	}
	KeepOnly(nil, nil)
}

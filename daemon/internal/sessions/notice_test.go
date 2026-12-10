package sessions

import (
	"strings"
	"testing"
)

func TestNoticeGoesToOutputOnly(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "sh", "-c", "read -r line; echo got:$line")
	ch := watch(t, m, s.Id, 0)
	if err := m.Notice(s.Id, "You have 1 orchestration message."); err != nil {
		t.Fatal(err)
	}
	readUntil(t, ch, "You have 1 orchestration message.")
	// The process read nothing: it still waits for its line.
	if err := m.Write(s.Id, []byte("typed\r")); err != nil {
		t.Fatal(err)
	}
	out := readUntil(t, ch, "got:typed")
	if strings.Contains(string(out), "got:You") {
		t.Fatalf("the process read the notice: %q", out)
	}
	waitExit(t, m, s.Id)
	if err := m.Notice(s.Id, "late"); err == nil {
		t.Fatal("notice into an exited session accepted")
	}
	if err := m.Notice("ses_missing", "x"); err == nil {
		t.Fatal("notice into a missing session accepted")
	}
}

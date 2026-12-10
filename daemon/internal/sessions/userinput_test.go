package sessions

import (
	"testing"
	"time"
)

func TestUserInputTracksDrafts(t *testing.T) {
	m, _ := newManager(t, nil)
	s := create(t, m, "sh", "-c", "cat >/dev/null")
	at, draft, err := m.UserInput(s.Id)
	if err != nil || !at.IsZero() || draft {
		t.Fatalf("fresh: %v %v %v", at, draft, err)
	}
	// Typing for the user (Write) is not the user typing.
	if err := m.Write(s.Id, []byte("notice\r")); err != nil {
		t.Fatal(err)
	}
	if at, _, _ := m.UserInput(s.Id); !at.IsZero() {
		t.Fatal("Write counted as user input")
	}
	// Focus reports and arrows alone are not typing.
	if err := m.WriteUser(s.Id, []byte("\x1b[I\x1b[A\x1bOB")); err != nil {
		t.Fatal(err)
	}
	if at, _, _ := m.UserInput(s.Id); !at.IsZero() {
		t.Fatal("escape sequences counted as typing")
	}
	for _, c := range []struct {
		in    string
		draft bool
	}{
		{"half a comm", true},
		{"and\r", false},
		{"x", true},
		{"\x03", false},
		{"y\x15", false},
		{"z\x7f", true}, // backspace may or may not empty the line: a draft still
	} {
		before := time.Now()
		if err := m.WriteUser(s.Id, []byte(c.in)); err != nil {
			t.Fatal(err)
		}
		at, draft, _ := m.UserInput(s.Id)
		if at.Before(before) || draft != c.draft {
			t.Errorf("after %q: at %v draft %v, want %v", c.in, at, draft, c.draft)
		}
	}
	if _, _, err := m.UserInput("ses_missing"); err == nil {
		t.Fatal("missing session")
	}
}

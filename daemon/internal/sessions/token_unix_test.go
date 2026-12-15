//go:build !windows

package sessions

import (
	"encoding/json"
	"errors"
	"regexp"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
)

var tokenLine = regexp.MustCompile(`token=([A-Za-z0-9_-]+)\r?\n`)

// tokenSession starts a shell that prints its AVEN_SESSION_TOKEN and then
// echoes input back, and returns the session and the token it saw.
func tokenSession(t *testing.T, m *Manager) (*avenv1.Session, string) {
	t.Helper()
	s := create(t, m, "sh", "-c", `echo "token=$AVEN_SESSION_TOKEN"; exec cat`)
	out := readUntil(t, watch(t, m, s.Id, 0), "\n")
	mt := tokenLine.FindSubmatch(out)
	if mt == nil {
		t.Fatalf("no token in %q", out)
	}
	return s, string(mt[1])
}

func TestSessionTokenInEnvAuthenticates(t *testing.T) {
	m, _ := newManager(t, nil)
	s, token := tokenSession(t, m)
	other, otherToken := tokenSession(t, m)
	if len(token) < 40 || token == otherToken {
		t.Fatalf("tokens %q and %q", token, otherToken)
	}
	if legacy, err := m.Authenticate(s.Id, token); err != nil || legacy {
		t.Fatalf("own token: legacy %v, %v", legacy, err)
	}
	for name, tok := range map[string]string{"none": "", "another terminal's": otherToken, "wrong": token + "x"} {
		if _, err := m.Authenticate(s.Id, tok); !errors.Is(err, ErrBadToken) {
			t.Errorf("%s token: %v", name, err)
		}
	}
	if _, err := m.Authenticate("ses_missing", token); err == nil {
		t.Fatal("a missing session authenticated")
	}
	// Never in what clients see.
	got, _ := m.Get(other.Id)
	if b, _ := json.Marshal(got); regexp.MustCompile(regexp.QuoteMeta(otherToken)).Match(b) {
		t.Fatal("the token is in the session snapshot")
	}
}

// A hand-off carries the token, so agents in terminals that survive an
// upgrade keep their identity; a session from a daemon before tokens is
// legacy: only an empty token passes.
func TestHandoffKeepsSessionToken(t *testing.T) {
	m, _ := newManager(t, nil)
	s, token := tokenSession(t, m)
	state, err := m.Freeze(5 * time.Second)
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	m.Detach()
	m.Close()
	var back []HandoffSession
	if err := json.Unmarshal(b, &back); err != nil {
		t.Fatal(err)
	}
	// What a daemon before tokens wrote: no token field.
	old := back[0]
	old.Token = ""
	old.Info = mustProto(t, &avenv1.Session{Id: "ses_old", Title: "old", State: avenv1.SessionState_SESSION_STATE_EXITED})
	old.Exited, old.PTYMaster, old.PTYSlave = true, -1, -1

	m2 := New(events.New(), nil)
	t.Cleanup(m2.Close)
	if lost := m2.Adopt(append(back, old)); len(lost) != 0 {
		t.Fatalf("lost %v", lost)
	}
	if legacy, err := m2.Authenticate(s.Id, token); err != nil || legacy {
		t.Fatalf("token after hand-off: legacy %v, %v", legacy, err)
	}
	if _, err := m2.Authenticate(s.Id, ""); !errors.Is(err, ErrBadToken) {
		t.Fatalf("no token after hand-off: %v", err)
	}
	if legacy, err := m2.Authenticate("ses_old", ""); err != nil || !legacy {
		t.Fatalf("legacy session: legacy %v, %v", legacy, err)
	}
	if _, err := m2.Authenticate("ses_old", token); !errors.Is(err, ErrBadToken) {
		t.Fatalf("a token for a legacy session: %v", err)
	}
	if err := m2.Kill(s.Id); err != nil {
		t.Fatal(err)
	}
	waitExit(t, m2, s.Id)
}

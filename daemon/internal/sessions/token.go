package sessions

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"

	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Session tokens. Every terminal gets AVEN_SESSION_TOKEN, a random value
// only the daemon (in memory, and in a hand-off state file) and the
// terminal's environment know. The `aven` CLI sends it with
// AVEN_SESSION_ID, so the daemon can tell a command from that terminal
// from a process that only set AVEN_SESSION_ID or AVEN_AGENT_ID to claim
// it (orchestration's resolveCaller). Any process of the same user can
// still read another process's environment (/proc/<pid>/environ, ps e on
// macOS): tokens scope agents to their own terminal against mistakes and
// prompt injection, they do not sandbox a hostile local process.

// tokenBytes of randomness per token (256 bits).
const tokenBytes = 32

func newToken() (string, error) {
	b := make([]byte, tokenBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// ErrBadToken: the token is not the session's.
var ErrBadToken = rpc.PermissionDenied("AVEN_SESSION_TOKEN does not match the terminal")

// Authenticate checks that token is the AVEN_SESSION_TOKEN of session id.
// legacy reports a session that has no token: one handed over from a
// daemon that issued none, whose environment cannot be given one. Only an
// empty token passes for it. A session that is gone is not found.
func (m *Manager) Authenticate(id, token string) (legacy bool, err error) {
	s, err := m.get(id)
	if err != nil {
		return false, err
	}
	s.mu.Lock()
	want := s.token
	s.mu.Unlock()
	if want == "" {
		if token != "" {
			return true, ErrBadToken
		}
		return true, nil
	}
	if subtle.ConstantTimeCompare([]byte(token), []byte(want)) != 1 {
		return false, ErrBadToken
	}
	return false, nil
}

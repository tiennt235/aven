package sessions

import (
	"bytes"
	"context"
	"errors"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
)

// Helpers shared by the unix (sessions_test.go) and Windows
// (sessions_windows_test.go) tests.

type fakeLocator map[string]string

func (f fakeLocator) WorktreePath(_ context.Context, id string) (string, error) {
	if p, ok := f[id]; ok {
		return p, nil
	}
	return "", errors.New("not found")
}

func newManager(t *testing.T, loc Locator) (*Manager, *events.Bus) {
	t.Helper()
	bus := events.New()
	m := New(bus, loc)
	t.Cleanup(m.Close)
	return m, bus
}

func create(t *testing.T, m *Manager, argv ...string) *avenv1.Session {
	t.Helper()
	s, err := m.Create(context.Background(), CreateOptions{Argv: argv, Cwd: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func watch(t *testing.T, m *Manager, id string, after uint64) <-chan Output {
	t.Helper()
	ch, err := m.Watch(context.Background(), id, after)
	if err != nil {
		t.Fatal(err)
	}
	return ch
}

// drain reads ch until it closes and returns every Output.
func drain(t *testing.T, ch <-chan Output) []Output {
	t.Helper()
	var outs []Output
	timeout := time.After(20 * time.Second)
	for {
		select {
		case o, ok := <-ch:
			if !ok {
				return outs
			}
			outs = append(outs, o)
		case <-timeout:
			t.Fatal("timed out waiting for the watch channel to close")
		}
	}
}

// readUntil reads ch until the output so far contains want.
func readUntil(t *testing.T, ch <-chan Output, want string) []byte {
	t.Helper()
	var buf []byte
	timeout := time.After(10 * time.Second)
	for !bytes.Contains(buf, []byte(want)) {
		select {
		case o, ok := <-ch:
			if !ok {
				t.Fatalf("channel closed before %q; got %q", want, buf)
			}
			buf = append(buf, o.Data...)
		case <-timeout:
			t.Fatalf("timed out waiting for %q; got %q", want, buf)
		}
	}
	return buf
}

// waitExit polls until the session has exited. Unlike draining a watcher,
// it cannot be outpaced by the PTY reader.
func waitExit(t *testing.T, m *Manager, id string) {
	t.Helper()
	for i := 0; i < 2000; i++ {
		if s, err := m.Get(id); err == nil && s.State == avenv1.SessionState_SESSION_STATE_EXITED {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("session did not exit")
}

func data(outs []Output) []byte {
	var b []byte
	for _, o := range outs {
		b = append(b, o.Data...)
	}
	return b
}

// exit returns the final Output, failing if the stream did not end with one.
func exit(t *testing.T, outs []Output) Output {
	t.Helper()
	if len(outs) == 0 || !outs[len(outs)-1].Exited {
		t.Fatalf("stream did not end with an exit: %+v", outs)
	}
	for _, o := range outs[:len(outs)-1] {
		if o.Exited {
			t.Fatal("exit before the last output")
		}
	}
	return outs[len(outs)-1]
}

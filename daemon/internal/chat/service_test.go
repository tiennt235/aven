package chat

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// A transcript stays read after its last watch, so showing the chat again
// reads only what was added; unused readers go by age and by number.
func TestReadersAreKept(t *testing.T) {
	s := New(nil, nil, events.New(), Options{})
	r := s.acquire(kindClaude, "/a")
	s.release("/a")
	if s.acquire(kindClaude, "/a") != r {
		t.Fatal("the transcript is read again after its last watch ended")
	}
	for i := range maxIdleReaders + 3 {
		p := fmt.Sprintf("/idle%d", i)
		s.acquire(kindClaude, p)
		s.release(p)
	}
	if n := len(s.readers); n != maxIdleReaders+1 {
		t.Fatalf("%d readers kept, want %d unused and the one in use", n, maxIdleReaders)
	}
	if s.readers["/a"] == nil || s.readers["/idle0"] != nil || s.readers[fmt.Sprintf("/idle%d", maxIdleReaders+2)] == nil {
		t.Fatal("not the longest unused went")
	}
	s.opts.ReaderIdle = time.Nanosecond
	time.Sleep(time.Millisecond)
	s.release("/a")
	if len(s.readers) > 1 {
		t.Fatalf("%d readers kept past their time", len(s.readers))
	}
}

// racingAgents answers Get with the agent as it was, and has it change
// right then: the event comes before the caller does anything more.
type racingAgents struct {
	bus     *events.Bus
	a       *avenv1.Agent
	changes []string // transcript paths, one per Get
}

func (r *racingAgents) Get(context.Context, string) (*avenv1.Agent, error) {
	old := proto.Clone(r.a).(*avenv1.Agent)
	if len(r.changes) > 0 {
		r.a.TranscriptPath, r.changes = r.changes[0], r.changes[1:]
		r.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentUpserted{AgentUpserted: proto.Clone(r.a).(*avenv1.Agent)}})
	}
	return old, nil
}

// A new transcript named while the watch starts, or while it catches up
// after falling behind the bus, is followed.
func TestWatchMissesNoTranscriptChange(t *testing.T) {
	dir := t.TempDir()
	path := func(name string) string {
		p := filepath.Join(dir, name)
		if err := os.WriteFile(p, []byte(`{"type":"user","message":{"role":"user","content":"`+name+`"}}`+"\n"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	bus := events.New()
	ag := &racingAgents{bus: bus, a: &avenv1.Agent{Id: "a", Kind: kindClaude, TranscriptPath: path("first")}, changes: []string{path("second"), path("third")}}
	s := New(ag, nil, bus, Options{Poll: 10 * time.Millisecond})
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	seen := ""
	_ = s.Watch(ctx, "a", 0, func(c *avenv1.AgentChat) error {
		if len(c.Messages) == 0 {
			return nil
		}
		switch seen = c.Messages[0].Text; seen {
		case "second":
			// More events than the bus holds for one subscriber.
			for range 300 {
				bus.Publish(&avenv1.Event{})
			}
		case "third":
			cancel()
		}
		return nil
	})
	if seen != "third" {
		t.Fatalf("the chat stayed on the %s transcript", seen)
	}
}

type draftTerms struct {
	Terminals
	at      time.Time
	screen  string
	cleared bool
}

func (d *draftTerms) UserInput(string) (time.Time, bool, error) { return d.at, !d.cleared, nil }
func (d *draftTerms) Screen(string, int) (sessions.Screen, error) {
	return sessions.Screen{Text: d.screen}, nil
}
func (d *draftTerms) ClearDraft(string) { d.cleared = true }

// Text typed in the terminal and deleted there is no draft any more.
func TestDeletedDraft(t *testing.T) {
	const rule = "\n────\n"
	for _, c := range []struct {
		name, screen string
		typed        time.Duration // ago
		status       avenv1.AgentStatus
		gone         bool
	}{
		{"deleted", "● ok" + rule + "❯ " + rule + "  auto mode on", time.Minute, avenv1.AgentStatus_AGENT_STATUS_IDLE, true},
		{"still there", "● ok" + rule + "❯ half a" + rule, time.Minute, avenv1.AgentStatus_AGENT_STATUS_IDLE, false},
		{"more lines", "● ok" + rule + "❯ \n  half a" + rule, time.Minute, avenv1.AgentStatus_AGENT_STATUS_IDLE, false},
		{"just typed, not drawn", "● ok" + rule + "❯ " + rule, 0, avenv1.AgentStatus_AGENT_STATUS_IDLE, false},
		{"no input line", "loading", time.Minute, avenv1.AgentStatus_AGENT_STATUS_IDLE, false},
		{"a prompt", rule + "❯ " + rule, time.Minute, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, false},
	} {
		terms := &draftTerms{at: time.Now().Add(-c.typed), screen: c.screen}
		w := &watch{s: New(nil, terms, events.New(), Options{ScreenEvery: 20 * time.Millisecond}), a: &avenv1.Agent{Id: "a", Kind: kindClaude, SessionId: "s", Status: c.status}}
		if c.typed == 0 {
			w.s.opts.ScreenEvery = time.Minute
		}
		if !w.stateNow(context.Background()).Draft {
			t.Errorf("%s: gone after one look", c.name)
		}
		for range 3 {
			time.Sleep(25 * time.Millisecond)
			w.stateNow(context.Background())
		}
		if terms.cleared != c.gone || w.stateNow(context.Background()).Draft == c.gone {
			t.Errorf("%s: cleared %v, want %v", c.name, terms.cleared, c.gone)
		}
	}
}

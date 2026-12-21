package chat

import (
	"context"
	"os"
	"regexp"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

type oneAgent struct{ a *avenv1.Agent }

func (o oneAgent) Get(context.Context, string) (*avenv1.Agent, error) { return o.a, nil }

// TestRealClaudePanels drives the installed Claude Code: each read-only
// panel copied at 120x40 and 100x30, then an open panel closed before
// typing. Run by hand (it starts claude in a folder it trusts already;
// no model request is made):
//
//	AVEN_REAL_CLAUDE_DIR=/path/to/trusted/dir go test ./internal/chat -run TestRealClaudePanels -v
func TestRealClaudePanels(t *testing.T) {
	dir := os.Getenv("AVEN_REAL_CLAUDE_DIR")
	if dir == "" {
		t.Skip("AVEN_REAL_CLAUDE_DIR not set")
	}
	ctx := context.Background()
	terms := sessions.New(events.New(), nil)
	defer terms.Close()
	sess, err := terms.Create(ctx, sessions.CreateOptions{Cwd: dir, Argv: []string{"claude"}, Cols: 120, Rows: 40})
	if err != nil {
		t.Fatal(err)
	}
	sid := sess.GetId()
	prompt := func() bool {
		sc, err := terms.Screen(sid, 0)
		if err != nil {
			return false
		}
		lines := strings.Split(sc.Text, "\n")
		for i := range lines {
			if isPrompt(lines, i) {
				return !panelOpen(sc.Text)
			}
		}
		return false
	}
	for deadline := time.Now().Add(30 * time.Second); !prompt(); time.Sleep(200 * time.Millisecond) {
		if time.Now().After(deadline) {
			sc, _ := terms.Screen(sid, 0)
			t.Fatalf("no prompt:\n%s", sc.Text)
		}
	}
	a := &avenv1.Agent{Id: "agt_real", Kind: kindClaude, SessionId: sid, Status: avenv1.AgentStatus_AGENT_STATUS_IDLE}
	s := New(oneAgent{a}, terms, events.New(), Options{})
	for _, size := range [][2]uint16{{120, 40}, {100, 30}} {
		if err := terms.Resize(sid, size[0], size[1]); err != nil {
			t.Fatal(err)
		}
		time.Sleep(time.Second)
		for _, cmd := range []string{"/usage", "/cost", "/status", "/stats", "/help"} {
			p, err := s.RunPanel(ctx, a.Id, cmd)
			if err != nil {
				t.Fatalf("%dx%d %s: %v", size[0], size[1], cmd, err)
			}
			t.Logf("%dx%d %s cut=%v\n%s", size[0], size[1], cmd, p.Cut, p.Text)
			if p.Text == "" || strings.Contains(p.Text, "esc to close") || strings.Contains(p.Text, "Loading") {
				t.Errorf("%s: text %q", cmd, p.Text)
			}
			if !prompt() {
				sc, _ := terms.Screen(sid, 0)
				t.Fatalf("%s: the prompt is not back:\n%s", cmd, sc.Text)
			}
		}
	}
	// An open panel is closed before typing: the text lands in the input line.
	if err := terms.SubmitUser(sid, []byte("/status")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(2 * time.Second)
	if sc, _ := terms.Screen(sid, 0); !panelOpen(sc.Text) {
		t.Fatalf("/status did not open:\n%s", sc.Text)
	}
	if err := s.closePanel(ctx, a, sid); err != nil {
		t.Fatal(err)
	}
	if err := terms.WriteUser(sid, []byte("typed after the panel")); err != nil {
		t.Fatal(err)
	}
	time.Sleep(time.Second)
	sc, _ := terms.Screen(sid, 0)
	if !regexp.MustCompile(`❯[\s\x{a0}]+typed after the panel`).MatchString(sc.Text) {
		t.Fatalf("the text is not in the input line:\n%s", sc.Text)
	}
	_ = terms.WriteUser(sid, []byte{0x15}) // Ctrl-U
}

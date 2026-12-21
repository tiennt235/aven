package rpc_test

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/chat"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// panelScreen is a screen Claude Code 2.1.353 drew (chat/testdata/panels).
func panelScreen(t *testing.T, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "chat", "testdata", "panels", name+".txt"))
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

const (
	keyEsc      = "\x1b"
	keyPageDown = "\x1b[6~"
)

func panelService(t *testing.T, terms *chatTerms, agents ...*avenv1.Agent) (*rpc.TestClient, *events.Bus) {
	t.Helper()
	bus := events.New()
	ag := &chatAgents{m: map[string]*avenv1.Agent{}}
	for _, a := range agents {
		ag.m[a.Id] = a
	}
	srv := rpc.NewTestServer(t)
	chat.New(ag, terms, bus, chat.Options{Poll: 20 * time.Millisecond, ModeStep: 5 * time.Millisecond}).Register(srv)
	return rpc.StartDeviceTest(t, srv, rpc.Origin{Remote: true, DeviceID: "dev_1", Address: "100.64.0.2"}), bus
}

func idleClaude(id string) *avenv1.Agent {
	return &avenv1.Agent{Id: id, Kind: "claude-code", SessionId: "ses_" + id, Status: avenv1.AgentStatus_AGENT_STATUS_IDLE}
}

func runPanel(c *rpc.TestClient, agent, command string) *avenv1.ServerFrame {
	return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RunAgentChatPanel{RunAgentChatPanel: &avenv1.RunAgentChatPanelRequest{AgentId: agent, Command: command}}})
}

// run_agent_chat_panel types the command, waits for its panel, pages down
// through one taller than the terminal (the screens of /usage at 100x30),
// presses Esc and answers the panel's text; watch_agent_chat then carries
// it, on a new stream too (a reopened tab).
func TestRunAgentChatPanel(t *testing.T) {
	pages := []string{"usage-100x30", "usage-100x30-pgdn1", "usage-100x30-pgdn2", "usage-100x30-pgdn3"}
	at := 0
	terms := &chatTerms{screen: panelScreen(t, "idle-120x40")}
	terms.onSubmit = func(text string) string {
		at = 0
		return panelScreen(t, pages[0])
	}
	terms.onWrite = func(data string) string {
		switch data {
		case keyPageDown:
			at = min(at+1, len(pages)-1)
			return panelScreen(t, pages[at])
		case keyEsc:
			return panelScreen(t, "idle-120x40")
		}
		return terms.screen
	}
	c, _ := panelService(t, terms, idleClaude("agt_1"))

	r := runPanel(c, "agt_1", "/usage")
	p := r.GetChatPanel()
	if p == nil {
		t.Fatalf("run_agent_chat_panel: %v", r)
	}
	if got := strings.Join(terms.took(), " | "); got != "submit:/usage | write:"+keyPageDown+" | write:"+keyPageDown+" | write:"+keyEsc {
		t.Fatalf("typed %q", got)
	}
	if p.Command != "/usage" || p.Cut || p.AtUnixMs == 0 {
		t.Fatalf("panel: %v", p)
	}
	if !strings.HasPrefix(p.Text, "Settings  Status   Config   Usage   Stats\n") || strings.Count(p.Text, "68%  Start fresh") != 1 || !strings.Contains(p.Text, "Usage by model:") || strings.Contains(p.Text, "esc to close") {
		t.Fatalf("text:\n%s", p.Text)
	}
	if !strings.Contains(p.Text, "████████████████████   ┃                           40% used") {
		t.Fatalf("the bar lost its alignment:\n%s", p.Text)
	}

	w := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
	if got := nextChat(t, c, w).Panels; len(got) != 1 || got[0].Text != p.Text {
		t.Fatalf("first frame's panels: %v", got)
	}
	// A second copy reaches the open stream.
	if r := runPanel(c, "agt_1", "usage"); r.GetError() != nil {
		t.Fatal(r.GetError())
	}
	for {
		if f := nextChat(t, c, w); len(f.Panels) > 0 {
			if len(f.Panels) != 2 {
				t.Fatalf("panels after the second: %d", len(f.Panels))
			}
			break
		}
	}
	c.Cancel(w)
}

// A panel that is still loading is waited for (/stats reads history
// first); one that shows its hints at once needs no paging.
func TestRunAgentChatPanelWaitsForLoading(t *testing.T) {
	reads := 0
	open := false
	terms := &chatTerms{screen: panelScreen(t, "idle-120x40")}
	terms.onSubmit = func(string) string { open = true; return "" }
	terms.onWrite = func(data string) string {
		if data == keyEsc {
			open = false
		}
		return ""
	}
	terms.onRead = func() string {
		if !open {
			return panelScreen(t, "idle-120x40")
		}
		if reads++; reads < 4 {
			return panelScreen(t, "stats-loading-120x40")
		}
		return panelScreen(t, "stats-120x40")
	}
	c, _ := panelService(t, terms, idleClaude("agt_1"))
	p := runPanel(c, "agt_1", "/stats").GetChatPanel()
	if p == nil || strings.Contains(p.Text, "Loading") || !strings.Contains(p.Text, "Favorite model: Opus 5.5") || p.Cut {
		t.Fatalf("panel: %v", p)
	}
	if got := strings.Join(terms.took(), " | "); got != "submit:/stats | write:"+keyEsc {
		t.Fatalf("typed %q", got)
	}
}

// Refused: a command that is not a read-only panel (/config waits for
// choices), Codex, an agent that works or asks, unsent text in the
// terminal, and a panel that never shows.
func TestRunAgentChatPanelRefusals(t *testing.T) {
	terms := &chatTerms{screen: panelScreen(t, "idle-120x40")}
	working := idleClaude("agt_w")
	working.Status = avenv1.AgentStatus_AGENT_STATUS_WORKING
	asking := idleClaude("agt_a")
	asking.Status = avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
	codex := &avenv1.Agent{Id: "agt_cx", Kind: "codex", SessionId: "ses_cx", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE}
	c, _ := panelService(t, terms, idleClaude("agt_1"), working, asking, codex)
	code := func(r *avenv1.ServerFrame) avenv1.ErrorCode { return r.GetError().GetCode() }
	if got := code(runPanel(c, "agt_1", "/config")); got != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Errorf("/config: %v", got)
	}
	if got := code(runPanel(c, "agt_cx", "/status")); got != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Errorf("codex: %v", got)
	}
	for _, a := range []string{"agt_w", "agt_a"} {
		if got := code(runPanel(c, a, "/usage")); got != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
			t.Errorf("%s: %v", a, got)
		}
	}
	if typed := terms.took(); len(typed) != 0 {
		t.Fatalf("refused calls typed %v", typed)
	}
	terms.draft = true
	if got := code(runPanel(c, "agt_1", "/usage")); got != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Errorf("draft: %v", got)
	}
	terms.draft = false
	// Typed, but nothing opens.
	r := runPanel(c, "agt_1", "/usage")
	if code(r) != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || !strings.Contains(r.GetError().GetMessage(), "did not open a panel") {
		t.Errorf("no panel: %v", r)
	}
}

// send_agent_chat never types into an open panel: it presses Esc and
// waits for the prompt first, and refuses when the panel stays (instead
// of losing the message). The trust menu and a permission prompt are
// prompts the chat answers: no Esc for them.
func TestSendClosesPanel(t *testing.T) {
	terms := &chatTerms{screen: panelScreen(t, "status-120x40")}
	closes := true
	terms.onWrite = func(data string) string {
		if data == keyEsc && closes {
			return panelScreen(t, "idle-120x40")
		}
		return terms.screen
	}
	asking := idleClaude("agt_a")
	asking.Status = avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
	c, _ := panelService(t, terms, idleClaude("agt_1"), asking)
	send := func(agent, text string) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SendAgentChat{SendAgentChat: &avenv1.SendAgentChatRequest{AgentId: agent, Text: text}}})
	}
	if r := send("agt_1", "hello"); r.GetError() != nil {
		t.Fatal(r.GetError())
	}
	if got := strings.Join(terms.took(), " | "); got != "write:"+keyEsc+" | submit:hello" {
		t.Fatalf("typed %q", got)
	}

	// A panel that stays open (Esc twice, then a refusal; nothing typed).
	terms.screen, closes = panelScreen(t, "stats-100x30"), false
	r := send("agt_1", "hello")
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || !strings.Contains(r.GetError().GetMessage(), "a panel is open in the terminal") {
		t.Fatalf("stuck panel: %v", r)
	}
	if got := strings.Join(terms.took(), " | "); got != "write:"+keyEsc+" | write:"+keyEsc {
		t.Fatalf("typed %q", got)
	}

	for _, sc := range []struct{ agent, screen string }{{"agt_1", "trust-120x40"}, {"agt_1", "idle-120x40"}, {"agt_a", "permission-120x40"}, {"agt_a", "status-120x40"}} {
		terms.screen = panelScreen(t, sc.screen)
		if r := send(sc.agent, "go on"); r.GetError() != nil {
			t.Fatalf("%s: %v", sc.screen, r.GetError())
		}
		if got := strings.Join(terms.took(), " | "); got != "submit:go on" {
			t.Fatalf("%s: typed %q", sc.screen, got)
		}
	}

	// set_agent_chat_mode closes it too before typing /effort.
	terms.screen, closes = panelScreen(t, "status-120x40"), true
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentChatMode{SetAgentChatMode: &avenv1.SetAgentChatModeRequest{AgentId: "agt_1", Effort: "high"}}})
	if r.GetError() != nil {
		t.Fatal(r.GetError())
	}
	if got := strings.Join(terms.took(), " | "); got != "write:"+keyEsc+" | submit:/effort high" {
		t.Fatalf("set mode typed %q", got)
	}
}

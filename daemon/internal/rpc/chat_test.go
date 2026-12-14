package rpc_test

import (
	"context"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/chat"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

type chatAgents struct {
	mu sync.Mutex
	m  map[string]*avenv1.Agent
}

func (f *chatAgents) Get(_ context.Context, id string) (*avenv1.Agent, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	a, ok := f.m[id]
	if !ok {
		return nil, rpc.NotFound("agent %q not found", id)
	}
	return proto.Clone(a).(*avenv1.Agent), nil
}

func (f *chatAgents) set(bus *events.Bus, a *avenv1.Agent) {
	f.mu.Lock()
	f.m[a.Id] = a
	f.mu.Unlock()
	bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentUpserted{AgentUpserted: proto.Clone(a).(*avenv1.Agent)}})
}

type chatTerms struct {
	mu     sync.Mutex
	screen string
	draft  bool
}

func (f *chatTerms) Screen(string, int) (sessions.Screen, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return sessions.Screen{Text: f.screen}, nil
}

func (f *chatTerms) UserInput(string) (time.Time, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return time.Time{}, f.draft, nil
}

const (
	chatUser = `{"type":"user","message":{"role":"user","content":"Fix the test"},"timestamp":"2026-12-14T08:00:00Z"}` + "\n"
	chatTool = `{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"tool_use","id":"t1","name":"Bash","input":{"command":"go test ./..."}}]},"timestamp":"2026-12-14T08:00:01Z"}` + "\n"
	chatDone = `{"type":"user","message":{"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","content":"ok"}]},"timestamp":"2026-12-14T08:00:02Z"}` + "\n"
	chatText = `{"type":"assistant","message":{"id":"m2","role":"assistant","content":[{"type":"text","text":"All green."}]},"timestamp":"2026-12-14T08:00:03Z"}` + "\n"
)

// nextChat is the next agent_chat frame of stream id.
func nextChat(t *testing.T, c *rpc.TestClient, id uint64) *avenv1.AgentChat {
	t.Helper()
	f := c.Next(id)
	if f.GetAgentChat() == nil {
		t.Fatalf("frame %d: %v", id, f)
	}
	return f.GetAgentChat()
}

// watch_agent_chat streams the transcript and the agent's state: the first
// frame has the messages and state, appends and tool results follow as
// they are written, a prompt's options come from the screen while the
// agent needs input, and a new transcript (Claude Code /clear) replaces
// what the client holds. read_agent_chat pages back. A paired device may
// use both; other kinds are refused.
func TestWatchAgentChat(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "s1.jsonl")
	if err := os.WriteFile(path, []byte(chatUser+chatTool), 0o600); err != nil {
		t.Fatal(err)
	}
	bus := events.New()
	ag := &chatAgents{m: map[string]*avenv1.Agent{
		"agt_1": {Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_WORKING, TranscriptPath: path},
		"agt_sh": {Id: "agt_sh", Kind: "shell", SessionId: "ses_2"},
	}}
	terms := &chatTerms{}
	srv := rpc.NewTestServer(t)
	chat.New(ag, terms, bus, chat.Options{Poll: 20 * time.Millisecond, ScreenEvery: 20 * time.Millisecond}).Register(srv)
	c := rpc.StartDeviceTest(t, srv, rpc.Origin{Remote: true, DeviceID: "dev_1", Address: "100.64.0.2"})

	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
	first := nextChat(t, c, id)
	if len(first.Messages) != 2 || first.Total != 2 || first.Messages[1].Tool.GetSummary() != "Ran go test ./..." {
		t.Fatalf("first frame: %v", first)
	}
	st := first.State
	if st.GetStep() != "Ran go test ./..." || st.GetSessionId() != "ses_1" || !st.GetTranscriptFound() || st.GetDraft() {
		t.Fatalf("first state: %v", st)
	}

	// The tool's result and the reply: the tool message again (same index)
	// and a new one.
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.WriteString(chatDone + chatText); err != nil {
		t.Fatal(err)
	}
	f.Close()
	var got []*avenv1.ChatMessage
	for len(got) < 2 {
		got = append(got, nextChat(t, c, id).Messages...)
	}
	if got[0].Index != 1 || !got[0].Tool.GetDone() || got[0].Tool.GetOutput() != "ok" || got[1].Index != 2 || got[1].Text != "All green." {
		t.Fatalf("appended: %v", got)
	}

	// Needs input: the screen's numbered choices; answering elsewhere
	// (the agent works again) clears them.
	terms.mu.Lock()
	terms.screen = "Do you want to proceed?\n❯ 1. Yes\n  2. No, and tell Claude what to do differently (esc)\n"
	terms.draft = true
	terms.mu.Unlock()
	ag.set(bus, &avenv1.Agent{Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, StatusDetail: "Allow Bash: rm -rf build", TranscriptPath: path})
	var state *avenv1.AgentChatState
	for state == nil || len(state.Options) == 0 {
		if s := nextChat(t, c, id).State; s != nil {
			state = s
		}
	}
	if state.Options[0].Label != "Yes" || state.Options[1].Number != 2 || state.StatusDetail != "Allow Bash: rm -rf build" || !state.Draft {
		t.Fatalf("needs input: %v", state)
	}
	ag.set(bus, &avenv1.Agent{Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_WORKING, TranscriptPath: path})
	for state.Status != avenv1.AgentStatus_AGENT_STATUS_WORKING {
		if s := nextChat(t, c, id).State; s != nil {
			state = s
		}
	}
	if len(state.Options) != 0 {
		t.Fatalf("options after the answer: %v", state.Options)
	}

	// /clear: a new transcript replaces the conversation.
	path2 := filepath.Join(dir, "s2.jsonl")
	if err := os.WriteFile(path2, []byte(chatText), 0o600); err != nil {
		t.Fatal(err)
	}
	ag.set(bus, &avenv1.Agent{Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE, TranscriptPath: path2})
	var replaced *avenv1.AgentChat
	for replaced == nil {
		if fr := nextChat(t, c, id); fr.Replace {
			replaced = fr
		}
	}
	if len(replaced.Messages) != 1 || replaced.Total != 1 || replaced.State.GetStatus() != avenv1.AgentStatus_AGENT_STATUS_IDLE {
		t.Fatalf("replaced: %v", replaced)
	}
	c.Cancel(id)

	// Paging back through the first transcript's agent.
	ag.set(bus, &avenv1.Agent{Id: "agt_1", Kind: "claude-code", TranscriptPath: path})
	page := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadAgentChat{ReadAgentChat: &avenv1.ReadAgentChatRequest{AgentId: "agt_1", BeforeIndex: 3, Limit: 2}}}).GetAgentChat()
	if len(page.GetMessages()) != 2 || page.Messages[0].Index != 1 || page.Total != 3 {
		t.Fatalf("page: %v", page)
	}

	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_sh"}}}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("shell agent: %v", r)
	}
	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_none"}}}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown agent: %v", r)
	}
}

// An agent whose CLI has not named its transcript yet streams its state;
// the messages follow once the transcript is known.
func TestWatchAgentChatBeforeTranscript(t *testing.T) {
	dir := t.TempDir()
	bus := events.New()
	ag := &chatAgents{m: map[string]*avenv1.Agent{
		"agt_1": {Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_STARTING},
	}}
	srv := rpc.NewTestServer(t)
	chat.New(ag, &chatTerms{}, bus, chat.Options{Poll: 20 * time.Millisecond}).Register(srv)
	c := rpc.StartTest(t, srv)
	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
	first := nextChat(t, c, id)
	if first.State.GetTranscriptFound() || len(first.Messages) != 0 {
		t.Fatalf("first: %v", first)
	}
	path := filepath.Join(dir, "s.jsonl")
	if err := os.WriteFile(path, []byte(chatUser), 0o600); err != nil {
		t.Fatal(err)
	}
	ag.set(bus, &avenv1.Agent{Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_WORKING, TranscriptPath: path})
	for {
		fr := nextChat(t, c, id)
		if len(fr.Messages) == 1 && fr.Messages[0].Text == "Fix the test" {
			if fr.Replace {
				t.Fatal("the first transcript replaced nothing")
			}
			break
		}
	}
	// Removing the agent ends the stream.
	bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentRemoved{AgentRemoved: "agt_1"}})
	for f := c.Next(id); !f.End; f = c.Next(id) {
	}
}

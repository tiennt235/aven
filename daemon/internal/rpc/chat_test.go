package rpc_test

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"image"
	"image/png"
	"os"
	"path/filepath"
	"runtime"
	"strings"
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
	// What the chat typed: "submit:<text>", "write:<bytes>",
	// "paste:<path>" per image then "submit:<text>".
	typed []string
	// onWrite changes the screen as a key is pressed.
	onWrite func(data string) string
	// onSubmit changes the screen as a command is entered.
	onSubmit func(text string) string
	// onRead, when set, gives the screen each read.
	onRead func() string
}

func (f *chatTerms) SubmitUser(_ string, text []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.typed = append(f.typed, "submit:"+string(text))
	if f.onSubmit != nil {
		f.screen = f.onSubmit(string(text))
	}
	if string(text) == "/model sonnet" {
		f.screen += "\n❯ /model sonnet\n  ⎿  Set model to Sonnet 5.5 and saved as your default for new sessions\n"
	}
	return nil
}

func (f *chatTerms) WriteUser(_ string, data []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.typed = append(f.typed, "write:"+string(data))
	if f.onWrite != nil {
		f.screen = f.onWrite(string(data))
	}
	return nil
}

func (f *chatTerms) SubmitPastes(_ string, pastes []string, text []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, p := range pastes {
		f.typed = append(f.typed, "paste:"+p)
	}
	f.typed = append(f.typed, "submit:"+string(text))
	if f.onSubmit != nil {
		f.screen = f.onSubmit(string(text))
	}
	return nil
}

func (f *chatTerms) took() []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	out := f.typed
	f.typed = nil
	return out
}

func (f *chatTerms) Screen(string, int) (sessions.Screen, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.onRead != nil {
		return sessions.Screen{Text: f.onRead()}, nil
	}
	return sessions.Screen{Text: f.screen}, nil
}

func (f *chatTerms) UserInput(string) (time.Time, bool, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return time.Time{}, f.draft, nil
}

func (f *chatTerms) MarkDraft(string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.draft = true
}

func (f *chatTerms) ClearDraft(string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.draft = false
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
		"agt_1":  {Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_WORKING, TranscriptPath: path},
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

func pngBytes(t *testing.T, w, h int) []byte {
	t.Helper()
	var b bytes.Buffer
	if err := png.Encode(&b, image.NewRGBA(image.Rect(0, 0, w, h))); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// Images: a transcript's image streams as a reference and read_chat_image
// fetches its bytes; attach_chat_image saves an image (0600, checked by its
// first bytes) under the session's folder and send_agent_chat pastes its
// path before the text. Paths from elsewhere are refused.
func TestChatImages(t *testing.T) {
	dir := t.TempDir()
	img := pngBytes(t, 4, 3)
	path := filepath.Join(dir, "s.jsonl")
	line := `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Image #1] look"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"` + base64.StdEncoding.EncodeToString(img) + `"}}]},"timestamp":"2026-12-14T08:00:00Z"}` + "\n"
	if err := os.WriteFile(path, []byte(line), 0o600); err != nil {
		t.Fatal(err)
	}
	bus := events.New()
	ag := &chatAgents{m: map[string]*avenv1.Agent{
		"agt_1":   {Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE, TranscriptPath: path},
		"agt_end": {Id: "agt_end", Kind: "claude-code", SessionId: "ses_2", Status: avenv1.AgentStatus_AGENT_STATUS_DONE, TranscriptPath: path},
	}}
	terms := &chatTerms{}
	attach := filepath.Join(dir, "attachments")
	srv := rpc.NewTestServer(t)
	chat.New(ag, terms, bus, chat.Options{Poll: 20 * time.Millisecond, AttachDir: attach}).Register(srv)
	c := rpc.StartDeviceTest(t, srv, rpc.Origin{Remote: true, DeviceID: "dev_1", Address: "100.64.0.2"})

	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
	first := nextChat(t, c, id)
	c.Cancel(id)
	if im := first.Messages[0].Images; len(im) != 1 || im[0].Width != 4 || im[0].Height != 3 || im[0].Bytes != uint64(len(img)) {
		t.Fatalf("image reference: %v", first.Messages[0])
	}
	got := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadChatImage{ReadChatImage: &avenv1.ReadChatImageRequest{AgentId: "agt_1", Index: 0, Part: 0}}}).GetChatImageData()
	if got.GetMediaType() != "image/png" || !bytes.Equal(got.GetData(), img) {
		t.Fatalf("read_chat_image: %q, %d bytes", got.GetMediaType(), len(got.GetData()))
	}
	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadChatImage{ReadChatImage: &avenv1.ReadChatImageRequest{AgentId: "agt_1", Index: 0, Part: 1}}}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("missing part: %v", r)
	}

	at := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AttachChatImage{AttachChatImage: &avenv1.AttachChatImageRequest{AgentId: "agt_1", Data: img}}}).GetChatAttachment()
	if filepath.Dir(at.GetPath()) != filepath.Join(attach, "ses_1") || filepath.Ext(at.GetPath()) != ".png" || at.GetMediaType() != "image/png" {
		t.Fatalf("attachment: %v", at)
	}
	fi, err := os.Stat(at.GetPath())
	// Windows has no Unix permission bits; Stat reports 0666 there.
	if err != nil || (runtime.GOOS != "windows" && fi.Mode().Perm() != 0o600) {
		t.Fatalf("attachment file: %v %v", fi, err)
	}
	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AttachChatImage{AttachChatImage: &avenv1.AttachChatImageRequest{AgentId: "agt_1", Data: []byte("#!/bin/sh\nrm -rf /")}}}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("not an image: %v", r)
	}
	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AttachChatImage{AttachChatImage: &avenv1.AttachChatImageRequest{AgentId: "agt_end", Data: img}}}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("ended agent: %v", r)
	}

	send := func(paths ...string) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SendAgentChat{SendAgentChat: &avenv1.SendAgentChatRequest{AgentId: "agt_1", Text: "what is wrong?", Attachments: paths}}})
	}
	if r := send(at.GetPath()); r.GetError() != nil {
		t.Fatalf("send: %v", r.GetError())
	}
	if got := strings.Join(terms.took(), " | "); got != "paste:"+at.GetPath()+" | submit:what is wrong?" {
		t.Fatalf("typed: %s", got)
	}
	if r := send("/etc/passwd"); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("a path from elsewhere: %v", r)
	}
	if r := send(filepath.Join(attach, "ses_1", "..", "..", "s.jsonl")); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("a path out of the folder: %v", r)
	}
	if len(terms.took()) != 0 {
		t.Fatal("a refused send typed something")
	}
}

// set_agent_chat_mode types /model and /effort and presses Shift+Tab until
// the screen shows the permission mode; the state shows the new values
// until the transcript records its own. Refused while the agent works,
// for Codex, and for a mode outside the cycle.
func TestSetAgentChatMode(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "s.jsonl")
	rec := `{"type":"api-request","querySource":"repl_main_thread","params":{"model":"claude-opus-5-5","output_config":{"effort":"medium"}}}` + "\n" +
		`{"type":"permission-mode","permissionMode":"default"}` + "\n"
	if err := os.WriteFile(path, []byte(rec), 0o600); err != nil {
		t.Fatal(err)
	}
	bus := events.New()
	ag := &chatAgents{m: map[string]*avenv1.Agent{
		"agt_1":  {Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE, TranscriptPath: path},
		"agt_w":  {Id: "agt_w", Kind: "claude-code", SessionId: "ses_2", Status: avenv1.AgentStatus_AGENT_STATUS_WORKING, TranscriptPath: path},
		"agt_cx": {Id: "agt_cx", Kind: "codex", SessionId: "ses_3", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE},
	}}
	// Claude Code 2.1.353's cycle: manual → accept edits → auto → manual.
	cycle := []string{"  ⏸ manual mode on · ← for agents", "  ⏵⏵ accept edits on (shift+tab to cycle)", "  ⏵⏵ auto mode on (shift+tab to cycle)"}
	at := 0
	terms := &chatTerms{screen: cycle[0]}
	terms.onWrite = func(data string) string {
		if data == "\x1b[Z" {
			at = (at + 1) % len(cycle)
		}
		return cycle[at]
	}
	srv := rpc.NewTestServer(t)
	chat.New(ag, terms, bus, chat.Options{Poll: 20 * time.Millisecond, ModeStep: 5 * time.Millisecond, Home: t.TempDir()}).Register(srv)
	c := rpc.StartTest(t, srv)
	set := func(agent, model, effort, perm string) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentChatMode{SetAgentChatMode: &avenv1.SetAgentChatModeRequest{AgentId: agent, Model: model, Effort: effort, PermissionMode: perm}}})
	}

	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
	st := nextChat(t, c, id).State
	if st.GetModel() != "claude-opus-5-5" || st.GetEffort() != "medium" || st.GetPermissionMode() != "default" {
		t.Fatalf("first state: %v", st)
	}
	if r := set("agt_1", "sonnet", "high", "auto"); r.GetError() != nil {
		t.Fatalf("set: %v", r.GetError())
	}
	if got := strings.Join(terms.took(), " | "); got != "submit:/model sonnet | submit:/effort high | write:\x1b[Z | write:\x1b[Z" {
		t.Fatalf("typed: %q", got)
	}
	for st.GetModel() != "Sonnet 5.5" {
		if s := nextChat(t, c, id).State; s != nil {
			st = s
		}
	}
	if st.GetEffort() != "high" || st.GetPermissionMode() != "auto" {
		t.Fatalf("state after set: %v", st)
	}
	// The transcript's next request wins.
	f, _ := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0)
	f.WriteString(`{"type":"api-request","querySource":"repl_main_thread","params":{"model":"claude-sonnet-5-5","output_config":{"effort":"high"}}}` + "\n" + `{"type":"permission-mode","permissionMode":"auto"}` + "\n")
	f.Close()
	for st.GetModel() != "claude-sonnet-5-5" {
		if s := nextChat(t, c, id).State; s != nil {
			st = s
		}
	}
	c.Cancel(id)

	// Plan is not in this cycle: a full turn, then a refusal.
	if r := set("agt_1", "", "", "plan"); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || !strings.Contains(r.GetError().GetMessage(), "Shift+Tab") {
		t.Fatalf("plan: %v", r)
	}
	if at != 2 {
		t.Fatalf("after a full cycle the mode is %q", cycle[at])
	}
	terms.took()
	for _, bad := range []*avenv1.ServerFrame{set("agt_w", "", "high", ""), set("agt_cx", "", "high", "")} {
		if bad.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
			t.Fatalf("refused: %v", bad)
		}
	}
	if r := set("agt_1", "opus; rm -rf /", "", ""); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("bad model: %v", r)
	}
	if r := set("agt_1", "", "extreme", ""); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("bad effort: %v", r)
	}
	if got := terms.took(); len(got) != 0 {
		t.Fatalf("refused calls typed %v", got)
	}
}

// A pick gives the model its row names on every Claude Code version: the
// alias where it picks that model, the full id where it picks an older one
// (known from the first pick on), and the state shows what the CLI set. A
// model the CLI refuses, or asks about, is an error and changes nothing.
func TestSetAgentChatModelOnOlderCLI(t *testing.T) {
	for _, k := range []string{"ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN"} {
		t.Setenv(k, "")
	}
	home := t.TempDir()
	cache := filepath.Join(home, ".claude", "cache", "model-catalog")
	if err := os.MkdirAll(cache, 0o755); err != nil {
		t.Fatal(err)
	}
	for f, body := range map[string]string{
		filepath.Join(home, ".claude.json"): `{"oauthAccount":{"organizationUuid":"org-1"}}`,
		filepath.Join(cache, "org-1-ab-cc.json"): fmt.Sprintf(`{"fetchedAt":%d,"catalog":{"config":{"models":[{"id":"claude-opus-5-6","name":"Opus 5.6"},{"id":"claude-sonnet-6","name":"Sonnet 6"},{"id":"claude-fable-5-2","name":"Fable 5.2"}],
"provider_alias_targets":{"opus":{"default":"claude-opus-5-6"},"sonnet":{"default":"claude-sonnet-6"},"fable":{"default":"claude-fable-5-2"}}}}}`, time.Now().UnixMilli()),
	} {
		if err := os.WriteFile(f, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	// What each version's /model answers, as tried on 2.1.348 and 2.1.354.
	answers := map[string]map[string]string{
		"2.1.348": {"opus": "Opus 5.5", "claude-opus-5-6": "Opus 5.6", "sonnet": "Sonnet 5.5"},
		"2.1.354": {"opus": "Opus 5.6", "claude-opus-5-6": "Opus 5.6"},
	}
	for version, answer := range answers {
		t.Run(version, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "s.jsonl")
			record := func(lines ...string) {
				f, err := os.OpenFile(path, os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0o600)
				if err != nil {
					t.Error(err)
					return
				}
				defer f.Close()
				for _, l := range lines {
					fmt.Fprintln(f, l)
				}
			}
			record(`{"type":"api-request","querySource":"repl_main_thread","params":{"model":"claude-haiku-5-5","output_config":{"effort":"high"}},"version":"` + version + `"}`)
			// An earlier answer still on the screen is not this pick's.
			prompt := "❯ /model opus\n  ⎿  Set model to Opus 4.8 and saved as your default for new sessions\n"
			terms := &chatTerms{screen: prompt}
			var late []string
			checking := false
			terms.onRead = func() string {
				if checking {
					checking = false
					return prompt + strings.Repeat("▔", 60) + "\n" // an empty panel while the CLI checks the model
				}
				return terms.screen
			}
			terms.onSubmit = func(text string) string {
				arg := strings.TrimPrefix(text, "/model ")
				if arg == "fable" {
					return prompt + strings.Repeat("▔", 60) + "\n  Switch to Fable 5.2?\n  ❯ No, keep my current model\n  enter to confirm · esc to cancel"
				}
				out := "Model '" + arg + "' not found"
				if name := answer[arg]; name != "" {
					out = "Set model to `" + name + "` and saved as your default for new sessions"
				}
				user := `{"type":"user","version":"` + version + `","message":{"role":"user","content":"%s"}}`
				recs := append(late, fmt.Sprintf(user, "<command-name>/model</command-name><command-args>"+arg+"</command-args>"), fmt.Sprintf(user, "<local-command-stdout>"+out+"</local-command-stdout>"))
				late = nil
				if arg != "claude-opus-5-6" && strings.Contains(out, "5.5") {
					// Recorded only with the next command: the screen has it first.
					late, checking = recs, true
					return prompt + "\n❯ " + text + "\n  ⎿  " + strings.ReplaceAll(out, "`", "") + "\n"
				}
				record(recs...)
				return prompt
			}
			ag := &chatAgents{m: map[string]*avenv1.Agent{"agt_1": {Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE, TranscriptPath: path}}}
			srv := rpc.NewTestServer(t)
			chat.New(ag, terms, events.New(), chat.Options{Poll: 20 * time.Millisecond, ModeStep: 2 * time.Millisecond, Home: home}).Register(srv)
			c := rpc.StartTest(t, srv)
			set := func(model string) *avenv1.Error {
				return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentChatMode{SetAgentChatMode: &avenv1.SetAgentChatModeRequest{AgentId: "agt_1", Model: model}}}).GetError()
			}
			shows := func(want string) {
				t.Helper()
				id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
				if st := nextChat(t, c, id).State; st.GetModel() != want || st.GetEffort() != "high" {
					t.Fatalf("the chat shows %q, effort %q; want %q, high", st.GetModel(), st.GetEffort(), want)
				}
				c.Cancel(id)
			}

			first, again := "submit:/model opus", "submit:/model opus"
			if version == "2.1.348" {
				first, again = "submit:/model opus | submit:/model claude-opus-5-6", "submit:/model claude-opus-5-6"
			}
			for _, want := range []string{first, again} {
				if err := set("opus"); err != nil {
					t.Fatalf("set opus: %v", err)
				}
				if got := strings.Join(terms.took(), " | "); got != want {
					t.Fatalf("typed %q, want %q", got, want)
				}
				shows("Opus 5.6")
			}

			err := set("sonnet")
			if err.GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION || !strings.Contains(err.GetMessage(), "Claude Code "+version+" did not switch to Sonnet 6") || !strings.Contains(err.GetMessage(), "restart") {
				t.Fatalf("a model the CLI does not have: %v", err)
			}
			// 2.1.348's alias switched to its own Sonnet first: that is what runs now.
			now := "Opus 5.6"
			if version == "2.1.348" {
				now = "Sonnet 5.5"
			}
			shows(now)
			if err := set("fable"); !strings.Contains(err.GetMessage(), "asks about Fable 5.2 in the terminal") {
				t.Fatalf("a model the CLI asks about: %v", err)
			}
			shows(now)
		})
	}
}

// The chat state says when Claude Code's Shift+Tab cycle has no
// bypassPermissions ("Skip permissions"): the agent was started without
// the skip flag or the allow flag. Codex never says it.
func TestAgentChatSkipPermissionsAvailable(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "s.jsonl")
	rec := `{"type":"api-request","querySource":"repl_main_thread","params":{"model":"claude-opus-5-5"}}` + "\n" +
		`{"type":"permission-mode","permissionMode":"default"}` + "\n"
	if err := os.WriteFile(path, []byte(rec), 0o600); err != nil {
		t.Fatal(err)
	}
	bus := events.New()
	claude := func(id string, skip bool, argv ...string) *avenv1.Agent {
		return &avenv1.Agent{Id: id, Kind: "claude-code", SessionId: "ses_" + id, Status: avenv1.AgentStatus_AGENT_STATUS_IDLE, TranscriptPath: path, SkipPermissions: skip, Argv: argv}
	}
	ag := &chatAgents{m: map[string]*avenv1.Agent{
		"plain": claude("plain", false),
		"skip":  claude("skip", true),
		"allow": claude("allow", false, "--allow-dangerously-skip-permissions"),
		"mode":  claude("mode", false, "--permission-mode", "bypassPermissions"),
		"codex": {Id: "codex", Kind: "codex", SessionId: "ses_cx", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE},
	}}
	terms := &chatTerms{screen: "  ⏸ manual mode on"}
	srv := rpc.NewTestServer(t)
	chat.New(ag, terms, bus, chat.Options{Poll: 20 * time.Millisecond, ModeStep: 5 * time.Millisecond}).Register(srv)
	c := rpc.StartTest(t, srv)
	for id, want := range map[string]bool{"plain": true, "skip": false, "allow": false, "mode": false, "codex": false} {
		w := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: id}}})
		if got := nextChat(t, c, w).State.GetSkipPermissionsUnavailable(); got != want {
			t.Errorf("%s: skip_permissions_unavailable = %v, want %v", id, got, want)
		}
		c.Cancel(w)
	}
	// Asked anyway, the refusal names it as the chat does.
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAgentChatMode{SetAgentChatMode: &avenv1.SetAgentChatModeRequest{AgentId: "plain", PermissionMode: "bypassPermissions"}}})
	if !strings.Contains(r.GetError().GetMessage(), "Skip permissions is not in") {
		t.Fatalf("refusal: %v", r)
	}
}

// list_chat_commands answers the agent's CLI's slash commands: Claude
// Code's built-ins with their kind, then the custom commands and skills
// of its working folder and the user's home. The chat state carries the
// context in use from the transcript and the window the statusLine
// reported for the session. Other kinds are refused.
func TestChatCommandsAndContext(t *testing.T) {
	home, cwd := t.TempDir(), t.TempDir()
	if err := os.MkdirAll(filepath.Join(cwd, ".claude", "commands"), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(cwd, ".claude", "commands", "ship-it.md"), []byte("---\ndescription: Ship the branch\n---\nShip it."), 0o644); err != nil {
		t.Fatal(err)
	}
	// Claude Code's model catalog for the logged-in account.
	t.Setenv("ANTHROPIC_API_KEY", "")
	t.Setenv("ANTHROPIC_BASE_URL", "")
	cache := filepath.Join(home, ".claude", "cache", "model-catalog")
	if err := os.MkdirAll(cache, 0o755); err != nil {
		t.Fatal(err)
	}
	catalog := fmt.Sprintf(`{"fetchedAt":%d,"catalog":{"config":{"models":[{"id":"claude-opus-5-6","name":"Opus 5.6","description":"For complex work"}],"provider_alias_targets":{"opus":{"default":"claude-opus-5-6"}}}}}`, time.Now().UnixMilli())
	for f, body := range map[string]string{filepath.Join(cache, "org-1-ab-cc.json"): catalog, filepath.Join(home, ".claude.json"): `{"oauthAccount":{"organizationUuid":"org-1"}}`} {
		if err := os.WriteFile(f, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	path := filepath.Join(t.TempDir(), "sess-9.jsonl")
	usage := `{"type":"assistant","message":{"id":"m1","role":"assistant","content":[{"type":"text","text":"Hi"}],"usage":{"input_tokens":10,"cache_read_input_tokens":100000,"cache_creation_input_tokens":0,"output_tokens":990}},"timestamp":"2026-12-21T08:00:00Z"}` + "\n"
	if err := os.WriteFile(path, []byte(chatUser+usage), 0o600); err != nil {
		t.Fatal(err)
	}
	bus := events.New()
	ag := &chatAgents{m: map[string]*avenv1.Agent{
		"agt_1":  {Id: "agt_1", Kind: "claude-code", SessionId: "ses_1", Status: avenv1.AgentStatus_AGENT_STATUS_IDLE, TranscriptPath: path, Cwd: cwd},
		"agt_sh": {Id: "agt_sh", Kind: "shell", SessionId: "ses_2"},
	}}
	srv := rpc.NewTestServer(t)
	windows := func(session string) uint64 {
		if session == "sess-9" {
			return 1_000_000
		}
		return 0
	}
	chat.New(ag, &chatTerms{}, bus, chat.Options{Poll: 20 * time.Millisecond, Home: home, ContextWindow: windows}).Register(srv)
	c := rpc.StartDeviceTest(t, srv, rpc.Origin{Remote: true, DeviceID: "dev_1", Address: "100.64.0.2"})

	list := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListChatCommands{ListChatCommands: &avenv1.ListChatCommandsRequest{AgentId: "agt_1"}}}).GetChatCommands()
	kinds := map[string]avenv1.ChatCommandKind{}
	sources := map[string]string{}
	var snapshots []string
	for _, cmd := range list.GetCommands() {
		kinds[cmd.Name], sources[cmd.Name] = cmd.Kind, cmd.Source
		if cmd.Snapshot {
			snapshots = append(snapshots, cmd.Name)
		}
	}
	// The read-only panels the chat copies (run_agent_chat_panel).
	if got := strings.Join(snapshots, ","); got != "cost,help,stats,status,usage" {
		t.Errorf("snapshot panels: %s", got)
	}
	if kinds["status"] != avenv1.ChatCommandKind_CHAT_COMMAND_KIND_PANEL || kinds["context"] != avenv1.ChatCommandKind_CHAT_COMMAND_KIND_OUTPUT || sources["ship-it"] != "project" {
		t.Fatalf("commands: %v", list)
	}
	if r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListChatCommands{ListChatCommands: &avenv1.ListChatCommandsRequest{AgentId: "agt_sh"}}}); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION {
		t.Fatalf("shell agent: %v", r)
	}

	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
	st := nextChat(t, c, id).State
	if st.GetContextTokens() != 101_000 || st.GetContextWindow() != 400_000 || st.GetAutocompactBuffer() != 33_000 {
		t.Fatalf("context: %d / %d, buffer %d", st.GetContextTokens(), st.GetContextWindow(), st.GetAutocompactBuffer())
	}
	if m := st.GetModels(); len(m) != 1 || m[0].Alias != "opus" || m[0].Id != "claude-opus-5-6" || m[0].Name != "Opus 5.6" {
		t.Fatalf("models: %v", m)
	}
	c.Cancel(id)
}

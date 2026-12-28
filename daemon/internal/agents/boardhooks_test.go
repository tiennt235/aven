package agents

import (
	"bytes"
	"context"
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

type fakeBoard struct {
	own   []*avenv1.BoardItem
	err   error
	noted *avenv1.AddBoardItemRequest
	reply string
}

func (b *fakeBoard) NotePoint(_ context.Context, _ string, it *avenv1.AddBoardItemRequest, reply string) {
	b.noted, b.reply = it, reply
}
func (b *fakeBoard) DropPoint(context.Context, string) { b.noted = nil }

func (b *fakeBoard) OpenItems(context.Context, *avenv1.Agent) ([]*avenv1.BoardItem, error) {
	return b.own, b.err
}

const asks = `{"last_assistant_message":"The cache is off.\n\nShould I turn it on in this PR?"}`

type hookFixture struct {
	*fixture
	t       *testing.T
	board   *fakeBoard
	allowed bool
}

func newHookFixture(t *testing.T) *hookFixture {
	fakeCLIs(t, "claude", "codex")
	h := &hookFixture{fixture: newFixture(t), t: t, board: &fakeBoard{}, allowed: true}
	h.svc.UseBoard(h.board, func(context.Context) bool { return h.allowed })
	return h
}

// hook reports an event as `avend hook` does and returns what it prints.
func (h *hookFixture) hook(id, event, payload string) string {
	h.t.Helper()
	out, err := h.svc.hookReply(context.Background(), &avenv1.ReportAgentHookRequest{AgentId: id, Event: event, PayloadJson: []byte(payload), AcceptsReply: true})
	if err != nil {
		h.t.Fatal(err)
	}
	return string(out.GetOutputJson())
}

func (h *hookFixture) agent(id string) *avenv1.Agent {
	a, err := h.svc.Get(context.Background(), id)
	if err != nil {
		h.t.Fatal(err)
	}
	return a
}

// A reply that asks something is noted until the user writes; the hook
// never holds the agent back.
func TestStopNotesPoint(t *testing.T) {
	h := newHookFixture(t)
	h.allowed = false // a remote machine: the daemon files the point itself
	a := h.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	h.hook(a.Id, "UserPromptSubmit", `{"prompt":"why is it slow?"}`)
	if out := h.hook(a.Id, "Stop", asks); out != "" {
		t.Fatalf("stop printed %q", out)
	}
	if n := h.board.noted; n.GetTitle() != "Should I turn it on in this PR?" || n.GetKind() != avenv1.BoardItemKind_BOARD_ITEM_KIND_QUESTION || !strings.HasPrefix(h.board.reply, "The cache is off.") {
		t.Fatalf("noted %v of %q", n, h.board.reply)
	}
	if got := h.agent(a.Id); got.Status != avenv1.AgentStatus_AGENT_STATUS_IDLE {
		t.Fatalf("status %v", got.Status)
	}
	// Prompts the user did not write leave it, and so does a reply to one.
	for _, p := range []string{`{"prompt":"<task-notification>\nCI passed"}`, "{\"prompt\":\"You have 2 orchestration messages. Run `aven orchestration check`.\"}"} {
		h.hook(a.Id, "UserPromptSubmit", p)
		h.hook(a.Id, "Stop", `{"last_assistant_message":"CI passed."}`)
		if h.board.noted == nil {
			t.Fatalf("dropped by %s", p)
		}
	}
	h.hook(a.Id, "UserPromptSubmit", `{"prompt":"yes"}`)
	if h.board.noted != nil {
		t.Fatal("kept after the user wrote")
	}
	h.hook(a.Id, "Stop", `{"last_assistant_message":"### Decisions for you\n\n- The login on the build box."}`)
	if n := h.board.noted; n.GetTitle() != "The login on the build box." || n.GetKind() != avenv1.BoardItemKind_BOARD_ITEM_KIND_ACTION {
		t.Fatalf("noted %v", n)
	}
	h.hook(a.Id, "SessionEnd", `{"reason":"clear"}`)
	if h.board.noted != nil {
		t.Fatal("kept after /clear")
	}
}

func TestStopNotesNothing(t *testing.T) {
	claude := &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode}
	for name, prepare := range map[string]func(h *hookFixture, a *avenv1.Agent){
		"the agent added it": func(h *hookFixture, a *avenv1.Agent) {
			h.hook(a.Id, "PreToolUse", `{"tool_name":"Bash","tool_input":{"command":"cd x && aven board add \"Cache?\" --kind question"}}`)
		},
		"turned off": func(h *hookFixture, a *avenv1.Agent) {
			if _, err := h.svc.SetSettings(context.Background(), &avenv1.SetAgentSettingsRequest{BoardPoints: proto.Bool(false)}); err != nil {
				h.t.Fatal(err)
			}
		},
		"already on the board": func(h *hookFixture, a *avenv1.Agent) {
			h.board.own = []*avenv1.BoardItem{{Id: "itm_1", Title: "Should I turn it on in this PR?"}}
		},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHookFixture(t)
			a := h.start(t, claude)
			h.hook(a.Id, "UserPromptSubmit", `{"prompt":"why is it slow?"}`)
			prepare(h, a)
			if h.hook(a.Id, "Stop", asks); h.board.noted != nil {
				t.Fatalf("noted %v", h.board.noted)
			}
		})
	}
	t.Run("a worker's report", func(t *testing.T) {
		h := newHookFixture(t)
		a := h.start(t, claude)
		w := h.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode, ParentAgentId: a.Id})
		h.hook(w.Id, "UserPromptSubmit", `{"prompt":"do the task"}`)
		if h.hook(w.Id, "Stop", asks); h.board.noted != nil {
			t.Fatalf("noted %v", h.board.noted)
		}
	})
}

func TestBoardAfterSetting(t *testing.T) {
	h := newHookFixture(t)
	ctx := context.Background()
	if d, on := h.svc.PointsAfter(ctx); d != 15*time.Minute || !on {
		t.Fatalf("default %v %v", d, on)
	}
	for _, m := range []uint32{0, 1441} {
		if _, err := h.svc.SetSettings(ctx, &avenv1.SetAgentSettingsRequest{BoardAfterMinutes: proto.Uint32(m)}); err == nil {
			t.Errorf("%d minutes accepted", m)
		}
	}
	st, err := h.svc.SetSettings(ctx, &avenv1.SetAgentSettingsRequest{BoardAfterMinutes: proto.Uint32(5)})
	if err != nil || st.GetBoardAfterMinutes() != 5 || !st.GetBoardPoints() || !st.GetSkipPermissions() {
		t.Fatalf("%v, %v", st, err)
	}
}

func TestPromptListsOpenItems(t *testing.T) {
	h := newHookFixture(t)
	a := h.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	if out := h.hook(a.Id, "UserPromptSubmit", `{"prompt":"go"}`); out != "" {
		t.Fatalf("nothing open, printed %q", out)
	}
	for range 30 {
		h.board.own = append(h.board.own, &avenv1.BoardItem{Id: "itm_0123456789ab", Title: strings.Repeat("Long title ", 18)})
	}
	var out struct {
		HookSpecificOutput struct{ HookEventName, AdditionalContext string }
	}
	if err := json.Unmarshal([]byte(h.hook(a.Id, "UserPromptSubmit", `{"prompt":"yes"}`)), &out); err != nil {
		t.Fatal(err)
	}
	got := out.HookSpecificOutput
	if got.HookEventName != "UserPromptSubmit" || !strings.Contains(got.AdditionalContext, "itm_0123456789ab") ||
		!strings.Contains(got.AdditionalContext, "aven board close") || !strings.Contains(got.AdditionalContext, "and 22 more") {
		t.Fatalf("context = %+v", got)
	}
	if n := len(got.AdditionalContext); n > 1500 || strings.Contains(got.AdditionalContext, "\n") {
		t.Errorf("context is %d bytes or several lines", n)
	}
	if h.agent(a.Id).Status != avenv1.AgentStatus_AGENT_STATUS_WORKING {
		t.Error("the prompt was not applied")
	}
	h.allowed = false // it could not close them
	if out := h.hook(a.Id, "UserPromptSubmit", `{"prompt":"yes"}`); out != "" {
		t.Errorf("not allowed, printed %q", out)
	}
}

// `avend hook` prints the daemon's answer, and nothing without a daemon.
func TestRunHookPrints(t *testing.T) {
	h := newHookFixture(t)
	srv := rpc.NewTestServer(t)
	h.svc.Register(srv)
	a := h.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	t.Setenv("AVEN_AGENT_ID", a.Id)
	t.Setenv("AVEN_SOCKET", serveUnix(t, srv))
	var out bytes.Buffer
	h.board.own = []*avenv1.BoardItem{{Id: "itm_1", Title: "Cache?"}}
	withStdin(t, `{"prompt":"yes"}`)
	if err := RunHook([]string{"UserPromptSubmit"}, &out); err != nil || !strings.HasPrefix(out.String(), `{"hookSpecificOutput":{"additionalContext":"Open on the user's board`) {
		t.Fatalf("printed %q, %v", out.String(), err)
	}
	out.Reset()
	t.Setenv("AVEN_SOCKET", filepath.Join(t.TempDir(), "gone.sock"))
	t.Setenv(spoolEnv, filepath.Join(t.TempDir(), "spool"))
	withStdin(t, `{"prompt":"yes"}`)
	if err := RunHook([]string{"UserPromptSubmit"}, &out); err != nil || out.Len() != 0 {
		t.Fatalf("no daemon: printed %q, %v", out.String(), err)
	}
}

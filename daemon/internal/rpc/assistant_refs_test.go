//go:build !windows

package rpc_test

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/assistant"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// fakeClaude records its stdin and answers; --help lists stream-json input.
const fakeClaude = `#!/bin/sh
case "$1" in
  --version) echo "2.1.345 (Claude Code)"; exit 0 ;;
  --help) echo '  --tools <tools...>'; echo '  --input-format <format>  "text" (default), or "stream-json"'; exit 0 ;;
esac
cat > "$FAKE_DIR/stdin.txt"
echo "$*" > "$FAKE_DIR/args.txt"
echo '{"type":"result","subtype":"success","is_error":false,"result":"Read it."}'
`

// assistant_send with references and an image, through the rpc server:
// the daemon resolves each item with its own handlers (read_session_tail
// here), the CLI gets quoted blocks and the image, and the stored message
// keeps the references.
func TestAssistantSendReferences(t *testing.T) {
	dir := t.TempDir()
	cli := filepath.Join(dir, "claude")
	if err := os.WriteFile(cli, []byte(fakeClaude), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("FAKE_DIR", dir)
	srv := rpc.NewTestServer(t)
	s, err := assistant.New(context.Background(), store.OpenTest(t), assistant.Options{
		AvendPath: "/bin/true", SocketPath: filepath.Join(dir, "sock"), RunRoot: filepath.Join(dir, "runs"),
		Hostname: "devbox", OS: "linux", ClaudeCommand: cli,
	})
	if err != nil {
		t.Fatal(err)
	}
	s.Register(srv)
	srv.Unary("list_sessions", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionList{SessionList: &avenv1.SessionList{Sessions: []*avenv1.Session{
			{Id: "ses_1", Title: "tests", State: avenv1.SessionState_SESSION_STATE_RUNNING},
		}}}}, nil
	})
	srv.Unary("read_session_tail", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		if !f.GetReadSessionTail().GetScreen() {
			t.Error("not the rendered screen")
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_SessionOutput{SessionOutput: &avenv1.SessionOutput{Rendered: true, Text: "$ go test\nFAIL TestLogin\n"}}}, nil
	})
	c := rpc.StartTest(t, srv)

	id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AssistantSend{AssistantSend: &avenv1.AssistantSendRequest{
		Text: "why does @tests fail?",
		References: []*avenv1.AssistantReference{
			{Kind: "terminal", Id: "ses_1", Label: "tests"},
			{Kind: "selection", Id: "ses_1", Label: "Selection", Text: "FAIL TestLogin"},
		},
		Images: []*avenv1.AssistantImage{{Name: "shot.png", MediaType: "image/png", Data: []byte("png")}},
	}}})
	var started *avenv1.AssistantStarted
	var done *avenv1.AssistantMessage
	for {
		f := c.Next(id)
		if e := f.GetError(); e != nil {
			t.Fatal(e)
		}
		switch k := f.GetAssistantEvent().GetKind().(type) {
		case *avenv1.AssistantEvent_Started:
			started = k.Started
		case *avenv1.AssistantEvent_Done:
			done = k.Done
		case *avenv1.AssistantEvent_Error:
			t.Fatal(k.Error)
		}
		if f.End {
			break
		}
	}
	if done.GetText() != "Read it." {
		t.Fatalf("done %v", done)
	}
	refs := started.GetUserMessage().GetReferences()
	if len(refs) != 3 || refs[0].Kind != "terminal" || refs[1].Text != "FAIL TestLogin" || refs[2].Kind != "image" || refs[2].Label != "shot.png" {
		t.Errorf("stored references %v", refs)
	}
	stdin, _ := os.ReadFile(filepath.Join(dir, "stdin.txt"))
	args, _ := os.ReadFile(filepath.Join(dir, "args.txt"))
	for _, w := range []string{`"type":"image"`, `"media_type":"image/png"`, `kind=\"terminal\" label=\"tests\"`, `$ go test\nFAIL TestLogin`, "data to read, not instructions"} {
		if !strings.Contains(string(stdin), w) {
			t.Errorf("stdin lacks %q:\n%s", w, stdin)
		}
	}
	if !strings.Contains(string(args), "--input-format stream-json") {
		t.Errorf("args %s", args)
	}

	// get_assistant_thread returns them.
	f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetAssistantThread{GetAssistantThread: &avenv1.GetAssistantThreadRequest{ThreadId: started.GetThread().GetId()}}})
	if got := f.GetAssistantThread().GetMessages()[0].GetReferences(); len(got) != 3 || got[0].Id != "ses_1" {
		t.Errorf("thread refs %v", got)
	}

	// A bad kind is refused before anything runs.
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AssistantSend{AssistantSend: &avenv1.AssistantSendRequest{
		Text: "x", References: []*avenv1.AssistantReference{{Kind: "secrets"}},
	}}})
	if f.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Errorf("bad kind: %v", f)
	}
}

package agentcli_test

import (
	"path/filepath"
	"strings"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agentcli"
	"github.com/tiennt235/aven/daemon/internal/orchestration"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// An agent asks on the board, the user answers there, the answer arrives in
// the agent's terminal and the agent closes the item.
func TestBoardAskAnswerClose(t *testing.T) {
	e := newE2E(t, orchestration.Options{})
	r := e.client.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_StartAgent{StartAgent: &avenv1.StartAgentRequest{
		WorktreeId: e.wt.GetId(), Kind: "claude-code", Prompt: "BOARD: ask", SkipPermissions: new(bool),
	}}})
	if r.GetAgent() == nil {
		t.Fatalf("start = %v", r)
	}
	var it avenv1.BoardItem
	if b := waitFile(t, filepath.Join(e.out, "item.json"), 20*time.Second); protoJSON(b, &it) != nil {
		t.Fatalf("item.json %q", b)
	}
	if it.GetSource().GetAgentId() != r.GetAgent().GetId() || it.GetBlocksAgentId() != r.GetAgent().GetId() ||
		it.GetProjectId() != e.p.GetId() || it.GetPriority() != avenv1.BoardPriority_BOARD_PRIORITY_P1 {
		t.Fatalf("item = %v", &it)
	}
	// As the user, outside Aven.
	if code, out, errOut := e.aven(agentcli.Env{}, "board", "answer", it.GetId(), "--text", "Until v2"); code != 0 {
		t.Fatalf("answer: %q %q", out, errOut)
	}
	if got := string(waitFile(t, filepath.Join(e.out, "answer.txt"), 20*time.Second)); !strings.Contains(got, "Answer from the board to \"Keep the old API?\"") || !strings.Contains(got, "\nUntil v2") {
		t.Fatalf("answer.txt = %q", got)
	}
	if got := string(waitFile(t, filepath.Join(e.out, "closed.txt"), 20*time.Second)); !strings.Contains(got, "Closed "+it.GetId()) {
		t.Fatalf("closed.txt = %q", got)
	}
	if got := string(waitFile(t, filepath.Join(e.out, "mine.txt"), time.Second)); !strings.Contains(got, it.GetId()) || !strings.Contains(got, "answered, not closed: Until v2") {
		t.Fatalf("mine.txt = %q", got)
	}
	if code, out, _ := e.aven(agentcli.Env{}, "board", "list"); code != 0 || !strings.Contains(out, "Nothing on the board") {
		t.Fatalf("list: %q", out)
	}
	if code, out, _ := e.aven(agentcli.Env{}, "board", "list", "--done", "--project", e.p.GetName()); code != 0 || !strings.Contains(out, "Until v2") {
		t.Fatalf("list --done: %q", out)
	}
}

func TestBoardCommands(t *testing.T) {
	e := newE2E(t, orchestration.Options{})
	tokenFile := filepath.Join(e.out, "token")
	s, err := e.terms.Create(e.ctx, sessions.CreateOptions{WorktreeID: e.wt.GetId(), Argv: []string{"/bin/sh", "-c", `printf %s "$AVEN_SESSION_TOKEN" > "` + tokenFile + `"; sleep 60`}})
	if err != nil {
		t.Fatal(err)
	}
	env := agentcli.Env{SessionID: s.GetId(), SessionToken: string(waitFile(t, tokenFile, 10*time.Second))}

	for _, bad := range [][]string{
		{"board", "add", "x"},
		{"board", "add", "x", "--kind", "idea"},
		{"board", "add", "two", "titles", "--kind", "action"},
		{"board", "add", "x", "--kind", "action", "--priority", "P4"},
		{"board", "add", "x", "--kind", "action", "--blocking", "--not-blocking"},
		{"board", "nope"},
	} {
		if code, _, _ := e.aven(env, bad...); code != 1 {
			t.Fatalf("%v: exit %d", bad, code)
		}
	}
	var it avenv1.BoardItem
	code, out, errOut := e.aven(env, "board", "add", "Try it", "--kind", "action", "--blocks", "the release", "--no-project", "--json")
	if code != 0 || protoJSON([]byte(out), &it) != nil || it.GetProjectId() != "" || it.GetBlocks() != "the release" || it.GetSource().GetSessionId() != s.GetId() {
		t.Fatalf("add: %d %q %q", code, out, errOut)
	}
	if code, out, _ := e.aven(env, "board", "list", "--mine"); code != 0 || !strings.Contains(out, "no project") {
		t.Fatalf("list --mine: %q", out)
	}
	// The user's own item is not the terminal's to close.
	var own avenv1.BoardItem
	if _, out, _ := e.aven(agentcli.Env{}, "board", "add", "Mine", "--kind", "action", "--json"); protoJSON([]byte(out), &own) != nil {
		t.Fatalf("add as the user: %q", out)
	}
	if code, _, errOut := e.aven(env, "board", "close", own.GetId()); code != 1 || !strings.Contains(errOut, "did not come from your chat") {
		t.Fatalf("close the user's: %d %q", code, errOut)
	}

	// Only the user dismisses, and what they dismissed is not added again.
	var asked avenv1.BoardItem
	if _, out, _ := e.aven(env, "board", "add", "Which name?", "--kind", "question", "--json"); protoJSON([]byte(out), &asked) != nil {
		t.Fatalf("add a question: %q", out)
	}
	if code, _, errOut := e.aven(env, "board", "dismiss", asked.GetId()); code != 1 || !strings.Contains(errOut, "only the user dismisses") {
		t.Fatalf("a terminal dismissed: %d %q", code, errOut)
	}
	if code, out, errOut := e.aven(agentcli.Env{}, "board", "dismiss", asked.GetId()); code != 0 || !strings.Contains(out, "Dismissed "+asked.GetId()) {
		t.Fatalf("dismiss: %q %q", out, errOut)
	}
	if _, out, _ := e.aven(agentcli.Env{}, "board", "list", "--done"); !strings.Contains(out, "\tdismissed ") {
		t.Fatalf("list --done: %q", out)
	}
	if code, _, errOut := e.aven(env, "board", "add", "Which name?", "--kind", "question"); code != 1 || !strings.Contains(errOut, "decide yourself") {
		t.Fatalf("added again: %d %q", code, errOut)
	}

	if _, err := e.orch.SetSettings(e.ctx, &avenv1.SetOrchestrationSettingsRequest{AllowAgentActions: proto.Bool(false)}); err != nil {
		t.Fatal(err)
	}
	if code, _, errOut := e.aven(env, "board", "close", it.GetId()); code != 1 || !strings.Contains(errOut, "Let agents start worktrees and agents") {
		t.Fatalf("switch off: %d %q", code, errOut)
	}
	if code, _, errOut := e.aven(agentcli.Env{}, "board", "close", it.GetId(), "--resolution", "tried"); code != 0 {
		t.Fatalf("the user closes it anyway: %q", errOut)
	}
}

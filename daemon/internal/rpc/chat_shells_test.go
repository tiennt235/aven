package rpc_test

import (
	"context"
	"fmt"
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

// tasksTUI draws Claude Code 2.1.358's footer and its list of background
// tasks, and answers their keys.
type tasksTUI struct {
	transcript string
	tasks      [][2]string // id, command; newest first
	view       string      // "", "focus", "list", "page"
	at         int
	stopped    []string
}

func (u *tasksTUI) screen() string {
	const rule = "────────────────────────────────────────"
	switch u.view {
	case "list":
		rows := ""
		for i, t := range u.tasks {
			mark := " "
			if i == u.at {
				mark = "❯"
			}
			rows += fmt.Sprintf("  %s ● %s   running\n", mark, t[1])
		}
		return rule + "\n  Background\n  tasks\n\n" + rows + "\n      Earlier in this session (0)\n\n  ↑/↓ to navigate · x to stop · enter to view · esc to close"
	case "page":
		return rule + "\n  Words\n  shell\n\n  Status:   running\n  Command:  " + u.tasks[u.at][1] + "\n\n  Output\n  No output yet\n\n  ← to go back · x to stop · enter/space to close · esc to close"
	}
	foot := "  ⏵⏵ bypass permissions on (shift+tab to cycle) · PR #7"
	if n := len(u.tasks); n > 0 {
		foot = fmt.Sprintf("  ⏵⏵ bypass permissions on · PR #7 · %d shells · ⧉ 1 · ↓ to manage", n)
		if n == 1 {
			foot = strings.Replace(foot, "shells", "shell", 1)
		}
		if u.view == "focus" {
			foot = strings.Replace(foot, "↓ to manage", "enter to view tasks", 1)
		}
	}
	return rule + "\n❯ \n" + rule + "\n" + foot
}

func (u *tasksTUI) key(k string) string {
	switch {
	case u.view == "" && k == "\x1b[B":
		u.view = "focus"
	case u.view == "focus" && k == "\x1b[A":
		u.view = ""
	case u.view == "focus" && k == "\r":
		u.at, u.view = 0, "list"
		if len(u.tasks) == 1 {
			u.view = "page"
		}
	case u.view == "list" && k == "\x1b[B":
		u.at = min(u.at+1, len(u.tasks)-1)
	case u.view == "list" && k == "\r":
		u.view = "page"
	case u.view == "page" && k == "\x1b[D":
		u.view = "list"
	case (u.view == "page" || u.view == "list") && k == keyEsc:
		u.view = ""
	case u.view == "page" && k == "x":
		id := u.tasks[u.at][0]
		u.stopped = append(u.stopped, id)
		u.tasks = append(u.tasks[:u.at:u.at], u.tasks[u.at+1:]...)
		u.at, u.view = 0, "list"
		if len(u.tasks) == 0 {
			u.view = ""
		}
		appendLine(u.transcript, `{"type":"queue-operation","operation":"enqueue","content":"<task-notification>\n<task-id>`+id+`</task-id>\n<status>killed</status>\n</task-notification>"}`)
	default:
		return "unexpected key " + fmt.Sprintf("%q in %q", k, u.view)
	}
	return u.screen()
}

func appendLine(path, line string) {
	f, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY|os.O_CREATE, 0o600)
	if err != nil {
		panic(err)
	}
	defer f.Close()
	_, _ = f.WriteString(line + "\n")
}

func shellRecords(dir, id, command string) string {
	return fmt.Sprintf(`{"type":"assistant","timestamp":"2026-12-30T05:11:14Z","message":{"id":"m%[1]s","content":[{"type":"tool_use","id":"t%[1]s","name":"Bash","input":{"command":"%[2]s","description":"Runs %[1]s","run_in_background":true}}]}}
{"type":"user","timestamp":"2026-12-30T05:11:15Z","toolUseResult":{"backgroundTaskId":"%[1]s","backgroundOutputPath":%[3]q},"message":{"content":[{"type":"tool_result","tool_use_id":"t%[1]s","content":"Command running in background with ID: %[1]s."}]}}`, id, command, filepath.Join(dir, id+".output"))
}

func shellsFixture(t *testing.T) (*tasksTUI, *chatTerms, *avenv1.Agent, *rpc.TestClient) {
	t.Helper()
	dir := t.TempDir()
	a := idleClaude("agt_1")
	a.TranscriptPath, a.Cwd = filepath.Join(dir, "s.jsonl"), dir
	for _, s := range [][2]string{{"b1", "sleep 1"}, {"b2", "sleep 9"}, {"b3", "sleep 9"}} {
		appendLine(a.TranscriptPath, shellRecords(dir, s[0], s[1]))
	}
	appendLine(a.TranscriptPath, `{"type":"assistant","timestamp":"2026-12-30T05:12:00Z","message":{"id":"m9","content":[{"type":"tool_use","id":"t9","name":"mcp__claude-artifacts__publish_files","input":{}}]}}
{"type":"user","timestamp":"2026-12-30T05:12:01Z","message":{"content":[{"type":"tool_result","tool_use_id":"t9","content":[{"type":"text","text":"{\"read\":\"owner\",\"title\":\"Draft\",\"url\":\"https://claude.ai/artifact/AAA\"}"}]}]}}`)
	ui := &tasksTUI{transcript: a.TranscriptPath, tasks: [][2]string{{"b3", "sleep 9"}, {"b2", "sleep 9"}, {"b1", "sleep 1"}}}
	terms := &chatTerms{screen: ui.screen()}
	terms.onWrite = ui.key
	srv := rpc.NewTestServer(t)
	chat.New(&chatAgents{m: map[string]*avenv1.Agent{a.Id: a}}, terms, events.New(), chat.Options{
		Poll: 10 * time.Millisecond, ScreenEvery: 10 * time.Millisecond, ModeStep: 8 * time.Millisecond,
		OriginRepo: func(_ context.Context, d string) string {
			if d == dir {
				return "o/r"
			}
			return ""
		},
	}).Register(srv)
	return ui, terms, a, rpc.StartDeviceTest(t, srv, rpc.Origin{Remote: true, DeviceID: "dev_1", Address: "100.64.0.2"})
}

func stopShell(id string) *avenv1.ClientFrame {
	return &avenv1.ClientFrame{Call: &avenv1.ClientFrame_StopAgentShell{StopAgentShell: &avenv1.StopAgentShellRequest{AgentId: "agt_1", ShellId: id}}}
}

// watch_agent_chat carries the footer's items with the transcript's details,
// and stop_agent_shell stops the shell asked for, also the older of two that
// read the same, leaving the terminal at its prompt.
func TestAgentShells(t *testing.T) {
	ui, terms, _, c := shellsFixture(t)
	w := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
	st := nextChat(t, c, w).State
	var ids []string
	for _, s := range st.Shells {
		ids = append(ids, s.Id)
	}
	if st.RunningShells != 3 || strings.Join(ids, ",") != "b3,b2,b1" {
		t.Fatalf("shells: %d %v", st.RunningShells, st.Shells)
	}
	if s := st.Shells[0]; s.Command != "sleep 9" || s.Description != "Runs b3" || s.StartedAtUnixMs == 0 {
		t.Errorf("shell: %v", s)
	}
	if pr := st.PullRequest; pr.GetNumber() != 7 || pr.GetUrl() != "https://github.com/o/r/pull/7" {
		t.Errorf("pull request: %v", pr)
	}
	if a := st.Artifacts; st.PublishedArtifacts != 1 || len(a) != 1 || a[0].Title != "Draft" || a[0].Audience != "owner" {
		t.Errorf("artifacts: %d %v", st.PublishedArtifacts, a)
	}

	for i, id := range []string{"b2", "b1", "b3"} {
		if r := c.Call(stopShell(id)); r.GetError() != nil {
			t.Fatalf("stopping %s: %v (typed %q)", id, r.GetError(), terms.took())
		}
		if got := ui.stopped; len(got) != i+1 || got[i] != id {
			t.Fatalf("stopped %v, want %s last", got, id)
		}
		if ui.view != "" {
			t.Fatalf("left in %q", ui.view)
		}
	}
	for st.RunningShells != 0 {
		if s := nextChat(t, c, w).State; s != nil {
			st = s
		}
	}
	if len(st.Shells) != 0 {
		t.Errorf("shells left: %v", st.Shells)
	}
	if r := c.Call(stopShell("b2")); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Errorf("stopping it twice: %v", r)
	}
	c.Cancel(w)
}

// The chat's count follows a stop at once, without the terminal shown: also
// while the footer still counts the shell.
func TestStoppedShellLeavesTheChat(t *testing.T) {
	_, _, a, c := shellsFixture(t)
	w := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_WatchAgentChat{WatchAgentChat: &avenv1.WatchAgentChatRequest{AgentId: "agt_1"}}})
	if st := nextChat(t, c, w).State; st.RunningShells != 3 {
		t.Fatalf("shells: %d", st.RunningShells)
	}
	// The screen stays as it is; only the transcript says that b2 ended.
	appendLine(a.TranscriptPath, `{"type":"queue-operation","operation":"enqueue","content":"<task-notification>\n<task-id>b2</task-id>\n<status>killed</status>\n</task-notification>"}`)
	for {
		st := nextChat(t, c, w).State
		if st == nil {
			continue
		}
		if st.RunningShells != 2 || len(st.Shells) != 2 {
			t.Fatalf("after b2 ended: %d counted, %v", st.RunningShells, st.Shells)
		}
		break
	}
	c.Cancel(w)
}

// Nothing is typed when the terminal cannot take it, and x is not pressed
// when the list does not have the shell.
func TestStopAgentShellRefusals(t *testing.T) {
	refused := avenv1.ErrorCode_ERROR_CODE_FAILED_PRECONDITION
	_, terms, a, c := shellsFixture(t)
	terms.draft = true
	if r := c.Call(stopShell("b1")); r.GetError().GetCode() != refused || len(terms.took()) != 0 {
		t.Errorf("unsent text: %v", r)
	}
	terms.draft = false
	a.Status = avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
	if r := c.Call(stopShell("b1")); r.GetError().GetCode() != refused || len(terms.took()) != 0 {
		t.Errorf("needs input: %v", r)
	}
	if r := c.Call(stopShell("nope")); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Errorf("unknown shell: %v", r)
	}

	ui, terms, _, c := shellsFixture(t)
	ui.tasks = [][2]string{{"m1", "watch something"}, {"b3", "sleep 9"}}
	terms.screen = ui.screen()
	if r := c.Call(stopShell("b1")); r.GetError().GetCode() != refused {
		t.Errorf("not in the list: %v", r)
	}
	if typed := strings.Join(terms.took(), " "); strings.Contains(typed, "write:x") || ui.view != "" || len(ui.stopped) != 0 {
		t.Errorf("typed %q, left in %q, stopped %v", typed, ui.view, ui.stopped)
	}
}

// read_agent_shell answers the end of the output as text.
func TestReadAgentShell(t *testing.T) {
	_, _, a, c := shellsFixture(t)
	read := func(id string, n uint32) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReadAgentShell{ReadAgentShell: &avenv1.ReadAgentShellRequest{AgentId: "agt_1", ShellId: id, MaxBytes: n}}})
	}
	out := filepath.Join(a.Cwd, "b1.output")
	if err := os.WriteFile(out, []byte("first line\n\x1b[32mok\x1b[0m built\n 10%\r 50%\r100% done\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := read("b1", 0).GetChatShellOutput(); got.GetText() != "first line\nok built\n100% done" || got.GetCut() || got.GetSize() == 0 {
		t.Errorf("whole: %v", got)
	}
	if got := read("b1", 24).GetChatShellOutput(); got.GetText() != "100% done" || !got.GetCut() {
		t.Errorf("end: %v", got)
	}
	// Not written yet, unknown, and a link to another file.
	secret := filepath.Join(a.Cwd, "secret")
	_ = os.WriteFile(secret, []byte("s"), 0o600)
	_ = os.Symlink(secret, filepath.Join(a.Cwd, "b3.output"))
	for _, id := range []string{"b2", "nope", "b3"} {
		if r := read(id, 0); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
			t.Errorf("%s: %v", id, r)
		}
	}
}

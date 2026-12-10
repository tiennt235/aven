package agents

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// codexNotifyEvent is the event name `avend hook` reports for Codex's
// notify program; the payload's "type" says what happened. Per Codex's
// docs (UNVERIFIED: no codex binary checked) the only type is
// "agent-turn-complete": nothing for approvals, errors or sub-agents.
const codexNotifyEvent = "codex-notify"

// hookPayload holds the fields Aven reads from Claude Code hook input and
// Codex notify JSON. Everything else is ignored. Field names were checked
// against the hook input Claude Code 2.1.335 builds (its bundled code), not
// only its docs.
type hookPayload struct {
	TranscriptPath string `json:"transcript_path"`
	// Claude Code's conversation id (claude 2.1.x hook input), used by
	// restart_agent's --resume.
	SessionID string `json:"session_id"`
	Message   string `json:"message"`   // Notification, Elicitation
	Type      string `json:"type"`      // Codex: "agent-turn-complete"
	ToolName  string `json:"tool_name"` // PermissionRequest, PostToolUseFailure
	// StopFailure: error is a code ("rate_limit", "overloaded",
	// "authentication_failed", ...), error_details the API's message and
	// last_assistant_message the text the CLI showed. PostToolUseFailure:
	// error is the tool's error text.
	Error                string `json:"error"`
	ErrorDetails         string `json:"error_details"`
	LastAssistantMessage string `json:"last_assistant_message"`
	MCPServerName        string `json:"mcp_server_name"` // Elicitation
	// SessionEnd: "clear", "resume", "logout", "prompt_input_exit" or
	// "other". UNVERIFIED: which exits report "other" (taken to mean the
	// CLI is quitting).
	Reason string `json:"reason"`
}

// maxDetail bounds the status detail a hook sets, in runes.
const maxDetail = 300

// ReportHook applies a hook an agent CLI fired (via `avend hook`) to the
// agent's status. Unknown events are ignored; unknown agents are NOT_FOUND.
//
// Claude Code events (registered in claudeHookEvents):
//   - SessionStart: IDLE once the CLI is up; resets the sub-agent count.
//   - UserPromptSubmit, PreToolUse: WORKING (clears any detail).
//   - PostToolUseFailure: still WORKING, the tool's error as detail.
//   - Notification, PermissionRequest, Elicitation: NEEDS_INPUT.
//   - ElicitationResult: back to WORKING when the elicitation was the wait.
//   - Stop: IDLE.
//   - StopFailure: ERROR with the failure text. The CLI is still running, so
//     later hooks (the user's next prompt) bring it back, unlike other ERRORs.
//   - SubagentStart / SubagentStop: running_subagents up / down.
//   - SessionEnd: DONE, except for /clear and resume (the CLI goes on).
func (s *Service) ReportHook(ctx context.Context, agentID, event string, payload []byte) error {
	var p hookPayload
	if len(payload) > 0 {
		// A malformed payload still carries the event name; use that.
		_ = json.Unmarshal(payload, &p)
	}
	_, err := s.update(ctx, agentID, func(a *avenv1.Agent) {
		if !s.live(a) {
			return
		}
		// From here on hooks, not the startup quiet timer, drive status.
		s.markHooked(agentID)
		set := func(st avenv1.AgentStatus, detail string) { a.Status, a.StatusDetail = st, clip(detail) }
		switch event {
		case "SessionStart":
			if p.TranscriptPath != "" {
				a.TranscriptPath = p.TranscriptPath
			}
			a.RunningSubagents = 0
			if p.SessionID != "" {
				a.CliSessionId = p.SessionID
			}
			// The CLI is up and waiting for a prompt (a prompt given at
			// start follows as UserPromptSubmit). This also ends the
			// startup wait (e.g. the folder-trust prompt was answered).
			if a.Status == avenv1.AgentStatus_AGENT_STATUS_STARTING ||
				a.Status == avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT && a.StatusDetail == startWaitDetail {
				set(avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
			}
		case "UserPromptSubmit", "PreToolUse":
			set(avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
		case "PostToolUseFailure":
			detail := p.Error
			if p.ToolName != "" {
				detail = p.ToolName + " failed: " + firstLine(p.Error)
			}
			set(avenv1.AgentStatus_AGENT_STATUS_WORKING, detail)
		case "Notification":
			set(avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, p.Message)
		case "PermissionRequest":
			detail := "Claude needs your permission"
			if p.ToolName != "" {
				detail += " to use " + p.ToolName
			}
			set(avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, detail)
		case "Elicitation":
			detail := p.Message
			if detail == "" {
				detail = "An MCP server asks for input"
			}
			if p.MCPServerName != "" {
				detail = p.MCPServerName + ": " + detail
			}
			set(avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, detail)
			s.setEliciting(agentID, true)
		case "ElicitationResult":
			if s.setEliciting(agentID, false) && a.Status == avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT {
				set(avenv1.AgentStatus_AGENT_STATUS_WORKING, "")
			}
		case "Stop":
			set(avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
		case "StopFailure":
			detail := firstNonEmpty(p.LastAssistantMessage, p.ErrorDetails, p.Error, "the turn ended with an API error")
			set(avenv1.AgentStatus_AGENT_STATUS_ERROR, detail)
		case "SubagentStart":
			a.RunningSubagents++
		case "SubagentStop":
			if a.RunningSubagents > 0 {
				a.RunningSubagents--
			}
		case "SessionEnd":
			if p.Reason != "clear" && p.Reason != "resume" {
				set(avenv1.AgentStatus_AGENT_STATUS_DONE, "")
				a.RunningSubagents = 0
			}
		case codexNotifyEvent:
			if p.Type == "agent-turn-complete" {
				set(avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
			}
		}
		// Still ERROR here means a StopFailure set it (now or before).
		s.setHookFailed(agentID, a.Status == avenv1.AgentStatus_AGENT_STATUS_ERROR)
	})
	return err
}

// clip shortens a status detail to its first maxDetail runes.
func clip(s string) string {
	s = strings.TrimSpace(s)
	if r := []rune(s); len(r) > maxDetail {
		return strings.TrimSpace(string(r[:maxDetail-1])) + "…"
	}
	return s
}

func firstLine(s string) string {
	line, _, _ := strings.Cut(strings.TrimSpace(s), "\n")
	return line
}

func firstNonEmpty(ss ...string) string {
	for _, s := range ss {
		if s = strings.TrimSpace(s); s != "" {
			return s
		}
	}
	return ""
}

const (
	maxHookPayload = 1 << 20
	stdinWait      = time.Second
	reportTimeout  = 2 * time.Second
)

// RunHook implements `avend hook <event>`: it reads the hook JSON on
// stdin (for codex-notify, the last argument) and reports it to the daemon
// (report_agent_hook), using AVEN_AGENT_ID and AVEN_SOCKET from the
// environment. When the daemon cannot be reached it appends the event to
// the spool at AVEN_HOOK_SPOOL instead, for the daemon to replay. It prints
// nothing and returns quickly, so it never blocks or changes the agent's
// behaviour; outside an Aven agent it does nothing.
func RunHook(args []string) error {
	agentID, sock := os.Getenv("AVEN_AGENT_ID"), os.Getenv("AVEN_SOCKET")
	if agentID == "" || sock == "" || len(args) == 0 {
		return nil
	}
	event := args[0]
	var payload []byte
	if event == codexNotifyEvent {
		if len(args) > 1 {
			payload = []byte(args[len(args)-1])
		}
	} else {
		payload = readStdin(os.Stdin)
	}
	ctx, cancel := context.WithTimeout(context.Background(), reportTimeout)
	defer cancel()
	err := report(ctx, sock, &avenv1.ReportAgentHookRequest{AgentId: agentID, Event: event, PayloadJson: payload})
	if spool := os.Getenv(spoolEnv); errors.Is(err, errUnreachable) && spool != "" {
		// Only when the call never reached the daemon: one that failed
		// later may have been applied already.
		return appendSpool(spool, spoolEntry{AgentID: agentID, Event: event, Payload: payload, TimeUnixMs: time.Now().UnixMilli()})
	}
	return err
}

// errUnreachable wraps report errors from before the daemon got the call,
// or from a daemon that closed for a hand-off without running it.
var errUnreachable = errors.New("daemon unreachable")

// readStdin returns the hook input, or nil when stdin is a terminal, takes
// longer than stdinWait, or exceeds maxHookPayload.
func readStdin(f *os.File) []byte {
	if f == nil {
		return nil
	}
	if fi, err := f.Stat(); err != nil || fi.Mode()&os.ModeCharDevice != 0 {
		return nil
	}
	done := make(chan []byte, 1)
	go func() {
		b, err := io.ReadAll(io.LimitReader(f, maxHookPayload+1))
		if err != nil || len(b) > maxHookPayload {
			b = nil
		}
		done <- b
	}()
	select {
	case b := <-done:
		return b
	case <-time.After(stdinWait):
		return nil // the reader goroutine ends with the process
	}
}

// report sends one report_agent_hook call to the daemon at sock and waits
// for its reply.
func report(ctx context.Context, sock string, req *avenv1.ReportAgentHookRequest) error {
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return rpc.DialLocal(ctx, sock)
		},
	}}
	ws, _, err := websocket.Dial(ctx, "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		return fmt.Errorf("%w: %w", errUnreachable, err)
	}
	defer ws.CloseNow()

	const id = 1
	b, err := proto.Marshal(&avenv1.ClientFrame{Id: id, Call: &avenv1.ClientFrame_ReportAgentHook{ReportAgentHook: req}})
	if err != nil {
		return err
	}
	if err := ws.Write(ctx, websocket.MessageBinary, b); err != nil {
		return err
	}
	for {
		_, b, err := ws.Read(ctx)
		if websocket.CloseStatus(err) == rpc.StatusServiceRestart {
			// Stopped for a hand-off before running the call (it answers
			// calls it ran before closing so): the next build replays it.
			return fmt.Errorf("%w: %w", errUnreachable, err)
		}
		if err != nil {
			return err
		}
		f := &avenv1.ServerFrame{}
		if err := proto.Unmarshal(b, f); err != nil {
			return err
		}
		if f.Id != id || !f.End {
			continue
		}
		if e := f.GetError(); e != nil {
			return errors.New(e.GetMessage())
		}
		ws.Close(websocket.StatusNormalClosure, "")
		return nil
	}
}

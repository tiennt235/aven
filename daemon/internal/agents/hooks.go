package agents

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// codexNotifyEvent is the event name `avend hook` reports for Codex's
// notify program; the payload's "type" says what happened.
const codexNotifyEvent = "codex-notify"

// hookPayload holds the fields Aven reads from Claude Code hook input and
// Codex notify JSON. Everything else is ignored.
type hookPayload struct {
	TranscriptPath string `json:"transcript_path"`
	Message        string `json:"message"`
	Type           string `json:"type"` // Codex: "agent-turn-complete"
}

// ReportHook applies a hook an agent CLI fired (via `avend hook`) to the
// agent's status. Unknown events are ignored; unknown agents are NOT_FOUND.
func (s *Service) ReportHook(ctx context.Context, agentID, event string, payload []byte) error {
	var p hookPayload
	if len(payload) > 0 {
		// A malformed payload still carries the event name; use that.
		_ = json.Unmarshal(payload, &p)
	}
	_, err := s.update(ctx, agentID, func(a *avenv1.Agent) {
		if isFinal(a.Status) {
			return
		}
		// From here on hooks, not the startup quiet timer, drive status.
		s.markHooked(agentID)
		set := func(st avenv1.AgentStatus, detail string) { a.Status, a.StatusDetail = st, detail }
		switch event {
		case "SessionStart":
			if p.TranscriptPath != "" {
				a.TranscriptPath = p.TranscriptPath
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
		case "Notification":
			set(avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, p.Message)
		case "Stop":
			set(avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
		case codexNotifyEvent:
			if p.Type == "agent-turn-complete" {
				set(avenv1.AgentStatus_AGENT_STATUS_IDLE, "")
			}
		}
	})
	return err
}

const (
	maxHookPayload = 1 << 20
	stdinWait      = time.Second
	reportTimeout  = 2 * time.Second
)

// RunHook implements `avend hook <event>`: it reads the hook JSON on
// stdin (for codex-notify, the last argument) and reports it to the daemon
// (report_agent_hook), using AVEN_AGENT_ID and AVEN_SOCKET from the
// environment. It prints nothing and returns quickly, so it never blocks
// or changes the agent's behaviour; outside an Aven agent it does nothing.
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
	return report(ctx, sock, &avenv1.ReportAgentHookRequest{AgentId: agentID, Event: event, PayloadJson: payload})
}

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
			return (&net.Dialer{}).DialContext(ctx, "unix", sock)
		},
	}}
	ws, _, err := websocket.Dial(ctx, "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		return err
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

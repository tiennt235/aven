package assistant

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const (
	// maxInputChars caps one user message.
	maxInputChars = 20000
	// maxResultChars caps one tool result sent to the model.
	maxResultChars = 60000
)

// run is one live CLI invocation for a thread. Its token authorizes
// `avend mcp` tool calls; it is forgotten (revoked) when the run ends.
type run struct {
	id, threadID, token string
	ctx                 context.Context
	cancel              context.CancelFunc
	done                chan struct{}
	ctxInfo             *avenv1.AssistantContext

	emitMu sync.Mutex
	emit   func(*avenv1.AssistantEvent) error

	toolsMu sync.Mutex
	tools   []*avenv1.AssistantToolCall
}

func (r *run) send(e *avenv1.AssistantEvent) {
	e.ThreadId, e.RunId = r.threadID, r.id
	r.emitMu.Lock()
	defer r.emitMu.Unlock()
	// A client that went away cancels the run; nothing to report then.
	_ = r.emit(e)
}

func newToken() string {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

// Send runs one turn: it stores the user's message, runs the CLI and
// streams its events to emit, then stores the answer. It returns when the
// run ends; cancelling ctx kills the CLI.
func (s *Service) Send(ctx context.Context, req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
	text := strings.TrimSpace(req.GetText())
	if text == "" {
		return rpc.InvalidArgument("text is required")
	}
	if utf8.RuneCountInString(text) > maxInputChars {
		return rpc.InvalidArgument("message is longer than %d characters", maxInputChars)
	}
	st, err := s.Settings(ctx)
	if err != nil {
		return err
	}

	var th *avenv1.AssistantThread
	if id := req.GetThreadId(); id != "" {
		if th, err = s.thread(ctx, id); err != nil {
			return err
		}
	} else if th, err = s.createThread(ctx, text, st.Cli); err != nil {
		return err
	}

	runCtx, cancel := context.WithTimeout(ctx, s.opts.RunTimeout)
	defer cancel()
	r := &run{
		id: ids.New("arun"), threadID: th.Id, token: newToken(),
		ctx: runCtx, cancel: cancel, done: make(chan struct{}),
		ctxInfo: req.GetContext(), emit: emit,
	}
	s.mu.Lock()
	if s.byThread[th.Id] != nil {
		s.mu.Unlock()
		return rpc.AlreadyExists("a reply is already running in this thread; stop it first")
	}
	s.byThread[th.Id], s.byID[r.id] = r, r
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.byThread, th.Id)
		delete(s.byID, r.id)
		s.mu.Unlock()
		close(r.done)
	}()

	// History before this message, then the message itself.
	history, err := s.messages(ctx, th.Id, historyMessages)
	if err != nil {
		return err
	}
	user, err := s.addMessage(ctx, th.Id, "user", text, nil, st.Cli)
	if err != nil {
		return err
	}
	th.UpdatedAtUnixMs, th.Cli, th.Running = user.CreatedAtUnixMs, st.Cli, true
	r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Started{Started: &avenv1.AssistantStarted{Thread: th, UserMessage: user}}})

	answer, runErr := s.execute(r, st, history, text)
	r.toolsMu.Lock()
	tools := r.tools
	r.toolsMu.Unlock()

	// Store what was said even when the run was stopped or failed, so the
	// thread shows what the user saw. A deleted thread is not an error.
	store := context.WithoutCancel(ctx)
	var msg *avenv1.AssistantMessage
	if strings.TrimSpace(answer) != "" || len(tools) > 0 {
		var err error
		if msg, err = s.addMessage(store, th.Id, "assistant", answer, tools, ""); err != nil && !isNotFound(err) {
			return err
		}
	}
	switch {
	case runErr == nil && msg != nil:
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: msg}})
	case runErr == nil:
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: &avenv1.AssistantMessage{Role: "assistant"}}})
	case errors.Is(ctx.Err(), context.Canceled):
		return ctx.Err() // stopped by the client
	case errors.Is(runCtx.Err(), context.DeadlineExceeded):
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Error{Error: fmt.Sprintf("the reply took longer than %v and was stopped", s.opts.RunTimeout)}})
	default:
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Error{Error: runErr.Error()}})
	}
	return nil
}

func isNotFound(err error) bool {
	var e *rpc.Error
	return errors.As(err, &e) && e.Code == avenv1.ErrorCode_ERROR_CODE_NOT_FOUND
}

// liveRun returns the run whose id and token match, or nil.
func (s *Service) liveRun(id, token string) *run {
	s.mu.Lock()
	r := s.byID[id]
	s.mu.Unlock()
	if r == nil || token == "" || subtle.ConstantTimeCompare([]byte(r.token), []byte(token)) != 1 {
		return nil
	}
	if r.ctx.Err() != nil {
		return nil
	}
	return r
}

// ToolCall runs one tool for a live run (from `avend mcp`). Tool failures
// are results with is_error, so the model can recover; a call outside a
// live run, or with a wrong token, is refused.
func (s *Service) ToolCall(ctx context.Context, req *avenv1.AssistantToolCallRequest) (*avenv1.AssistantToolResult, error) {
	r := s.liveRun(req.GetRunId(), req.GetToken())
	if r == nil {
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "no live assistant run %q: tools only work during a run", req.GetRunId())
	}
	t := toolByName(req.GetTool())
	if t == nil {
		return &avenv1.AssistantToolResult{Text: fmt.Sprintf("unknown tool %q", req.GetTool()), IsError: true}, nil
	}
	args := json.RawMessage(req.GetArgumentsJson())
	if len(strings.TrimSpace(string(args))) == 0 {
		args = json.RawMessage("{}")
	}
	// The call ends with the run or the `avend mcp` request, whichever is first.
	callCtx, cancel := context.WithTimeout(r.ctx, toolTimeout)
	defer cancel()
	stop := context.AfterFunc(ctx, cancel)
	defer stop()

	out, summary, err := t.run(callCtx, &toolEnv{s: s, run: r}, args)
	res := &avenv1.AssistantToolResult{}
	if err != nil {
		res.Text, res.IsError = toolErrorText(err), true
		summary = t.name + " failed"
	} else {
		b, err := json.Marshal(out)
		if err != nil {
			return nil, err
		}
		res.Text = capText(string(b), maxResultChars)
	}
	call := &avenv1.AssistantToolCall{Name: t.name, ArgumentsJson: compactJSON(args), Summary: summary, IsError: res.IsError}
	r.toolsMu.Lock()
	r.tools = append(r.tools, call)
	r.toolsMu.Unlock()
	r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Tool{Tool: call}})
	return res, nil
}

const toolTimeout = 30 * time.Second

func toolErrorText(err error) string {
	var e *rpc.Error
	if errors.As(err, &e) {
		return e.Message
	}
	return err.Error()
}

func compactJSON(b json.RawMessage) string {
	var v any
	if json.Unmarshal(b, &v) != nil {
		return ""
	}
	out, _ := json.Marshal(v)
	if string(out) == "{}" {
		return ""
	}
	return capText(string(out), 2000)
}

// capText cuts s to at most n bytes on a rune boundary, saying so.
func capText(s string, n int) string {
	if len(s) <= n {
		return s
	}
	cut := n
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut] + fmt.Sprintf("… [truncated: %d of %d bytes shown]", cut, len(s))
}

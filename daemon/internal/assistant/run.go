package assistant

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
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
//
// A run does not belong to the stream that started it: its events go to a
// log that any number of watchers follow (assistant_send's own stream,
// watch_assistant_thread from a reload or another window), and a watcher
// going away changes nothing. Only stop, delete or the timeout end it
// early.
type run struct {
	id, threadID, token string
	ctx                 context.Context
	cancel              context.CancelFunc
	done                chan struct{}
	ctxInfo             *avenv1.AssistantContext
	// seq the run's assistant message gets; actions are stored under it.
	seq uint32
	// attached is the user turn's attachments part (refs.go); images go to
	// the CLI as images.
	attached string
	images   []*avenv1.AssistantImage
	// panel: the app's panel sent the message, so run_command may skip the
	// card (commands.go).
	panel bool
	// stopped: ended by stop_assistant_run or delete, not by the CLI.
	stopped atomic.Bool

	logMu sync.Mutex
	log   []*avenv1.AssistantEvent
	ended bool
	// wake is closed (and replaced) whenever log grows or the run ends.
	wake chan struct{}

	toolsMu sync.Mutex
	tools   []*avenv1.AssistantToolCall
	// calls counts running tool calls; none starts once closing is set
	// (both under toolsMu). finish waits for them, so a command that was
	// cut off is in the stored message too.
	calls   sync.WaitGroup
	closing bool
}

func newRun(threadID string, ctx context.Context, cancel context.CancelFunc, info *avenv1.AssistantContext) *run {
	return &run{
		id: ids.New("arun"), threadID: threadID, token: newToken(),
		ctx: ctx, cancel: cancel, done: make(chan struct{}), ctxInfo: info,
		wake: make(chan struct{}),
	}
}

// send appends e to the run's log for every watcher.
func (r *run) send(e *avenv1.AssistantEvent) {
	e.ThreadId, e.RunId = r.threadID, r.id
	r.logMu.Lock()
	defer r.logMu.Unlock()
	if r.ended {
		return
	}
	r.log = append(r.log, e)
	close(r.wake)
	r.wake = make(chan struct{})
}

// end closes the log: watchers get what is left, then return.
func (r *run) end() {
	r.logMu.Lock()
	defer r.logMu.Unlock()
	if !r.ended {
		r.ended = true
		close(r.wake)
	}
}

// follow sends the run's events from the first one, then live ones, until
// the run ends (nil) or ctx is done (its error). emit failing stops it.
func (r *run) follow(ctx context.Context, emit func(*avenv1.AssistantEvent) error) error {
	next := 0
	for {
		r.logMu.Lock()
		evs, ended, wake := r.log[next:], r.ended, r.wake
		r.logMu.Unlock()
		for _, e := range evs {
			if err := emit(e); err != nil {
				return err
			}
		}
		next += len(evs)
		if ended {
			return nil
		}
		select {
		case <-wake:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
}

func newToken() string {
	var b [32]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(err)
	}
	return hex.EncodeToString(b[:])
}

// Send starts one turn: it stores the user's message, starts the CLI and
// streams the run's events to emit until the run ends. The run does not
// depend on ctx: when the client goes away, Send returns and the run goes
// on (Watch re-attaches; Stop ends it).
func (s *Service) Send(ctx context.Context, req *avenv1.AssistantSendRequest, emit func(*avenv1.AssistantEvent) error) error {
	r, err := s.start(ctx, req)
	if err != nil {
		return err
	}
	return r.follow(ctx, emit)
}

// start validates the message, registers the run and starts it in the
// background.
func (s *Service) start(ctx context.Context, req *avenv1.AssistantSendRequest) (*run, error) {
	text := strings.TrimSpace(req.GetText())
	refs, images := req.GetReferences(), req.GetImages()
	if text == "" && len(refs) == 0 && len(images) == 0 {
		return nil, rpc.InvalidArgument("text is required")
	}
	if utf8.RuneCountInString(text) > maxInputChars {
		return nil, rpc.InvalidArgument("message is longer than %d characters", maxInputChars)
	}
	if err := checkAttachments(refs, images); err != nil {
		return nil, err
	}
	st, err := s.Settings(ctx)
	if err != nil {
		return nil, err
	}
	if len(images) > 0 {
		if err := s.imageSupport(ctx, st.Cli); err != nil {
			return nil, err
		}
	}
	title := text
	if title == "" {
		var labels []string
		for _, r := range storedRefs(refs, images) {
			labels = append(labels, r.Label)
		}
		title = "About " + strings.Join(labels, ", ")
	}

	var th *avenv1.AssistantThread
	if id := req.GetThreadId(); id != "" {
		if th, err = s.thread(ctx, id); err != nil {
			return nil, err
		}
	} else if th, err = s.createThread(ctx, title, st.Cli); err != nil {
		return nil, err
	}

	runCtx, cancel := context.WithTimeout(context.Background(), s.opts.RunTimeout)
	r := newRun(th.Id, runCtx, cancel, req.GetContext())
	r.panel = fromPanel(ctx)
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		cancel()
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "the daemon is shutting down")
	}
	if s.byThread[th.Id] != nil {
		s.mu.Unlock()
		cancel()
		return nil, rpc.AlreadyExists("a reply is already running in this thread; stop it first")
	}
	s.byThread[th.Id], s.byID[r.id] = r, r
	s.mu.Unlock()
	abort := func(err error) (*run, error) {
		s.forget(r)
		r.end()
		close(r.done)
		cancel()
		return nil, err
	}

	// History before this message (with what became of its actions), then
	// the message itself.
	history, err := s.messages(ctx, th.Id, historyMessages)
	if err != nil {
		return abort(err)
	}
	acts, err := s.actions(ctx, th.Id)
	if err != nil {
		return abort(err)
	}
	// Attached items are read now, so the stored message carries their notes.
	r.attached = attachmentBlocks(s.resolveRefs(ctx, refs, req.GetContext()), newToken()[:12])
	r.images = images
	user, err := s.addMessage(ctx, th.Id, "user", text, nil, storedRefs(refs, images), st.Cli)
	if err != nil {
		return abort(err)
	}
	r.seq = user.Seq + 1
	th.UpdatedAtUnixMs, th.Cli, th.Running = user.CreatedAtUnixMs, st.Cli, true
	r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Started{Started: &avenv1.AssistantStarted{Thread: th, UserMessage: user}}})
	s.publishThread(th)
	go s.finish(r, st, history, acts, text)
	return r, nil
}

// finish runs the CLI, stores what was said and ends the run.
func (s *Service) finish(r *run, st *avenv1.AssistantSettings, history []*avenv1.AssistantMessage, acts []*avenv1.AssistantAction, text string) {
	defer r.cancel()
	answer, runErr := s.execute(r, st, history, acts, text)
	timedOut := errors.Is(r.ctx.Err(), context.DeadlineExceeded)
	r.toolsMu.Lock()
	r.closing = true
	r.toolsMu.Unlock()
	r.cancel() // ends calls the CLI left behind
	r.calls.Wait()
	r.toolsMu.Lock()
	tools := r.tools
	r.toolsMu.Unlock()

	// Store what was said even when the run was stopped or failed, so the
	// thread shows what the user saw. A deleted thread is not an error.
	ctx := context.Background()
	var msg *avenv1.AssistantMessage
	var storeErr error
	if strings.TrimSpace(answer) != "" || len(tools) > 0 {
		if msg, storeErr = s.addMessage(ctx, r.threadID, "assistant", answer, tools, nil, ""); isNotFound(storeErr) {
			storeErr = nil
		}
	}
	// Forget the run before its last event, so a client that sees it can
	// send the next message at once.
	s.forget(r)
	switch {
	case storeErr != nil:
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Error{Error: "could not store the reply: " + storeErr.Error()}})
	case r.stopped.Load():
		if msg == nil {
			msg = &avenv1.AssistantMessage{Role: "assistant"}
		}
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Stopped{Stopped: msg}})
	case runErr == nil && msg != nil:
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: msg}})
	case runErr == nil:
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Done{Done: &avenv1.AssistantMessage{Role: "assistant"}}})
	case timedOut:
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Error{Error: fmt.Sprintf("the reply took longer than %v and was stopped", s.opts.RunTimeout)}})
	default:
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Error{Error: runErr.Error()}})
	}
	r.end()
	close(r.done)
	if th, err := s.thread(ctx, r.threadID); err == nil {
		s.publishThread(th)
	}
}

func (s *Service) forget(r *run) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.byThread[r.threadID] == r {
		delete(s.byThread, r.threadID)
	}
	delete(s.byID, r.id)
}

// stopRun stops r and waits for it to end (or ctx).
func stopRun(ctx context.Context, r *run) error {
	r.stopped.Store(true)
	r.cancel()
	select {
	case <-r.done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Stop stops the thread's live run, if any, and waits for it to end: the
// CLI is killed and what was said so far is stored.
func (s *Service) Stop(ctx context.Context, threadID string) error {
	if _, err := s.thread(ctx, threadID); err != nil {
		return err
	}
	s.mu.Lock()
	r := s.byThread[threadID]
	s.mu.Unlock()
	if r == nil {
		return nil
	}
	return stopRun(ctx, r)
}

// Watch streams the thread's live run, from its first event, until it
// ends. It returns at once when no run is live.
func (s *Service) Watch(ctx context.Context, threadID string, emit func(*avenv1.AssistantEvent) error) error {
	if _, err := s.thread(ctx, threadID); err != nil {
		return err
	}
	s.mu.Lock()
	r := s.byThread[threadID]
	s.mu.Unlock()
	if r == nil {
		return nil
	}
	return r.follow(ctx, emit)
}

// Close stops every live run (daemon shutdown).
func (s *Service) Close() {
	s.mu.Lock()
	s.closed = true
	var live []*run
	for _, r := range s.byThread {
		live = append(live, r)
	}
	s.mu.Unlock()
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for _, r := range live {
		_ = stopRun(ctx, r)
	}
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
	r.toolsMu.Lock()
	if r.closing {
		r.toolsMu.Unlock()
		return nil, rpc.InvalidArgument("the assistant run has ended")
	}
	r.calls.Add(1)
	r.toolsMu.Unlock()
	defer r.calls.Done()
	args := json.RawMessage(req.GetArgumentsJson())
	if len(strings.TrimSpace(string(args))) == 0 {
		args = json.RawMessage("{}")
	}
	// The call ends with the run or the `avend mcp` request, whichever is first.
	timeout := toolTimeout
	if t.timeout > 0 {
		timeout = t.timeout
	}
	if t.wait {
		timeout = s.opts.FetchTimeout + toolTimeout
	}
	callCtx, cancel := context.WithTimeout(r.ctx, timeout)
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
	if d, ok := out.(*fetchDecision); ok {
		// A permission prompt is not a tool the model called: its card, or
		// for an allowed site an activity row, is the record.
		if d.call != nil {
			r.addTool(d.call)
		}
		if d.action != nil {
			r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: d.action}})
		}
		return res, nil
	}
	if _, ok := out.(ranCommand); ok {
		return res, nil
	}
	call := &avenv1.AssistantToolCall{Name: t.name, ArgumentsJson: compactJSON(args), Summary: summary, IsError: res.IsError}
	var proposed []*avenv1.AssistantAction
	switch o := out.(type) {
	case linkOut:
		call.Link = o.Link
	case *proposedOut:
		proposed = append(proposed, o.action)
	case *addOut:
		proposed = o.actions
	}
	r.toolsMu.Lock()
	r.tools = append(r.tools, call)
	r.toolsMu.Unlock()
	r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Tool{Tool: call}})
	for _, a := range proposed {
		r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: a}})
	}
	return res, nil
}

const toolTimeout = 30 * time.Second

// addTool records a tool call in the turn's activity and streams it.
func (r *run) addTool(call *avenv1.AssistantToolCall) {
	r.toolsMu.Lock()
	r.tools = append(r.tools, call)
	r.toolsMu.Unlock()
	r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Tool{Tool: call}})
}

// webSearchCall is the activity row of a WebSearch the CLI ran.
func webSearchCall(input []byte) *avenv1.AssistantToolCall {
	var in struct {
		Query string `json:"query"`
	}
	_ = json.Unmarshal(input, &in)
	call := &avenv1.AssistantToolCall{Name: "web_search", Summary: "Searched the web"}
	if q := oneLine(in.Query, 200); q != "" {
		call.ArgumentsJson = string(mustJSON(map[string]string{"query": q}))
		call.Summary = "Searched the web for " + strconv.Quote(q)
	}
	return call
}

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

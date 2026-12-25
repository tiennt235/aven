package chat

import (
	"context"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// A message taken back: interrupted before any reply, Claude Code (2.1.357)
// puts it back in its input line and writes nothing, so the transcript ends
// with the user's message as if it still ran. (Interrupted later, or with
// other text in the input line, it writes "[Request interrupted by user]"
// and leaves the message where it is.) The chat leaves the message out, and
// take_back_agent_chat moves its text out of the terminal, where the next
// message would be typed after it.

// lastTakenBack is the last message of a's transcript when it was taken
// back, else nil.
func lastTakenBack(a *avenv1.Agent, r *Reader) (*avenv1.ChatMessage, uint64) {
	m, gen := r.Last()
	if a.GetKind() != kindClaude || a.GetStatus() != avenv1.AgentStatus_AGENT_STATUS_IDLE || a.GetStatusDetail() != agents.InterruptedDetail ||
		m.GetRole() != avenv1.ChatRole_CHAT_ROLE_USER {
		return nil, gen
	}
	return m, gen
}

// takenBack is what a watch remembers of the message taken back.
type takenBack struct {
	msg   *avenv1.ChatMessage // nil: none
	gen   uint64
	input avenv1.TakenBackInput
	read  time.Time // when the screen was last read for input
	since time.Time // when it was found taken back
	draft bool      // the draft flag last seen
}

// unmarkedWait is how long the input line is looked at for a message taken
// back that is not marked as a draft: Claude Code may draw it, or record
// it, later than the agents service looks.
const unmarkedWait = 15 * time.Second

// takenBack sets the state's taken_back fields; st.Draft is set already.
func (w *watch) takenBack(st *avenv1.AgentChatState) {
	if w.r == nil {
		w.taken = takenBack{}
		return
	}
	m, gen := lastTakenBack(w.a, w.r)
	if m == nil && w.taken.msg != nil {
		// Work again: the message stays out until the transcript drops it
		// for the one sent since.
		if last, g := w.r.Last(); g == w.taken.gen && last.GetIndex() == w.taken.msg.GetIndex() {
			m = w.taken.msg
		}
	}
	if m == nil {
		w.taken = takenBack{}
		return
	}
	if w.taken.msg == nil || w.taken.gen != gen || w.taken.msg.GetIndex() != m.GetIndex() {
		w.taken = takenBack{gen: gen, since: time.Now()}
	}
	w.taken.msg = m
	i := m.GetIndex()
	st.TakenBackIndex = &i
	if w.taken.draft && !st.Draft {
		// Cleared or sent since: what was read before no longer holds.
		w.taken.input, w.taken.read = avenv1.TakenBackInput_TAKEN_BACK_INPUT_UNSPECIFIED, time.Time{}
	}
	w.taken.draft = st.Draft
	if st.SessionId == "" || st.Status != avenv1.AgentStatus_AGENT_STATUS_IDLE || !st.Draft && time.Since(w.taken.since) > unmarkedWait {
		w.taken.input, w.taken.read = avenv1.TakenBackInput_TAKEN_BACK_INPUT_UNSPECIFIED, time.Time{}
		return
	}
	if time.Since(w.taken.read) >= w.s.opts.ScreenEvery {
		w.taken.read = time.Now()
		if sc, err := w.s.terms.Screen(st.SessionId, 0); err == nil {
			w.taken.input = inputOf(sc.Text, m)
		}
	}
	if w.taken.input != avenv1.TakenBackInput_TAKEN_BACK_INPUT_UNSPECIFIED && !st.Draft {
		w.s.terms.MarkDraft(st.SessionId)
		st.Draft, w.taken.draft = true, true
	}
	st.TakenBackInput = w.taken.input
}

// inputOf is what the input line on screen shows of m.
func inputOf(screen string, m *avenv1.ChatMessage) avenv1.TakenBackInput {
	in := agents.InputLine(screen)
	switch {
	case agents.FoldedInput(in):
		return avenv1.TakenBackInput_TAKEN_BACK_INPUT_FOLDED
	case len(m.GetImages()) == 0 && in != "" && agents.NoSpace(in) == agents.NoSpace(m.GetText()):
		return avenv1.TakenBackInput_TAKEN_BACK_INPUT_TEXT
	}
	return avenv1.TakenBackInput_TAKEN_BACK_INPUT_UNSPECIFIED
}

// escPause is the time between two Esc: together they could read as one
// key, and Claude Code waits longer than this for the second.
const escPause = 150 * time.Millisecond

// TakeBack answers take_back_agent_chat. Esc Esc clears Claude Code's whole
// input line; on an empty one it opens the rewind list, hence the check
// right before.
func (s *Service) TakeBack(ctx context.Context, agentID string) (string, error) {
	a, err := s.agent(ctx, agentID)
	if err != nil {
		return "", err
	}
	sid, err := live(a)
	if err != nil {
		return "", err
	}
	path := s.transcript(a, "")
	if path == "" {
		return "", rpc.FailedPrecondition("agent %s has no message taken back", agentID)
	}
	r := s.acquire(a.GetKind(), path)
	defer s.release(path)
	if _, err := r.Update(); err != nil {
		return "", rpc.NotFound("transcript of agent %s cannot be read: %v", agentID, err)
	}
	m, _ := lastTakenBack(a, r)
	if m == nil {
		return "", rpc.FailedPrecondition("agent %s has no message taken back", agentID)
	}
	// One at a time: a second Esc Esc would find the line empty.
	s.mu.Lock()
	if s.panelBusy[agentID] {
		s.mu.Unlock()
		return "", rpc.FailedPrecondition("agent %s's terminal is in use; try again in a moment", agentID)
	}
	s.panelBusy[agentID] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.panelBusy, agentID)
		s.mu.Unlock()
	}()
	shows := func() (bool, error) {
		sc, err := s.terms.Screen(sid, 0)
		if err != nil {
			return false, rpc.FailedPrecondition("reading the terminal: %v", err)
		}
		return inputOf(sc.Text, m) == avenv1.TakenBackInput_TAKEN_BACK_INPUT_TEXT, nil
	}
	if ok, err := shows(); err != nil {
		return "", err
	} else if !ok {
		return "", rpc.FailedPrecondition("the terminal's input no longer shows just that message")
	}
	for i := range 2 {
		if i > 0 {
			s.sleep(ctx, escPause)
		}
		if err := s.terms.WriteUser(sid, []byte("\x1b")); err != nil {
			return "", rpc.FailedPrecondition("typing into the terminal: %v", err)
		}
	}
	for range 10 {
		s.sleep(ctx, s.opts.ModeStep/4)
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if still, err := shows(); err == nil && !still {
			s.terms.ClearDraft(sid)
			return m.GetText(), nil
		}
	}
	return "", rpc.FailedPrecondition("the terminal's input did not clear; the message is still there")
}

// registerTakeBack serves take_back_agent_chat.
func (s *Service) registerTakeBack(srv *rpc.Server) {
	srv.Unary("take_back_agent_chat", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		text, err := s.TakeBack(ctx, f.GetTakeBackAgentChat().GetAgentId())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ChatTakenBack{ChatTakenBack: &avenv1.ChatTakenBack{Text: text}}}, nil
	})
}

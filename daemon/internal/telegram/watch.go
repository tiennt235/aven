package telegram

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
)

// Agent replies: when the owner types into an agent from Telegram (Run on
// a send_agent_input card, or a reply to an agent's message), the agent's
// answer is posted back as a reply to that card or message once the agent
// settles. Watches live in memory: a daemon restart drops them.

// replyWatch is one agent the bridge waits on.
type replyWatch struct {
	agentID, sessionID string
	// to is the message the reply answers: the card, or the owner's reply.
	to      Message
	started time.Time
	// base: the agent's status and last message when the input went in,
	// so a reply too fast to show working still counts.
	baseStatus avenv1.AgentStatus
	baseLast   string
	sawWorking bool

	settle  *time.Timer
	agent   *avenv1.Agent // the state settle waits on
	timeout *time.Timer
}

// replyTarget is a copy of the parts of m a reply needs.
func replyTarget(m *Message) Message {
	return Message{MessageID: m.MessageID, Chat: Chat{ID: m.Chat.ID, Type: m.Chat.Type}, MessageThreadID: m.MessageThreadID, IsTopicMessage: m.IsTopicMessage}
}

// watchReply starts waiting for agentID's reply to input sent at started;
// a newer watch for the same agent replaces the older one. It reports
// whether a watch started (replies on, a local agent).
func (s *Service) watchReply(agentID, sessionID string, to *Message, started time.Time) bool {
	c, _ := s.snapshot()
	s.mu.Lock()
	// The watch's timers end with the notifier (Run's context).
	ctx := s.ctx
	s.mu.Unlock()
	if c.repliesOff || c.notifOnly || agentID == "" || to == nil || ctx == nil || ctx.Err() != nil {
		return false
	}
	n := s.notes
	n.mu.Lock()
	defer n.mu.Unlock()
	if old := n.watches[agentID]; old != nil {
		old.stop()
	}
	w := &replyWatch{agentID: agentID, sessionID: sessionID, to: replyTarget(to), started: started}
	if a := n.latest[agentID]; a != nil {
		w.baseStatus, w.baseLast = a.GetStatus(), a.GetLastMessage()
		if w.sessionID == "" {
			w.sessionID = a.GetSessionId()
		}
	}
	// It may have started (or even finished) before the input's call
	// returned: what was seen since started counts.
	if t, ok := n.workingAt[agentID]; ok && !t.Before(started) {
		w.sawWorking = true
	}
	quick := false
	if t, ok := n.changedAt[agentID]; ok && !t.Before(started) {
		quick = true
	}
	n.watches[agentID] = w
	w.timeout = time.AfterFunc(s.opts.ReplyTimeout, func() { n.watchTimeout(ctx, agentID, w) })
	// A notice waiting for this agent would say the same: the reply says it.
	if p := n.pending[agentID]; p != nil {
		p.timer.Stop()
		delete(n.pending, agentID)
	}
	if a := n.latest[agentID]; a != nil && (w.sawWorking || quick) {
		n.watchState(ctx, w, a, true)
	}
	return true
}

func (w *replyWatch) stop() {
	if w.settle != nil {
		w.settle.Stop()
	}
	if w.timeout != nil {
		w.timeout.Stop()
	}
}

// settled: the states a reply is sent for.
func replySettled(st avenv1.AgentStatus) bool {
	switch st {
	case avenv1.AgentStatus_AGENT_STATUS_IDLE, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT,
		avenv1.AgentStatus_AGENT_STATUS_DONE, avenv1.AgentStatus_AGENT_STATUS_ERROR:
		return true
	}
	return false
}

// watchObserve feeds an agent's new state to its watch. n.mu is held.
func (n *notifier) watchObserve(ctx context.Context, a *avenv1.Agent) {
	w := n.watches[a.GetId()]
	if w == nil {
		return
	}
	n.watchState(ctx, w, a, false)
}

// watchState: working marks the watch; a settled state (after working, or
// a change within ReplyQuick of the input) holds for Settle and then
// sends. known: the caller already knows the agent changed since the
// input. n.mu is held.
func (n *notifier) watchState(ctx context.Context, w *replyWatch, a *avenv1.Agent, known bool) {
	st := a.GetStatus()
	if st == avenv1.AgentStatus_AGENT_STATUS_WORKING {
		w.sawWorking = true
	}
	if (st == avenv1.AgentStatus_AGENT_STATUS_DONE || st == avenv1.AgentStatus_AGENT_STATUS_ERROR) && a.GetEndedOnPurpose() {
		// Stopped on purpose: nothing to report.
		n.dropWatch(w)
		return
	}
	if st == avenv1.AgentStatus_AGENT_STATUS_IDLE && w.sawWorking && a.GetStatusDetail() == agents.InterruptedDetail {
		n.dropWatch(w) // the user stopped the turn: there is no reply
		return
	}
	if !replySettled(st) {
		if w.settle != nil {
			w.settle.Stop()
			w.settle, w.agent = nil, nil
		}
		return
	}
	changed := st != w.baseStatus || a.GetLastMessage() != w.baseLast
	quick := changed && n.s.now().Sub(w.started) <= n.s.opts.ReplyQuick
	if !w.sawWorking && !quick && !known {
		return
	}
	if w.settle != nil && w.agent != nil && w.agent.GetStatus() == st {
		w.agent = a // same state, newer detail
		return
	}
	if w.settle != nil {
		w.settle.Stop()
	}
	w.agent = a
	w.settle = time.AfterFunc(n.s.opts.Settle, func() { n.watchFire(ctx, w) })
}

// dropWatch forgets w if it is still the agent's watch. n.mu is held.
func (n *notifier) dropWatch(w *replyWatch) {
	w.stop()
	if n.watches[w.agentID] == w {
		delete(n.watches, w.agentID)
	}
}

// dropWatches forgets every watch (replies turned off).
func (n *notifier) dropWatches() {
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, w := range n.watches {
		w.stop()
	}
	n.watches = map[string]*replyWatch{}
}

func (n *notifier) watchFire(ctx context.Context, w *replyWatch) {
	n.mu.Lock()
	if n.watches[w.agentID] != w || w.agent == nil {
		n.mu.Unlock()
		return
	}
	a := w.agent
	n.dropWatch(w)
	n.wg.Add(1)
	n.mu.Unlock()
	defer n.wg.Done()
	if ctx.Err() != nil {
		return
	}
	n.sendReply(ctx, w, a)
}

func (n *notifier) watchTimeout(ctx context.Context, agentID string, w *replyWatch) {
	n.mu.Lock()
	if n.watches[agentID] != w {
		n.mu.Unlock()
		return
	}
	n.dropWatch(w)
	n.wg.Add(1)
	n.mu.Unlock()
	defer n.wg.Done()
	s := n.s
	api, ok := s.replyAPI()
	if !ok || ctx.Err() != nil {
		return
	}
	to := w.to
	_, _ = s.reply(ctx, api, &to, fmt.Sprintf("Still working after %s; stopped watching. /read %s shows its screen.", minutes(s.opts.ReplyTimeout), shortID(agentID)), nil)
}

// minutes: "30 min", or the duration itself when under a minute (tests).
func minutes(d time.Duration) string {
	if d >= time.Minute {
		return fmt.Sprintf("%d min", int(d.Round(time.Minute)/time.Minute))
	}
	return d.String()
}

// replyAPI is the API when a reply may be sent: the bot runs, someone is
// paired, replies are on and the bot is not notifications only.
func (s *Service) replyAPI() (*API, bool) {
	s.mu.Lock()
	api, running, c := s.api, s.state == avenv1.TelegramState_TELEGRAM_STATE_RUNNING, s.cfg
	s.mu.Unlock()
	return api, api != nil && running && c.userID != 0 && !c.repliesOff && !c.notifOnly
}

// replyVerbs: the header's words for the state the agent settled in.
var replyVerbs = map[avenv1.AgentStatus]string{
	avenv1.AgentStatus_AGENT_STATUS_IDLE:        "replied",
	avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT: "needs input",
	avenv1.AgentStatus_AGENT_STATUS_DONE:        "finished",
	avenv1.AgentStatus_AGENT_STATUS_ERROR:       "failed",
}

// replyLines: the screen lines quoted when the CLI's reply is not known.
const replyLines = 20

// sendReply posts the agent's reply as a reply to w.to: a header, then
// its last message rendered from markdown (split if long), else its last
// screen lines; needs input quotes the question with the option buttons.
func (n *notifier) sendReply(ctx context.Context, w *replyWatch, a *avenv1.Agent) {
	s := n.s
	api, ok := s.replyAPI()
	if !ok {
		return
	}
	c, _ := s.snapshot()
	wt := ""
	if wd, err := s.world(ctx); err == nil {
		wt = worktreeLabel(wd.worktrees[a.GetWorktreeId()])
	}
	if a.GetInstant() || wt == "" {
		wt = machineWidePlace(a, "instant session")
	}
	name := agentName(a)
	if t := strings.TrimSpace(a.GetTitle()); t != "" {
		name = t
	}
	head := "<b>" + esc(clip(scrub(name), 80)) + " " + replyVerbs[a.GetStatus()] + "</b> · <code>" + esc(wt) + "</code>"
	input := a.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT
	if d := strings.TrimSpace(scrub(a.GetStatusDetail())); d != "" && (input || a.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_ERROR) {
		head += "\n" + esc(clip(d, 300))
	}
	sessionID := a.GetSessionId()
	if sessionID == "" {
		sessionID = w.sessionID
	}
	var chunks []string
	tail := ""
	last := strings.TrimSpace(scrub(a.GetLastMessage()))
	if input || last == "" {
		tail, _ = s.readTail(ctx, sessionID, replyLines)
	}
	switch {
	case !input && last != "":
		chunks = markdownChunks(last, chunkLimit-len([]rune(head))-2)
	case strings.TrimSpace(tail) != "":
		chunks = []string{pre(tail, chunkLimit-len([]rune(head))-2)}
	}
	if len(chunks) == 0 {
		chunks = []string{"<i>No output.</i>"}
	}
	chunks[0] = head + "\n" + chunks[0]
	kind := map[avenv1.AgentStatus]string{
		avenv1.AgentStatus_AGENT_STATUS_IDLE: noticeIdle, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT: noticeInput,
		avenv1.AgentStatus_AGENT_STATUS_DONE: noticeDone, avenv1.AgentStatus_AGENT_STATUS_ERROR: noticeError,
	}[a.GetStatus()]
	if input {
		chunks[len(chunks)-1] += "\n<i>Reply to this message to type into the agent.</i>"
	}
	to := w.to
	for i, ch := range chunks {
		var kb *Keyboard
		if i == len(chunks)-1 {
			kb = n.buttons(ctx, to.Chat.ID, a, kind, tail, c.notifOnly)
		}
		m, err := s.reply(ctx, api, &to, ch, kb)
		if err != nil {
			s.log.Warn("telegram: send agent reply", "agent", a.GetId(), "err", err)
			return
		}
		// A reply to it types into the agent, as to a notice.
		s.rememberMessage(ctx, m.Chat.ID, m.MessageID, a.GetId(), sessionID, a.GetWorktreeId(), kind)
	}
	s.log.Debug("telegram: sent agent reply", "agent", a.GetId(), "state", a.GetStatus().String())
}

// inputTarget is the agent and session a send_agent_input action typed
// into: from its params (every stored action has them), else its result.
func inputTarget(a *avenv1.AssistantAction) (agentID, sessionID string) {
	var p struct {
		AgentID   string `json:"agent_id"`
		SessionID string `json:"session_id"`
	}
	_ = json.Unmarshal([]byte(a.GetParamsJson()), &p)
	if p.AgentID == "" {
		_ = json.Unmarshal([]byte(a.GetResultJson()), &p)
	}
	return p.AgentID, p.SessionID
}

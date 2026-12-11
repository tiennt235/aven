package telegram

import (
	"context"
	"strconv"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// Notice kinds: what an agent's state change says.
const (
	noticeInput = "input" // needs input
	noticeIdle  = "idle"  // finished its turn
	noticeDone  = "done"  // exited 0
	noticeError = "error" // exited non-zero or failed
)

// noticeKind is the notice a change from prev to cur sends, or "".
func noticeKind(prev, cur avenv1.AgentStatus) string {
	if prev == cur {
		return ""
	}
	switch cur {
	case avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT:
		return noticeInput
	case avenv1.AgentStatus_AGENT_STATUS_ERROR:
		return noticeError
	case avenv1.AgentStatus_AGENT_STATUS_DONE:
		return noticeDone
	case avenv1.AgentStatus_AGENT_STATUS_IDLE:
		if prev == avenv1.AgentStatus_AGENT_STATUS_WORKING || prev == avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT {
			return noticeIdle
		}
	}
	return ""
}

// notifier turns agent_upserted events into messages: a change must hold
// for Settle (a flap back to working sends nothing), one message per
// change, and a change within EditWindow of the agent's last message
// edits that message.
type notifier struct {
	s *Service

	mu      sync.Mutex
	last    map[string]avenv1.AgentStatus
	pending map[string]*pendingNote
	sent    map[string]sentNote
	// wg counts notices being sent (tests wait for them).
	wg sync.WaitGroup
	// seeded closes after the first seed: states from then on are news
	// (tests wait for it before they change an agent).
	seeded     chan struct{}
	seededOnce sync.Once
}

type pendingNote struct {
	timer *time.Timer
	agent *avenv1.Agent
	kind  string
}

type sentNote struct {
	chat, msg int64
	at        time.Time
}

func newNotifier(s *Service) *notifier {
	return &notifier{s: s, last: map[string]avenv1.AgentStatus{}, pending: map[string]*pendingNote{}, sent: map[string]sentNote{}, seeded: make(chan struct{})}
}

// run follows the event bus until ctx ends, subscribing again when the
// bus drops it (it fell behind).
func (n *notifier) run(ctx context.Context) {
	if n.s.opts.Events == nil {
		n.seededOnce.Do(func() { close(n.seeded) })
		<-ctx.Done()
		return
	}
	for ctx.Err() == nil {
		ch := n.s.opts.Events.Subscribe(ctx)
		n.seed(ctx)
		n.seededOnce.Do(func() { close(n.seeded) })
		for e := range ch {
			switch k := e.GetKind().(type) {
			case *avenv1.Event_AgentUpserted:
				n.observe(ctx, k.AgentUpserted)
			case *avenv1.Event_AgentRemoved:
				n.forget(k.AgentRemoved)
			}
		}
	}
	n.mu.Lock()
	for _, p := range n.pending {
		p.timer.Stop()
	}
	n.mu.Unlock()
	n.wg.Wait()
}

// seed records the agents' current states: only changes from now on are
// news.
func (n *notifier) seed(ctx context.Context) {
	if n.s.call == nil {
		return
	}
	as, err := n.s.listAgents(ctx)
	if err != nil {
		n.s.log.Debug("telegram: list agents", "err", err)
		return
	}
	n.mu.Lock()
	defer n.mu.Unlock()
	for _, a := range as {
		if _, ok := n.last[a.GetId()]; !ok {
			n.last[a.GetId()] = a.GetStatus()
		}
	}
}

func (n *notifier) forget(id string) {
	n.mu.Lock()
	defer n.mu.Unlock()
	if p := n.pending[id]; p != nil {
		p.timer.Stop()
		delete(n.pending, id)
	}
	delete(n.last, id)
	delete(n.sent, id)
}

func (n *notifier) observe(ctx context.Context, a *avenv1.Agent) {
	n.mu.Lock()
	defer n.mu.Unlock()
	id := a.GetId()
	prev := n.last[id]
	n.last[id] = a.GetStatus()
	kind := noticeKind(prev, a.GetStatus())
	p := n.pending[id]
	switch {
	case kind != "":
		if p != nil {
			p.timer.Stop()
		}
		p = &pendingNote{agent: a, kind: kind}
		p.timer = time.AfterFunc(n.s.opts.Settle, func() { n.fire(ctx, id, p) })
		n.pending[id] = p
	case prev != a.GetStatus():
		// Back to work (or a change that says nothing): drop what waits.
		if p != nil {
			p.timer.Stop()
			delete(n.pending, id)
		}
	case p != nil:
		p.agent = a // same state, newer detail
	}
}

func (n *notifier) fire(ctx context.Context, id string, p *pendingNote) {
	n.mu.Lock()
	if n.pending[id] != p {
		n.mu.Unlock()
		return
	}
	delete(n.pending, id)
	a := p.agent
	n.wg.Add(1)
	n.mu.Unlock()
	defer n.wg.Done()
	if ctx.Err() != nil {
		return
	}
	n.notify(ctx, a, p.kind)
}

// notify sends (or edits) the message for one agent's change.
func (n *notifier) notify(ctx context.Context, a *avenv1.Agent, kind string) {
	s := n.s
	s.mu.Lock()
	api, running, c := s.api, s.state == avenv1.TelegramState_TELEGRAM_STATE_RUNNING, s.cfg
	s.mu.Unlock()
	if api == nil || !running || c.userID == 0 {
		return
	}
	w, err := s.world(ctx)
	if err != nil {
		s.log.Debug("telegram: notice", "err", err)
		return
	}
	var pid, pname string
	if p := w.agentProject(a); p != nil {
		pid, pname = p.GetId(), p.GetName()
	}
	d, ok := s.projectDest(ctx, api, pid, pname)
	if !ok {
		return
	}
	lines := noticeLines
	if kind == noticeIdle || kind == noticeDone {
		lines = 10
	}
	tail, err := s.readTail(ctx, a.GetSessionId(), lines)
	if err != nil {
		tail = ""
	}
	body := formatNotice(a, worktreeLabel(w.worktrees[a.GetWorktreeId()]), kind, tail, c.notifOnly)
	kb := n.buttons(ctx, d.chat, a, kind, tail, c.notifOnly)

	n.mu.Lock()
	prev, had := n.sent[a.GetId()]
	n.mu.Unlock()
	if had && prev.chat == d.chat && s.now().Sub(prev.at) < s.opts.EditWindow {
		text := body
		if d.prefix != "" {
			text = "<b>" + esc(d.prefix) + "</b>\n" + body
		}
		err := api.EditMessageText(ctx, &outMessage{ChatID: d.chat, MessageID: prev.msg, Text: text, ParseMode: "HTML", ReplyMarkup: kb})
		if err != nil && badURLButton(err) {
			err = api.EditMessageText(ctx, &outMessage{ChatID: d.chat, MessageID: prev.msg, Text: text, ParseMode: "HTML", ReplyMarkup: withoutURLButtons(kb)})
		}
		if err == nil {
			s.rememberMessage(ctx, d.chat, prev.msg, a.GetId(), a.GetSessionId(), a.GetWorktreeId(), kind)
			s.rememberBody(ctx, &Message{MessageID: prev.msg, Chat: Chat{ID: d.chat}}, text)
			return
		}
		s.log.Debug("telegram: edit notice; sending a new one", "err", err)
	}
	m, err := s.send(ctx, api, d, body, kb)
	if err != nil {
		s.log.Warn("telegram: send notice", "agent", a.GetId(), "err", err)
		return
	}
	s.rememberMessage(ctx, m.Chat.ID, m.MessageID, a.GetId(), a.GetSessionId(), a.GetWorktreeId(), kind)
	n.mu.Lock()
	n.sent[a.GetId()] = sentNote{chat: m.Chat.ID, msg: m.MessageID, at: s.now()}
	n.mu.Unlock()
}

// formatNotice is a notice's HTML.
func formatNotice(a *avenv1.Agent, worktree, kind, tail string, notifOnly bool) string {
	if a.GetInstant() || worktree == "" {
		worktree = "instant session"
	}
	title := map[string]string{noticeInput: "Needs input", noticeIdle: "Finished its turn", noticeDone: "Done", noticeError: "Error"}[kind]
	var b strings.Builder
	b.WriteString("<b>" + title + "</b> · " + esc(agentName(a)) + " · <code>" + esc(worktree) + "</code>")
	if d := strings.TrimSpace(scrub(a.GetStatusDetail())); d != "" && kind != noticeIdle {
		b.WriteString("\n" + esc(clip(d, 300)))
	}
	if t := strings.TrimSpace(tail); t != "" {
		switch kind {
		case noticeIdle, noticeDone:
			b.WriteString("\n<blockquote expandable>" + esc(clip(t, 2500)) + "</blockquote>")
		default:
			b.WriteString("\n" + pre(t, 3000))
		}
	}
	if kind == noticeInput && !notifOnly {
		b.WriteString("\n<i>Reply to this message to type into the agent.</i>")
	}
	return b.String()
}

// buttons: Show more; the prompt's options when they parse (needs input,
// not notifications only); Open in Aven when remote access listens.
func (n *notifier) buttons(ctx context.Context, chat int64, a *avenv1.Agent, kind, tail string, notifOnly bool) *Keyboard {
	s := n.s
	kb := &Keyboard{}
	if kind == noticeInput && !notifOnly {
		var row []Button
		for _, o := range parseOptions(tailLines(tail, 15)) {
			row = append(row, Button{
				Text:         strconv.Itoa(o.Num) + ". " + clip(o.Label, 28),
				CallbackData: s.callback(ctx, chat, "option", optionPayload{Agent: a.GetId(), Num: o.Num, Label: o.Label}),
			})
		}
		// Long labels: one option a row.
		if len(row) > 0 {
			kb.InlineKeyboard = append(kb.InlineKeyboard, splitRow(row)...)
		}
	}
	last := []Button{{Text: "Show more", CallbackData: s.callback(ctx, chat, "more", a.GetId())}}
	if s.opts.OpenURL != nil {
		if u := s.opts.OpenURL(); strings.HasPrefix(u, "http://") || strings.HasPrefix(u, "https://") {
			last = append(last, Button{Text: "Open in Aven", URL: u})
		}
	}
	kb.InlineKeyboard = append(kb.InlineKeyboard, last)
	return kb
}

func splitRow(row []Button) [][]Button {
	total := 0
	for _, b := range row {
		total += len([]rune(b.Text))
	}
	if total <= 36 {
		return [][]Button{row}
	}
	out := make([][]Button, 0, len(row))
	for _, b := range row {
		out = append(out, []Button{b})
	}
	return out
}

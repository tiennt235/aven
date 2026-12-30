package telegram

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strconv"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// parseCommand splits "/cmd@bot args" into cmd and args. A command meant
// for another bot (in a group) is not ours: ok false.
func parseCommand(text, bot string) (cmd, args string, ok bool) {
	if !strings.HasPrefix(text, "/") {
		return "", "", false
	}
	head, rest, _ := strings.Cut(text[1:], " ")
	if i := strings.IndexAny(head, "\n"); i >= 0 {
		rest = head[i+1:] + " " + rest
		head = head[:i]
	}
	cmd, at, found := strings.Cut(head, "@")
	if found && !strings.EqualFold(at, bot) {
		return "", "", false
	}
	return strings.ToLower(cmd), strings.TrimSpace(rest), cmd != ""
}

// handle serves one update. It returns quickly: long work (an assistant
// turn) runs on.
func (s *Service) handle(ctx context.Context, api *API, u Update) {
	switch {
	case u.Message != nil:
		s.onMessage(ctx, api, u.Message)
	case u.CallbackQuery != nil:
		s.onCallback(ctx, api, u.CallbackQuery)
	}
}

func (s *Service) onMessage(ctx context.Context, api *API, m *Message) {
	if m.From == nil || m.From.IsBot {
		return
	}
	c, _ := s.snapshot()
	cmd, args, isCmd := parseCommand(m.Text, c.botUsername)

	// Pairing: /start <code> in a private chat, from anyone with the code.
	if isCmd && cmd == "start" && args != "" && m.Chat.Type == "private" {
		if !s.allowPairAttempt() {
			s.log.Debug("telegram: pairing attempts limited", "from", m.From.ID)
			return
		}
		if !s.takePairing(args) {
			s.log.Debug("telegram: wrong or expired pairing code", "from", m.From.ID)
			return
		}
		s.pair(ctx, api, m)
		return
	}
	if c.userID == 0 || m.From.ID != c.userID {
		s.log.Debug("telegram: ignored update from someone who is not paired", "from", m.From.ID, "chat", m.Chat.ID)
		return
	}
	if ok, tell := s.allowInbound(); !ok {
		if tell {
			_, _ = s.reply(ctx, api, m, fmt.Sprintf("Too many messages: Aven takes %d a minute. Wait a moment.", s.opts.InboundPerMinute), nil)
		}
		return
	}

	switch {
	case m.Chat.Type == "private":
		if c.privateChat != m.Chat.ID {
			_ = s.update(func(c *config) { c.privateChat = m.Chat.ID })
		}
	case isCmd && cmd == "bind":
		s.bind(ctx, api, m)
		return
	case m.Chat.ID != c.groupID:
		s.log.Debug("telegram: ignored message in a group that is not bound", "chat", m.Chat.ID)
		return
	}

	if isCmd {
		s.command(ctx, api, m, cmd, args)
		return
	}
	if m.ReplyToMessage != nil {
		if am, _ := s.messageAgent(ctx, m.Chat.ID, m.ReplyToMessage.MessageID); am != nil {
			s.replyToAgent(ctx, api, m, am)
			return
		}
	}
	if strings.TrimSpace(m.Text) == "" {
		return
	}
	go s.ask(context.WithoutCancel(ctx), api, m)
}

func (s *Service) pair(ctx context.Context, api *API, m *Message) {
	u := m.From
	_ = s.update(func(c *config) {
		if c.userID != u.ID {
			// Someone else: the old user's group goes with them.
			c.groupID, c.groupTitle, c.groupForum = 0, "", false
		}
		c.userID, c.userName, c.userUsername = u.ID, u.Name(), u.Username
		c.pairedAt = s.now().UnixMilli()
		c.privateChat = m.Chat.ID
	})
	s.audit(u.ID, "paired", "name", u.Name(), "username", u.Username)
	c, _ := s.snapshot()
	news := "Agents that need you, finish or fail show up here."
	if c.notifOff {
		news = "Notifications are off: agents that need you, finish or fail are not sent here until you turn them on in Aven › Settings › Telegram."
	}
	_, _ = s.reply(ctx, api, m, "Paired with Aven on <b>"+esc(s.opts.Hostname)+"</b>.\n\n"+
		news+" For a topic per project, add me to a group with Topics on, make me an admin, and send /bind there.\n\n/help lists what I can do.", nil)
}

func (s *Service) bind(ctx context.Context, api *API, m *Message) {
	if m.Chat.Type != "supergroup" && m.Chat.Type != "group" {
		_, _ = s.reply(ctx, api, m, "Send /bind in the group you want to use, not here.", nil)
		return
	}
	if !m.Chat.IsForum {
		_, _ = s.reply(ctx, api, m, "This group has no topics. Turn on Topics (group settings › Topics), make me an admin, then send /bind again.", nil)
		return
	}
	_ = s.update(func(c *config) { c.groupID, c.groupTitle, c.groupForum = m.Chat.ID, m.Chat.Title, true })
	_, _ = s.db.ExecContext(ctx, `DELETE FROM telegram_topics WHERE chat_id != ?`, m.Chat.ID)
	s.audit(m.From.ID, "bound group", "chat", m.Chat.ID, "title", m.Chat.Title)
	_, _ = s.reply(ctx, api, m, "Bound. Each project of <b>"+esc(s.opts.Hostname)+"</b> gets its own topic when it has news; ask me anything in General. I need to be an admin with “Manage topics”.", nil)
}

const helpText = `<b>Aven on %s</b>
Plain text asks the Aven assistant. In a project's topic it knows the project.
Reply to an agent's message to type into its terminal.

/agents: what agents wait on, run and finished
/worktrees [project]: worktrees
/read &lt;agent&gt; [lines]: the agent's terminal
/stop &lt;agent&gt;: stop an agent (asks first)
/new &lt;project&gt; &lt;name&gt; [prompt]: new worktree with Claude Code (asks first)
/clear: start a new assistant conversation here
/help: this

Name an agent by its id from /agents, its worktree or its profile.`

func (s *Service) command(ctx context.Context, api *API, m *Message, cmd, args string) {
	c, _ := s.snapshot()
	if c.notifOnly && cmd != "help" && cmd != "start" {
		_, _ = s.reply(ctx, api, m, "Notifications only: I don't take commands. Turn it off in Aven › Settings › Telegram.", nil)
		return
	}
	project := s.topicProject(ctx, m.Chat.ID, topicOf(m))
	switch cmd {
	case "start", "help":
		h := fmt.Sprintf(helpText, esc(s.opts.Hostname))
		switch {
		case c.notifOnly && c.notifOff:
			h = "<b>Aven on " + esc(s.opts.Hostname) + "</b>\nNotifications only, and notifications are off: I send nothing. Turn them on in Aven › Settings › Telegram."
		case c.notifOnly:
			h = "<b>Aven on " + esc(s.opts.Hostname) + "</b>\nNotifications only: I tell you when agents need you, finish or fail. Replies, commands and actions are off (Aven › Settings › Telegram)."
		case c.notifOff:
			h += "\n\nNotifications are off: I don't tell you when agents need you, finish or fail (Aven › Settings › Telegram)."
		}
		_, _ = s.reply(ctx, api, m, h, nil)
	case "agents":
		s.cmdAgents(ctx, api, m, project)
	case "worktrees":
		s.cmdWorktrees(ctx, api, m, project, args)
	case "read":
		s.cmdRead(ctx, api, m, project, args)
	case "stop":
		s.cmdStop(ctx, api, m, project, args)
	case "new":
		s.cmdNew(ctx, api, m, args)
	case "clear":
		_, _ = s.db.ExecContext(ctx, `DELETE FROM telegram_threads WHERE chat_id = ? AND thread_id = ?`, m.Chat.ID, topicOf(m))
		_, _ = s.reply(ctx, api, m, "New conversation: the assistant forgets what was said here before.", nil)
	case "bind":
		s.bind(ctx, api, m)
	default:
		_, _ = s.reply(ctx, api, m, "I don't know /"+esc(cmd)+". /help lists what I can do.", nil)
	}
}

func (s *Service) fail(ctx context.Context, api *API, m *Message, err error) {
	_, _ = s.reply(ctx, api, m, esc(err.Error()), nil)
}

func (s *Service) cmdAgents(ctx context.Context, api *API, m *Message, project string) {
	w, err := s.world(ctx)
	if err != nil {
		s.fail(ctx, api, m, err)
		return
	}
	var agents []*avenv1.Agent
	for _, a := range w.agents {
		if p := w.agentProject(a); project == "" || p != nil && p.GetId() == project {
			agents = append(agents, a)
		}
	}
	where := func(a *avenv1.Agent) string {
		wt := worktreeLabel(w.worktrees[a.GetWorktreeId()])
		if a.GetInstant() || wt == "" {
			wt = machineWidePlace(a, "instant")
		}
		if p := w.agentProject(a); project == "" && p != nil {
			wt = p.GetName() + " / " + wt
		}
		return wt
	}
	s.replyLines(ctx, api, m, formatAgentList(agents, where, s.now()))
}

// replyLines replies with lines, split over messages under the limit.
func (s *Service) replyLines(ctx context.Context, api *API, m *Message, lines []string) {
	var b strings.Builder
	for _, l := range lines {
		if b.Len()+len(l)+1 > chunkLimit && b.Len() > 0 {
			_, _ = s.reply(ctx, api, m, b.String(), nil)
			b.Reset()
		}
		b.WriteString(l + "\n")
	}
	if b.Len() > 0 {
		_, _ = s.reply(ctx, api, m, b.String(), nil)
	}
}

func (s *Service) cmdWorktrees(ctx context.Context, api *API, m *Message, project, args string) {
	w, err := s.world(ctx)
	if err != nil {
		s.fail(ctx, api, m, err)
		return
	}
	var p *avenv1.Project
	if args != "" {
		if p = w.findProject(args); p == nil {
			_, _ = s.reply(ctx, api, m, "No project "+esc(args)+". Projects: "+esc(projectNames(w)), nil)
			return
		}
	} else if project != "" {
		p = w.project(project)
	}
	running := map[string]int{}
	for _, a := range w.agents {
		if live(a) {
			running[a.GetWorktreeId()]++
		}
	}
	var wts []*avenv1.Worktree
	for _, wt := range w.worktrees {
		if p == nil || wt.GetProjectId() == p.GetId() {
			wts = append(wts, wt)
		}
	}
	sort.Slice(wts, func(i, j int) bool {
		if wts[i].GetProjectId() != wts[j].GetProjectId() {
			return wts[i].GetProjectId() < wts[j].GetProjectId()
		}
		return worktreeLabel(wts[i]) < worktreeLabel(wts[j])
	})
	var lines []string
	for _, wt := range wts {
		l := "<code>" + esc(worktreeLabel(wt)) + "</code>"
		if p == nil {
			if pp := w.project(wt.GetProjectId()); pp != nil {
				l = esc(pp.GetName()) + " / " + l
			}
		}
		if wt.GetIsMain() {
			l += " · main checkout"
		}
		if wt.GetDirty() {
			l += " · changes"
		}
		if n := running[wt.GetId()]; n > 0 {
			l += fmt.Sprintf(" · %d agent%s", n, plural(n))
		}
		lines = append(lines, l)
	}
	if len(lines) == 0 {
		_, _ = s.reply(ctx, api, m, "No worktrees.", nil)
		return
	}
	s.replyLines(ctx, api, m, lines)
}

func plural(n int) string {
	if n == 1 {
		return ""
	}
	return "s"
}

func projectNames(w *world) string {
	var names []string
	for _, p := range w.projects {
		names = append(names, p.GetName())
	}
	if len(names) == 0 {
		return "none"
	}
	return strings.Join(names, ", ")
}

const (
	noticeLines = 20
	moreLines   = 60
	maxRead     = 200
)

func (s *Service) cmdRead(ctx context.Context, api *API, m *Message, project, args string) {
	fields := strings.Fields(args)
	n := 40
	if len(fields) > 1 {
		if v, err := strconv.Atoi(fields[len(fields)-1]); err == nil {
			n = max(1, min(v, maxRead))
			fields = fields[:len(fields)-1]
		}
	}
	w, err := s.world(ctx)
	if err != nil {
		s.fail(ctx, api, m, err)
		return
	}
	a, err := w.findAgent(strings.Join(fields, " "), project)
	if err != nil {
		s.fail(ctx, api, m, err)
		return
	}
	s.audit(m.From.ID, "read", "agent", a.GetId(), "lines", n)
	s.record(ctx, avenv1.InteractionVerb_INTERACTION_VERB_READ_SCREEN, a.GetSessionId(), a.GetId())
	s.sendTail(ctx, api, m, w, a, n)
}

// sendTail replies with the agent's last n lines, split over messages.
func (s *Service) sendTail(ctx context.Context, api *API, m *Message, w *world, a *avenv1.Agent, n int) {
	text, err := s.readTail(ctx, a.GetSessionId(), n)
	if err != nil {
		s.fail(ctx, api, m, err)
		return
	}
	head := "<b>" + esc(agentName(a)) + "</b> · " + esc(worktreeLabel(w.worktrees[a.GetWorktreeId()])) + " · " + esc(stateWord(a.GetStatus())) + "\n"
	if strings.TrimSpace(text) == "" {
		_, _ = s.reply(ctx, api, m, head+"<i>No output.</i>", nil)
		return
	}
	lines := strings.Split(text, "\n")
	var parts []string
	var cur []string
	size := 0
	for _, l := range lines {
		if size+len(esc(l))+1 > chunkLimit-200 && len(cur) > 0 {
			parts = append(parts, strings.Join(cur, "\n"))
			cur, size = nil, 0
		}
		cur = append(cur, l)
		size += len(esc(l)) + 1
	}
	parts = append(parts, strings.Join(cur, "\n"))
	for i, p := range parts {
		h := ""
		if i == 0 {
			h = head
		}
		msg, err := s.reply(ctx, api, m, h+pre(p, chunkLimit-200), nil)
		if err == nil && msg != nil {
			s.rememberMessage(ctx, msg.Chat.ID, msg.MessageID, a.GetId(), a.GetSessionId(), a.GetWorktreeId(), "read")
		}
	}
}

func (s *Service) cmdStop(ctx context.Context, api *API, m *Message, project, args string) {
	w, err := s.world(ctx)
	if err != nil {
		s.fail(ctx, api, m, err)
		return
	}
	a, err := w.findAgent(args, project)
	if err != nil {
		s.fail(ctx, api, m, err)
		return
	}
	if !live(a) {
		_, _ = s.reply(ctx, api, m, esc(agentName(a))+" has ended already.", nil)
		return
	}
	kb := &Keyboard{InlineKeyboard: [][]Button{{
		{Text: "Stop " + clip(agentName(a), 30), CallbackData: s.callback(ctx, m.Chat.ID, "stop", a.GetId())},
		{Text: "Cancel", CallbackData: s.callback(ctx, m.Chat.ID, "cancel", "")},
	}}}
	_, _ = s.reply(ctx, api, m, "Stop <b>"+esc(agentName(a))+"</b> on <code>"+esc(worktreeLabel(w.worktrees[a.GetWorktreeId()]))+"</code>? Its terminal ends; unsaved work in it is lost.", kb)
}

type newPayload struct {
	Project string `json:"project"`
	Name    string `json:"name"`
	Prompt  string `json:"prompt"`
}

func (s *Service) cmdNew(ctx context.Context, api *API, m *Message, args string) {
	fields := strings.Fields(args)
	if len(fields) < 2 {
		_, _ = s.reply(ctx, api, m, "Usage: /new &lt;project&gt; &lt;name&gt; [prompt]", nil)
		return
	}
	w, err := s.world(ctx)
	if err != nil {
		s.fail(ctx, api, m, err)
		return
	}
	p := w.findProject(fields[0])
	if p == nil {
		_, _ = s.reply(ctx, api, m, "No project "+esc(fields[0])+". Projects: "+esc(projectNames(w)), nil)
		return
	}
	name := fields[1]
	prompt := ""
	if _, rest, ok := strings.Cut(args, " "+name); ok {
		prompt = strings.TrimSpace(rest)
	}
	pl := newPayload{Project: p.GetId(), Name: name, Prompt: prompt}
	body := "<b>New worktree</b> on " + esc(s.opts.Hostname) + "\nproject: <code>" + esc(p.GetName()) + "</code>\nname and branch: <code>" + esc(name) + "</code>\nagent: Claude Code"
	if prompt != "" {
		body += "\nprompt:\n" + pre(prompt, 2000)
	}
	kb := &Keyboard{InlineKeyboard: [][]Button{{
		{Text: "Run", CallbackData: s.callback(ctx, m.Chat.ID, "new", pl)},
		{Text: "Dismiss", CallbackData: s.callback(ctx, m.Chat.ID, "cancel", "")},
	}}}
	_, _ = s.reply(ctx, api, m, body, kb)
}

// replyToAgent types a Telegram reply into the agent's terminal.
func (s *Service) replyToAgent(ctx context.Context, api *API, m *Message, am *agentMessage) {
	c, _ := s.snapshot()
	if c.notifOnly {
		_, _ = s.reply(ctx, api, m, "Notifications only: replies are not typed into agents. Turn it off in Aven › Settings › Telegram.", nil)
		return
	}
	text := strings.TrimRight(m.Text, "\n")
	if text == "" {
		return
	}
	s.audit(m.From.ID, "typed into agent", "agent", am.agentID, "session", am.sessionID, "chars", len(text))
	started := s.now()
	go func() {
		ctx := context.WithoutCancel(ctx)
		if err := s.typeText(ctx, am.sessionID, text, true); err != nil {
			_, _ = s.reply(ctx, api, m, "Could not type into the agent: "+esc(err.Error()), nil)
			return
		}
		s.record(ctx, avenv1.InteractionVerb_INTERACTION_VERB_TYPED, am.sessionID, am.agentID)
		msg := "Typed into the agent."
		if s.watchReply(am.agentID, am.sessionID, m, started) {
			msg += " Its reply will follow here."
		}
		_, _ = s.reply(ctx, api, m, msg, nil)
	}()
}

// ---- buttons

func (s *Service) onCallback(ctx context.Context, api *API, q *CallbackQuery) {
	c, _ := s.snapshot()
	if c.userID == 0 || q.From.ID != c.userID {
		s.log.Debug("telegram: ignored a button press from someone who is not paired", "from", q.From.ID)
		_ = api.AnswerCallbackQuery(ctx, q.ID, "")
		return
	}
	if ok, _ := s.allowInbound(); !ok {
		_ = api.AnswerCallbackQuery(ctx, q.ID, "Too many presses; wait a moment.")
		return
	}
	cb, err := s.lookupCallback(ctx, q.Data)
	if err != nil || cb == nil || q.Message == nil || cb.chat != q.Message.Chat.ID {
		_ = api.AnswerCallbackQuery(ctx, q.ID, "This button no longer works.")
		return
	}
	readOnly := cb.kind == "more" || cb.kind == "cancel" || cb.kind == "dismiss"
	if c.notifOnly && !readOnly {
		_ = api.AnswerCallbackQuery(ctx, q.ID, "Notifications only: actions are off.")
		return
	}
	switch cb.kind {
	case "more":
		_ = api.AnswerCallbackQuery(ctx, q.ID, "")
		var id string
		_ = json.Unmarshal(cb.payload, &id)
		w, err := s.world(ctx)
		if err == nil {
			var a *avenv1.Agent
			if a, err = w.findAgent(id, ""); err == nil {
				s.audit(q.From.ID, "read", "agent", id, "lines", moreLines)
				s.sendTail(ctx, api, q.Message, w, a, moreLines)
			}
		}
		if err != nil {
			s.fail(ctx, api, q.Message, err)
		}
	case "option":
		var p optionPayload
		_ = json.Unmarshal(cb.payload, &p)
		s.pressOption(ctx, api, q, p)
	case "stop":
		var id string
		_ = json.Unmarshal(cb.payload, &id)
		_ = api.AnswerCallbackQuery(ctx, q.ID, "")
		s.audit(q.From.ID, "stop agent", "agent", id)
		res := "Stopped."
		if err := s.stopAgent(ctx, id); err != nil {
			res = "Could not stop it: " + esc(err.Error())
		}
		s.settle(ctx, api, q.Message, res)
	case "cancel", "dismiss":
		_ = api.AnswerCallbackQuery(ctx, q.ID, "")
		s.settle(ctx, api, q.Message, "Dismissed.")
	case "new":
		var p newPayload
		_ = json.Unmarshal(cb.payload, &p)
		_ = api.AnswerCallbackQuery(ctx, q.ID, "Starting…")
		s.settle(ctx, api, q.Message, "Running…")
		s.audit(q.From.ID, "new worktree", "project", p.Project, "name", p.Name)
		go func() {
			ctx := context.WithoutCancel(ctx)
			wt, a, err := s.newWorktreeAgent(ctx, p.Project, p.Name, p.Prompt)
			switch {
			case err != nil && wt == nil:
				s.settle(ctx, api, q.Message, "Failed: "+esc(err.Error()))
			case err != nil:
				s.settle(ctx, api, q.Message, "Made worktree <code>"+esc(worktreeLabel(wt))+"</code>, but the agent did not start: "+esc(err.Error()))
			default:
				s.settle(ctx, api, q.Message, "Done: worktree <code>"+esc(worktreeLabel(wt))+"</code>, agent <code>"+shortID(a.GetId())+"</code>. I'll tell you when it needs you.")
			}
		}()
	case "run", "dismiss_action", "allow_fetch", "always_fetch":
		s.resolveAction(ctx, api, q, cb)
	default:
		_ = api.AnswerCallbackQuery(ctx, q.ID, "This button no longer works.")
	}
}

// settle replaces a card's buttons with a result line.
func (s *Service) settle(ctx context.Context, api *API, msg *Message, result string) {
	body := s.body(ctx, msg) + "\n\n" + result
	if err := api.EditMessageText(ctx, &outMessage{ChatID: msg.Chat.ID, MessageID: msg.MessageID, Text: body, ParseMode: "HTML"}); err != nil {
		s.log.Debug("telegram: settle card", "err", err)
	}
}

type optionPayload struct {
	Agent string `json:"agent"`
	Num   int    `json:"num"`
	Label string `json:"label"`
	// Keys picks it (chat.Option.Keys); empty in older callbacks: the number.
	Keys []byte `json:"keys,omitempty"`
}

// pressOption types a prompt's choice when the agent still waits.
func (s *Service) pressOption(ctx context.Context, api *API, q *CallbackQuery, p optionPayload) {
	as, err := s.listAgents(ctx)
	if err != nil {
		_ = api.AnswerCallbackQuery(ctx, q.ID, clip(err.Error(), 180))
		return
	}
	var a *avenv1.Agent
	for _, x := range as {
		if x.GetId() == p.Agent {
			a = x
		}
	}
	if a == nil || a.GetStatus() != avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT {
		_ = api.AnswerCallbackQuery(ctx, q.ID, "The agent is not waiting for this any more.")
		return
	}
	s.audit(q.From.ID, "chose option", "agent", p.Agent, "option", p.Num)
	keys := p.Keys
	if len(keys) == 0 {
		keys = []byte(strconv.Itoa(p.Num))
	}
	if err := s.write(ctx, a.GetSessionId(), keys); err != nil {
		_ = api.AnswerCallbackQuery(ctx, q.ID, clip("Could not type: "+err.Error(), 180))
		return
	}
	_ = api.AnswerCallbackQuery(ctx, q.ID, "Chose "+strconv.Itoa(p.Num))
	s.settle(ctx, api, q.Message, "Chose <b>"+strconv.Itoa(p.Num)+". "+esc(p.Label)+"</b>.")
}

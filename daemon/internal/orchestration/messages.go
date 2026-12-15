package orchestration

import (
	"context"
	"fmt"
	"strings"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const messageCols = `id, dispatch_id, type, from_agent_id, from_session_id, to_agent_id, to_session_id, subject, body, reply_to, report_path, read, created_at, from_user, to_user`

func scanMessage(r interface{ Scan(...any) error }) (*avenv1.OrchestrationMessage, error) {
	m := &avenv1.OrchestrationMessage{}
	var t int32
	err := r.Scan(&m.Id, &m.DispatchId, &t, &m.FromAgentId, &m.FromSessionId, &m.ToAgentId, &m.ToSessionId,
		&m.Subject, &m.Body, &m.ReplyTo, &m.ReportPath, &m.Read, &m.CreatedAtUnixMs, &m.FromUser, &m.ToUser)
	m.Type = avenv1.OrchestrationMessageType(t)
	return m, err
}

func (s *Service) queryMessages(ctx context.Context, q string, args ...any) ([]*avenv1.OrchestrationMessage, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT `+messageCols+` FROM orchestration_messages `+q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*avenv1.OrchestrationMessage
	for rows.Next() {
		m, err := scanMessage(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, m)
	}
	return out, rows.Err()
}

// toParty is the WHERE clause for messages addressed to party: an agent
// id, or a session id with no agent. Never the user's (to_user, with both
// empty).
const toParty = `(to_user = 0 AND (to_agent_id = ? OR (to_agent_id = '' AND to_session_id = ?)))`

// recipient is one end of a message: an agent, a terminal, or the user.
type recipient struct {
	agentID, sessionID string
	user               bool
}

func (r recipient) party() string {
	if r.agentID != "" {
		return r.agentID
	}
	return r.sessionID
}

// is: the caller is this party.
func (r recipient) is(c *caller) bool {
	if r.user || c.user {
		return r.user && c.user
	}
	if r.agentID != "" {
		return r.agentID == c.agentID
	}
	return r.sessionID != "" && r.sessionID == c.sessionID
}

// addressedTo: m was sent to the caller.
func addressedTo(m *avenv1.OrchestrationMessage, c *caller) bool {
	return recipient{agentID: m.GetToAgentId(), sessionID: m.GetToSessionId(), user: m.GetToUser()}.is(c)
}

type relationKind int

const (
	relNone relationKind = iota
	// relCoordinator: the other side coordinates the caller (or started it).
	relCoordinator
	// relWorker: the other side works for the caller (or the caller
	// started it).
	relWorker
)

// relation is what to is to the caller, and the dispatch between them
// when there is one.
func (s *Service) relation(ctx context.Context, c *caller, to recipient) (relationKind, string) {
	if c.agentID != "" {
		if d, err := s.dispatchOfWorker(ctx, c.agentID); err == nil && coordinatorOf(d).matches(to) {
			return relCoordinator, d.GetId()
		}
	}
	if to.agentID != "" {
		if d, err := s.dispatchOfWorker(ctx, to.agentID); err == nil && coordinatorOf(d).is(c) {
			return relWorker, d.GetId()
		}
		if c.agentID != "" {
			if a, err := s.ag.Get(ctx, to.agentID); err == nil && a.GetParentAgentId() == c.agentID {
				return relWorker, ""
			}
			if a, err := s.ag.Get(ctx, c.agentID); err == nil && a.GetParentAgentId() == to.agentID {
				return relCoordinator, ""
			}
		}
	}
	return relNone, ""
}

// matches: r and o are the same party.
func (r recipient) matches(o recipient) bool {
	if r.user || o.user {
		return r.user && o.user
	}
	if r.agentID != "" || o.agentID != "" {
		return r.agentID == o.agentID
	}
	return r.sessionID == o.sessionID
}

// mayDirect: messages that direct a worker (types into it) follow the
// machine's switch, like starting one; replies and reports upwards do not.
func (s *Service) mayDirect(ctx context.Context) error {
	st, err := s.Settings(ctx)
	if err != nil {
		return err
	}
	if !st.GetAllowAgentActions() {
		return rpc.FailedPrecondition("agents may not direct other agents on this machine: turn on \"Let agents start worktrees and agents\" in Settings › Agents")
	}
	return nil
}

// coordinatorOf is the other side of d for its worker.
func coordinatorOf(d *avenv1.Dispatch) recipient {
	return recipient{agentID: d.GetCoordinatorAgentId(), sessionID: d.GetCoordinatorSessionId()}
}

// Send stores a message from c and notifies its recipient.
func (s *Service) Send(ctx context.Context, c *caller, r *avenv1.SendOrchestrationMessage) (*avenv1.OrchestrationMessage, error) {
	t := r.GetType()
	if t == avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_UNSPECIFIED {
		t = avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_MESSAGE
	}
	if t == avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_SYSTEM {
		return nil, rpc.InvalidArgument("system messages come from Aven only")
	}
	m := &avenv1.OrchestrationMessage{
		Id: ids.New("msg"), Type: t, FromAgentId: c.agentID, FromSessionId: c.sessionID, FromUser: c.user,
		Subject: strings.TrimSpace(r.GetSubject()), Body: r.GetBody(), ReplyTo: r.GetReplyTo(), ReportPath: r.GetReportPath(),
	}
	var to recipient
	switch {
	case c.user && t != avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_REPLY:
		var err error
		if to, err = s.userRecipient(ctx, t, r.GetTo()); err != nil {
			return nil, err
		}
	case t == avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_REPLY:
		if r.GetReplyTo() == "" {
			return nil, rpc.InvalidArgument("a reply needs the id of the message it answers (--id)")
		}
		orig, err := s.message(ctx, r.GetReplyTo())
		if err != nil {
			return nil, err
		}
		if !addressedTo(orig, c) {
			return nil, rpc.InvalidArgument("message %s was not sent to the caller; reply only to its own messages", orig.GetId())
		}
		to, m.DispatchId = recipient{agentID: orig.GetFromAgentId(), sessionID: orig.GetFromSessionId(), user: orig.GetFromUser()}, orig.GetDispatchId()
		if c.user {
			// The user is no side of a dispatch (Dispatch.coordinator_*).
			m.DispatchId = ""
		}
		if m.Subject == "" {
			m.Subject = "Re: " + orig.GetSubject()
		}
	case r.GetTo() == "":
		// ask, escalation, worker-done, or a plain message: the coordinator.
		d, err := s.dispatchOfWorker(ctx, c.agentID)
		if err != nil {
			return nil, rpc.InvalidArgument("--to is required: the caller is not a worker, so it has no coordinator")
		}
		to, m.DispatchId = coordinatorOf(d), d.GetId()
	case strings.HasPrefix(r.GetTo(), "dsp_"):
		d, err := s.dispatch(ctx, r.GetTo())
		if err != nil {
			return nil, err
		}
		m.DispatchId = d.GetId()
		switch {
		case c.agentID != "" && d.GetWorkerAgentId() == c.agentID:
			to = coordinatorOf(d)
		case coordinatorOf(d).is(c):
			to = recipient{agentID: d.GetWorkerAgentId()}
			if err := s.mayDirect(ctx); err != nil {
				return nil, err
			}
		default:
			return nil, rpc.InvalidArgument("dispatch %s is not the caller's: it is neither its coordinator nor its worker", d.GetId())
		}
	default:
		if strings.HasPrefix(r.GetTo(), "agt_") {
			if _, err := s.ag.Get(ctx, r.GetTo()); err != nil {
				return nil, err
			}
			to = recipient{agentID: r.GetTo()}
		} else {
			sess, err := s.terms.Get(r.GetTo())
			if err != nil {
				return nil, rpc.NotFound("no dispatch, agent or terminal %q", r.GetTo())
			}
			to = recipient{agentID: sess.GetAgentId(), sessionID: sess.GetId()}
		}
		// Only along the caller's own dispatch relations: its coordinator
		// (or the agent that started it) and its workers (or the agents it
		// started), so an agent cannot type into any idle agent.
		rel, dispatchID := s.relation(ctx, c, to)
		switch rel {
		case relNone:
			return nil, rpc.InvalidArgument("%s is neither the caller's coordinator nor one of its workers; agents message only those", r.GetTo())
		case relWorker:
			if err := s.mayDirect(ctx); err != nil {
				return nil, err
			}
		}
		m.DispatchId = dispatchID
	}
	m.ToAgentId, m.ToSessionId, m.ToUser = to.agentID, to.sessionID, to.user

	if t == avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_WORKER_DONE {
		if m.DispatchId == "" {
			return nil, rpc.InvalidArgument("worker-done is for workers; the caller has no dispatch")
		}
		if m.Subject == "" {
			m.Subject = "Done"
			if r.GetFailed() {
				m.Subject = "Failed"
			}
		}
		st := avenv1.DispatchStatus_DISPATCH_STATUS_DONE
		if r.GetFailed() {
			st = avenv1.DispatchStatus_DISPATCH_STATUS_FAILED
		}
		d, changed, err := s.settle(ctx, m.DispatchId, st, m.Body, m.ReportPath)
		if err != nil {
			return nil, err
		}
		if !changed {
			return nil, rpc.FailedPrecondition("dispatch %s is already %s", d.GetId(), statusWord(d.GetStatus()))
		}
		if m.Subject == "Done" || m.Subject == "Failed" {
			m.Subject += ": " + d.GetTaskTitle()
		}
	}
	if m.Subject == "" && m.Body == "" {
		return nil, rpc.InvalidArgument("the message is empty")
	}
	if err := s.insertMessage(ctx, m); err != nil {
		return nil, err
	}
	return m, nil
}

// userRecipient is whom a message from the user goes to: any agent or
// terminal on this machine, as the user may type into any of them in the
// app; a dispatch means its worker. The user is no side of a dispatch, so
// worker-done, escalations and messages without --to are refused.
func (s *Service) userRecipient(ctx context.Context, t avenv1.OrchestrationMessageType, sel string) (recipient, error) {
	switch t {
	case avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_MESSAGE, avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_QUESTION:
	default:
		return recipient{}, rpc.InvalidArgument("outside an Aven terminal, send a message or a question; worker-done and escalations are for workers")
	}
	switch {
	case strings.TrimSpace(sel) == "":
		return recipient{}, rpc.InvalidArgument("--to is required outside an Aven terminal: an agent id, a terminal id or a dispatch id")
	case strings.HasPrefix(sel, "dsp_"):
		d, err := s.dispatch(ctx, sel)
		if err != nil {
			return recipient{}, err
		}
		return recipient{agentID: d.GetWorkerAgentId()}, nil
	case strings.HasPrefix(sel, "agt_"):
		if _, err := s.ag.Get(ctx, sel); err != nil {
			return recipient{}, err
		}
		return recipient{agentID: sel}, nil
	}
	sess, err := s.terms.Get(sel)
	if err != nil {
		return recipient{}, rpc.NotFound("no dispatch, agent or terminal %q", sel)
	}
	return recipient{agentID: sess.GetAgentId(), sessionID: sess.GetId()}, nil
}

func statusWord(st avenv1.DispatchStatus) string {
	return strings.ToLower(strings.TrimPrefix(st.String(), "DISPATCH_STATUS_"))
}

func (s *Service) message(ctx context.Context, id string) (*avenv1.OrchestrationMessage, error) {
	m, err := scanMessage(s.db.QueryRowContext(ctx, `SELECT `+messageCols+` FROM orchestration_messages WHERE id = ?`, id))
	if isNoRows(err) {
		return nil, rpc.NotFound("message %q not found", id)
	}
	return m, err
}

func (s *Service) insertMessage(ctx context.Context, m *avenv1.OrchestrationMessage) error {
	m.CreatedAtUnixMs = s.opts.Now().UnixMilli()
	_, err := s.db.ExecContext(ctx, `INSERT INTO orchestration_messages(`+messageCols+`) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		m.Id, m.DispatchId, m.Type, m.FromAgentId, m.FromSessionId, m.ToAgentId, m.ToSessionId,
		m.Subject, m.Body, m.ReplyTo, m.ReportPath, m.Read, m.CreatedAtUnixMs, m.FromUser, m.ToUser)
	if err != nil {
		return err
	}
	s.publishMessage(m)
	if !m.ToUser {
		// The user's are in the app's inbox (a notification).
		go s.notify(recipient{agentID: m.ToAgentId, sessionID: m.ToSessionId})
	}
	return nil
}

func (s *Service) publishMessage(m *avenv1.OrchestrationMessage) {
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_OrchestrationMessageUpserted{OrchestrationMessageUpserted: proto.Clone(m).(*avenv1.OrchestrationMessage)}})
}

// Check returns the caller's messages, oldest first, and marks them read
// unless peek.
func (s *Service) Check(ctx context.Context, c *caller, r *avenv1.CheckOrchestrationMessages) ([]*avenv1.OrchestrationMessage, error) {
	q, args := `WHERE `+toParty, []any{c.party(), c.sessionID}
	if c.user {
		q, args = `WHERE to_user = 1`, nil
	}
	if !r.GetAll() {
		q += ` AND read = 0`
	}
	list, err := s.queryMessages(ctx, q+` ORDER BY rowid`, args...)
	if err != nil {
		return nil, err
	}
	if r.GetPeek() {
		return list, nil
	}
	var unread []string
	for _, m := range list {
		if !m.Read {
			unread = append(unread, m.Id)
		}
	}
	if err := s.MarkRead(ctx, unread); err != nil {
		return nil, err
	}
	return list, nil
}

// ListMessages returns messages newest first, to or from party when set.
func (s *Service) ListMessages(ctx context.Context, party string, limit int) ([]*avenv1.OrchestrationMessage, error) {
	if limit <= 0 || limit > 500 {
		limit = 200
	}
	if party == "" {
		return s.queryMessages(ctx, `ORDER BY rowid DESC LIMIT ?`, limit)
	}
	return s.queryMessages(ctx, `WHERE to_agent_id = ? OR to_session_id = ? OR from_agent_id = ? OR from_session_id = ? ORDER BY rowid DESC LIMIT ?`,
		party, party, party, party, limit)
}

// MarkRead marks messages read.
func (s *Service) MarkRead(ctx context.Context, ids []string) error {
	for _, id := range ids {
		res, err := s.db.ExecContext(ctx, `UPDATE orchestration_messages SET read = 1 WHERE id = ? AND read = 0`, id)
		if err != nil {
			return err
		}
		if n, _ := res.RowsAffected(); n == 0 {
			continue
		}
		if m, err := s.message(ctx, id); err == nil {
			s.publishMessage(m)
		}
	}
	return nil
}

// NoticeText is what the recipient's terminal gets for n unread messages,
// fromUser of them from the user (`aven` outside a terminal).
func NoticeText(n, fromUser int) string {
	what := "1 orchestration message"
	if n != 1 {
		what = fmt.Sprintf("%d orchestration messages", n)
	}
	switch {
	case fromUser <= 0:
	case fromUser >= n:
		what += " from the user"
	default:
		what += fmt.Sprintf(", %d from the user", fromUser)
	}
	return "You have " + what + ". Run `aven orchestration check`."
}

// notify tells to about its unread messages, once per batch, by typing
// the notice into its terminal and Enter, which starts the agent's next
// turn. Only an agent CLI Aven started gets it, and only while IDLE (later,
// on its next idle, when it is busy), with no draft or recent typing of
// the user in its input line. Anyone else (a plain shell, `claude` run by
// hand in one) has the Inbox and `aven orchestration check --wait`:
// nothing is written into a terminal whose program Aven does not know.
func (s *Service) notify(to recipient) {
	ctx := context.Background()
	s.noticeMu.Lock()
	defer s.noticeMu.Unlock()
	party := to.party()
	if to.agentID == "" {
		return
	}
	var newest int64
	var unread, fromUser int
	err := s.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(rowid), 0), COUNT(*), COALESCE(SUM(from_user), 0) FROM orchestration_messages WHERE read = 0 AND `+toParty,
		party, to.sessionID).Scan(&newest, &unread, &fromUser)
	if err != nil || unread == 0 || newest <= s.noticed[party] {
		return
	}
	a, err := s.ag.Get(ctx, to.agentID)
	if err != nil || a.GetSessionId() == "" || a.GetKind() == agents.KindShell {
		return
	}
	if a.GetStatus() != avenv1.AgentStatus_AGENT_STATUS_IDLE {
		return // typed on its next idle (Run)
	}
	now := time.Now()
	// Without hooks, IDLE means the output went quiet, which a long tool
	// call looks like too: wait until it has been quiet a while longer.
	if a.GetKind() != agents.KindClaudeCode {
		if idle := now.Sub(time.UnixMilli(a.GetUpdatedAtUnixMs())); idle < s.opts.QuietIdleGrace {
			s.retryNotice(to, s.opts.QuietIdleGrace-idle)
			return
		}
	}
	// The user is typing there: Enter would submit their draft.
	if at, draft, err := s.terms.UserInput(a.GetSessionId()); err == nil {
		if draft {
			s.retryNotice(to, s.opts.TypingQuiet)
			return
		}
		if since := now.Sub(at); !at.IsZero() && since < s.opts.TypingQuiet {
			s.retryNotice(to, s.opts.TypingQuiet-since)
			return
		}
	}
	s.noticed[party] = newest
	if err := s.typeText(a.GetSessionId(), NoticeText(unread, fromUser), true); err != nil {
		delete(s.noticed, party)
	}
}

// retryNotice tries notify again after d, once per party at a time.
// Call with noticeMu held.
func (s *Service) retryNotice(to recipient, d time.Duration) {
	party := to.party()
	if s.retrying[party] {
		return
	}
	s.retrying[party] = true
	time.AfterFunc(d, func() {
		s.noticeMu.Lock()
		delete(s.retrying, party)
		s.noticeMu.Unlock()
		s.notify(to)
	})
}

// Run follows agent changes until ctx is done: an agent that turns idle
// gets the notice it was waiting for, and a worker that ends without
// worker-done fails (or is stopped) and its coordinator hears of it.
func (s *Service) Run(ctx context.Context) {
	for e := range s.bus.Subscribe(ctx) {
		a := e.GetAgentUpserted()
		if a == nil {
			continue
		}
		switch a.GetStatus() {
		case avenv1.AgentStatus_AGENT_STATUS_IDLE:
			go s.notify(recipient{agentID: a.GetId()})
		case avenv1.AgentStatus_AGENT_STATUS_DONE, avenv1.AgentStatus_AGENT_STATUS_ERROR:
			s.workerEnded(ctx, a)
		}
	}
}

func (s *Service) workerEnded(ctx context.Context, a *avenv1.Agent) {
	d, err := s.dispatchOfWorker(ctx, a.GetId())
	if err != nil || d.GetStatus() != avenv1.DispatchStatus_DISPATCH_STATUS_RUNNING {
		return
	}
	st, why := avenv1.DispatchStatus_DISPATCH_STATUS_FAILED, "The worker exited without reporting"
	if a.GetStatusDetail() != "" {
		why += " (" + a.GetStatusDetail() + ")"
	}
	if a.GetStatus() == avenv1.AgentStatus_AGENT_STATUS_DONE && a.GetStatusDetail() == "stopped" {
		st, why = avenv1.DispatchStatus_DISPATCH_STATUS_STOPPED, "Stopped from Aven"
	}
	d, changed, err := s.settle(ctx, d.GetId(), st, why, "")
	if err != nil || !changed {
		return
	}
	s.systemMessage(ctx, d, statusTitle(st)+": "+d.GetTaskTitle(), why)
}

// systemMessage tells d's coordinator, from Aven, what became of d.
func (s *Service) systemMessage(ctx context.Context, d *avenv1.Dispatch, subject, body string) {
	to := coordinatorOf(d)
	_ = s.insertMessage(ctx, &avenv1.OrchestrationMessage{
		Id: ids.New("msg"), DispatchId: d.GetId(), Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_SYSTEM,
		FromAgentId: d.GetWorkerAgentId(), ToAgentId: to.agentID, ToSessionId: to.sessionID,
		Subject: subject, Body: body,
	})
}

func statusTitle(st avenv1.DispatchStatus) string {
	w := statusWord(st)
	return strings.ToUpper(w[:1]) + w[1:]
}

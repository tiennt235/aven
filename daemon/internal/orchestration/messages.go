package orchestration

import (
	"context"
	"fmt"
	"strings"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

const messageCols = `id, dispatch_id, type, from_agent_id, from_session_id, to_agent_id, to_session_id, subject, body, reply_to, report_path, read, created_at`

func scanMessage(r interface{ Scan(...any) error }) (*avenv1.OrchestrationMessage, error) {
	m := &avenv1.OrchestrationMessage{}
	var t int32
	err := r.Scan(&m.Id, &m.DispatchId, &t, &m.FromAgentId, &m.FromSessionId, &m.ToAgentId, &m.ToSessionId,
		&m.Subject, &m.Body, &m.ReplyTo, &m.ReportPath, &m.Read, &m.CreatedAtUnixMs)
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
// id, or a session id with no agent.
const toParty = `(to_agent_id = ? OR (to_agent_id = '' AND to_session_id = ?))`

// recipient is one end of a message.
type recipient struct{ agentID, sessionID string }

func (r recipient) party() string {
	if r.agentID != "" {
		return r.agentID
	}
	return r.sessionID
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
		Id: ids.New("msg"), Type: t, FromAgentId: c.agentID, FromSessionId: c.sessionID,
		Subject: strings.TrimSpace(r.GetSubject()), Body: r.GetBody(), ReplyTo: r.GetReplyTo(), ReportPath: r.GetReportPath(),
	}
	var to recipient
	switch {
	case t == avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_REPLY:
		if r.GetReplyTo() == "" {
			return nil, rpc.InvalidArgument("a reply needs the id of the message it answers (--id)")
		}
		orig, err := s.message(ctx, r.GetReplyTo())
		if err != nil {
			return nil, err
		}
		to, m.DispatchId = recipient{agentID: orig.GetFromAgentId(), sessionID: orig.GetFromSessionId()}, orig.GetDispatchId()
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
		if d.GetWorkerAgentId() == c.agentID {
			to = coordinatorOf(d)
		} else {
			to = recipient{agentID: d.GetWorkerAgentId()}
		}
	case strings.HasPrefix(r.GetTo(), "agt_"):
		if _, err := s.ag.Get(ctx, r.GetTo()); err != nil {
			return nil, err
		}
		to = recipient{agentID: r.GetTo()}
	default:
		sess, err := s.terms.Get(r.GetTo())
		if err != nil {
			return nil, rpc.NotFound("no dispatch, agent or terminal %q", r.GetTo())
		}
		to = recipient{agentID: sess.GetAgentId(), sessionID: sess.GetId()}
	}
	m.ToAgentId, m.ToSessionId = to.agentID, to.sessionID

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
	_, err := s.db.ExecContext(ctx, `INSERT INTO orchestration_messages(`+messageCols+`) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		m.Id, m.DispatchId, m.Type, m.FromAgentId, m.FromSessionId, m.ToAgentId, m.ToSessionId,
		m.Subject, m.Body, m.ReplyTo, m.ReportPath, m.Read, m.CreatedAtUnixMs)
	if err != nil {
		return err
	}
	s.publishMessage(m)
	go s.notify(recipient{agentID: m.ToAgentId, sessionID: m.ToSessionId})
	return nil
}

func (s *Service) publishMessage(m *avenv1.OrchestrationMessage) {
	s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_OrchestrationMessageUpserted{OrchestrationMessageUpserted: proto.Clone(m).(*avenv1.OrchestrationMessage)}})
}

// Check returns the caller's messages, oldest first, and marks them read
// unless peek.
func (s *Service) Check(ctx context.Context, c *caller, r *avenv1.CheckOrchestrationMessages) ([]*avenv1.OrchestrationMessage, error) {
	q := `WHERE ` + toParty
	if !r.GetAll() {
		q += ` AND read = 0`
	}
	list, err := s.queryMessages(ctx, q+` ORDER BY rowid`, c.party(), c.sessionID)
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

// NoticeText is what the recipient's terminal gets.
func NoticeText(n int) string {
	if n == 1 {
		return "You have 1 orchestration message. Run `aven orchestration check`."
	}
	return fmt.Sprintf("You have %d orchestration messages. Run `aven orchestration check`.", n)
}

// notify tells to about its unread messages, once per batch: an agent by
// typing the notice when it is idle (later, on its next idle, when it is
// busy), a plain shell by writing it to the terminal's output.
func (s *Service) notify(to recipient) {
	ctx := context.Background()
	s.noticeMu.Lock()
	defer s.noticeMu.Unlock()
	party := to.party()
	if party == "" {
		return
	}
	var newest int64
	var unread int
	err := s.db.QueryRowContext(ctx, `SELECT COALESCE(MAX(rowid), 0), COUNT(*) FROM orchestration_messages WHERE read = 0 AND `+toParty,
		party, to.sessionID).Scan(&newest, &unread)
	if err != nil || unread == 0 || newest <= s.noticed[party] {
		return
	}
	text := NoticeText(unread)
	if to.agentID != "" {
		a, err := s.ag.Get(ctx, to.agentID)
		if err != nil || a.GetSessionId() == "" {
			return
		}
		if a.GetKind() == agents.KindShell {
			if s.terms.Notice(a.GetSessionId(), text) == nil {
				s.noticed[party] = newest
			}
			return
		}
		if a.GetStatus() != avenv1.AgentStatus_AGENT_STATUS_IDLE {
			return // typed on its next idle (Run)
		}
		s.noticed[party] = newest
		if err := s.typeText(a.GetSessionId(), text, true); err != nil {
			delete(s.noticed, party)
		}
		return
	}
	if s.terms.Notice(to.sessionID, text) == nil {
		s.noticed[party] = newest
	}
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
	to := coordinatorOf(d)
	_ = s.insertMessage(ctx, &avenv1.OrchestrationMessage{
		Id: ids.New("msg"), DispatchId: d.GetId(), Type: avenv1.OrchestrationMessageType_ORCHESTRATION_MESSAGE_TYPE_SYSTEM,
		FromAgentId: a.GetId(), ToAgentId: to.agentID, ToSessionId: to.sessionID,
		Subject: statusTitle(st) + ": " + d.GetTaskTitle(), Body: why,
	})
}

func statusTitle(st avenv1.DispatchStatus) string {
	w := statusWord(st)
	return strings.ToUpper(w[:1]) + w[1:]
}

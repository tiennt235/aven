// Package assistant is the AVEN assistant (docs/specs/assistant.md): a chat
// that runs the user's own agent CLI (Claude Code or Codex) headless on the
// host. The CLI reads Aven's state through `avend mcp`, a stdio MCP server
// that forwards each tool call to this service with the run's one-time
// token. Aven makes no model API calls and holds no keys.
//
// It serves assistant_send (a stream of AssistantEvent), list/get/delete of
// threads, get/set settings, assistant_tool_call (internal, for `avend
// mcp`) and resolve_assistant_action (UNIMPLEMENTED until phase A3).
package assistant

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ids"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// CLI ids, the same as agent kinds.
const (
	CLIClaude = "claude-code"
	CLICodex  = "codex"
)

// Remote sends unary calls to connected machines (*machines.Service). An
// error reply may come back as a frame.
type Remote interface {
	Call(ctx context.Context, machineID string, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error)
}

// Options configures the service.
type Options struct {
	// AvendPath is the avend binary the CLI launches as `avend mcp`.
	AvendPath string
	// SocketPath is the host socket `avend mcp` dials.
	SocketPath string
	// RunRoot holds one directory per run (<DataDir>/assistant/runs).
	RunRoot string
	// Remote reaches other machines; nil means host only.
	Remote Remote
	// Hostname and OS describe the host in the system prompt and tools.
	Hostname, OS string
	// ClaudeCommand and CodexCommand override the CLI executables (tests).
	ClaudeCommand, CodexCommand string
	// RunTimeout bounds one run (default 10 minutes).
	RunTimeout time.Duration
	// Now overrides the clock (tests).
	Now func() time.Time
}

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	opts Options
	// local runs calls on this daemon in-process; set by Register.
	local interface {
		Call(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error)
	}

	probes probeCache
	// tap, when set, gets a copy of the CLI's stdout (tests record streams).
	tap io.Writer

	mu       sync.Mutex
	byThread map[string]*run // live run per thread
	byID     map[string]*run // live run per run id
}

var schema = []string{
	`CREATE TABLE assistant_threads (
		id TEXT PRIMARY KEY,
		title TEXT NOT NULL,
		created INTEGER NOT NULL,
		updated INTEGER NOT NULL,
		cli TEXT NOT NULL
	)`,
	`CREATE TABLE assistant_messages (
		thread_id TEXT NOT NULL REFERENCES assistant_threads(id) ON DELETE CASCADE,
		seq INTEGER NOT NULL,
		role TEXT NOT NULL,
		text TEXT NOT NULL,
		tools_json TEXT NOT NULL DEFAULT '[]',
		created INTEGER NOT NULL,
		PRIMARY KEY (thread_id, seq)
	)`,
	// Used from phase A3: proposed actions wait here for Run or Dismiss.
	`CREATE TABLE assistant_actions (
		id TEXT PRIMARY KEY,
		thread_id TEXT NOT NULL REFERENCES assistant_threads(id) ON DELETE CASCADE,
		seq INTEGER NOT NULL,
		tool TEXT NOT NULL,
		params_json TEXT NOT NULL,
		status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'done', 'failed', 'dismissed')),
		result_json TEXT NOT NULL DEFAULT '',
		created INTEGER NOT NULL
	)`,
	`CREATE TABLE assistant_settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	)`,
}

// New migrates the assistant schema and returns the service.
func New(ctx context.Context, db *store.DB, opts Options) (*Service, error) {
	if err := db.Migrate(ctx, "assistant", schema); err != nil {
		return nil, err
	}
	if opts.ClaudeCommand == "" {
		opts.ClaudeCommand = "claude"
	}
	if opts.CodexCommand == "" {
		opts.CodexCommand = "codex"
	}
	if opts.RunTimeout == 0 {
		opts.RunTimeout = 10 * time.Minute
	}
	if opts.Now == nil {
		opts.Now = time.Now
	}
	return &Service{db: db, opts: opts, byThread: map[string]*run{}, byID: map[string]*run{}}, nil
}

// Register serves the assistant calls on srv and uses srv for in-process
// reads of this daemon's state.
func (s *Service) Register(srv *rpc.Server) {
	s.local = srv
	srv.Stream("assistant_send", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
		return s.Send(ctx, f.GetAssistantSend(), func(e *avenv1.AssistantEvent) error {
			return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_AssistantEvent{AssistantEvent: e}})
		})
	})
	srv.Unary("list_assistant_threads", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		list, err := s.ListThreads(ctx)
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AssistantThreadList{AssistantThreadList: &avenv1.AssistantThreadList{Threads: list}}}, nil
	})
	srv.Unary("get_assistant_thread", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		d, err := s.GetThread(ctx, f.GetGetAssistantThread().GetThreadId())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AssistantThread{AssistantThread: d}}, nil
	})
	srv.Unary("delete_assistant_thread", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, s.DeleteThread(ctx, f.GetDeleteAssistantThread().GetThreadId())
	})
	srv.Unary("resolve_assistant_action", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED, "assistant actions arrive in phase A3")
	})
	srv.Unary("get_assistant_settings", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.Settings(ctx)
		return settingsFrame(st, err)
	})
	srv.Unary("set_assistant_settings", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.SetSettings(ctx, f.GetSetAssistantSettings())
		return settingsFrame(st, err)
	})
	srv.Unary("assistant_tool_call", s.toolCallFrame)
}

// toolCallFrame serves assistant_tool_call: local socket only, so a paired
// device cannot use a run token even if it learned one.
func (s *Service) toolCallFrame(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
	if !rpc.IsLocal(ctx) {
		return nil, rpc.InvalidArgument("local only")
	}
	r, err := s.ToolCall(ctx, f.GetAssistantToolCall())
	if err != nil {
		return nil, err
	}
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AssistantToolResult{AssistantToolResult: r}}, nil
}

func settingsFrame(st *avenv1.AssistantSettings, err error) (*avenv1.ServerFrame, error) {
	if err != nil {
		return nil, err
	}
	return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_AssistantSettings{AssistantSettings: st}}, nil
}

// ---- settings ----

// Settings returns the stored settings; the CLI defaults to Claude Code.
func (s *Service) Settings(ctx context.Context) (*avenv1.AssistantSettings, error) {
	st := &avenv1.AssistantSettings{Cli: CLIClaude}
	rows, err := s.db.QueryContext(ctx, `SELECT key, value FROM assistant_settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		switch k {
		case "cli":
			st.Cli = v
		case "model":
			st.Model = v
		}
	}
	return st, rows.Err()
}

// SetSettings stores cli (empty means Claude Code) and model.
func (s *Service) SetSettings(ctx context.Context, req *avenv1.SetAssistantSettingsRequest) (*avenv1.AssistantSettings, error) {
	cli := req.GetCli()
	if cli == "" {
		cli = CLIClaude
	}
	if cli != CLIClaude && cli != CLICodex {
		return nil, rpc.InvalidArgument("assistant cli must be %q or %q, not %q", CLIClaude, CLICodex, cli)
	}
	model := strings.TrimSpace(req.GetModel())
	if strings.HasPrefix(model, "-") || strings.ContainsAny(model, " \t\n") || len(model) > 100 {
		return nil, rpc.InvalidArgument("model %q is not a model name", model)
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	for k, v := range map[string]string{"cli": cli, "model": model} {
		if _, err := tx.ExecContext(ctx, `INSERT INTO assistant_settings(key, value) VALUES(?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value`, k, v); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return &avenv1.AssistantSettings{Cli: cli, Model: model}, nil
}

// ---- threads and messages ----

const titleChars = 60

func titleOf(text string) string {
	t := strings.Join(strings.Fields(text), " ")
	if utf8.RuneCountInString(t) > titleChars {
		t = string([]rune(t)[:titleChars])
	}
	return t
}

func (s *Service) now() int64 { return s.opts.Now().UnixMilli() }

func (s *Service) createThread(ctx context.Context, text, cli string) (*avenv1.AssistantThread, error) {
	now := s.now()
	t := &avenv1.AssistantThread{Id: ids.New("ath"), Title: titleOf(text), CreatedAtUnixMs: now, UpdatedAtUnixMs: now, Cli: cli}
	_, err := s.db.ExecContext(ctx, `INSERT INTO assistant_threads(id, title, created, updated, cli) VALUES(?, ?, ?, ?, ?)`,
		t.Id, t.Title, t.CreatedAtUnixMs, t.UpdatedAtUnixMs, t.Cli)
	return t, err
}

func (s *Service) thread(ctx context.Context, id string) (*avenv1.AssistantThread, error) {
	if id == "" {
		return nil, rpc.InvalidArgument("thread_id is required")
	}
	t := &avenv1.AssistantThread{}
	err := s.db.QueryRowContext(ctx, `SELECT id, title, created, updated, cli FROM assistant_threads WHERE id = ?`, id).
		Scan(&t.Id, &t.Title, &t.CreatedAtUnixMs, &t.UpdatedAtUnixMs, &t.Cli)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, rpc.NotFound("assistant thread %q not found", id)
	}
	if err != nil {
		return nil, err
	}
	t.Running = s.isRunning(id)
	return t, nil
}

func (s *Service) isRunning(threadID string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.byThread[threadID] != nil
}

// ListThreads returns every thread, most recently updated first.
func (s *Service) ListThreads(ctx context.Context) ([]*avenv1.AssistantThread, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, title, created, updated, cli FROM assistant_threads ORDER BY updated DESC, id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []*avenv1.AssistantThread
	for rows.Next() {
		t := &avenv1.AssistantThread{}
		if err := rows.Scan(&t.Id, &t.Title, &t.CreatedAtUnixMs, &t.UpdatedAtUnixMs, &t.Cli); err != nil {
			return nil, err
		}
		list = append(list, t)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for _, t := range list {
		t.Running = s.isRunning(t.Id)
	}
	return list, nil
}

// GetThread returns a thread with its messages (oldest first) and actions.
func (s *Service) GetThread(ctx context.Context, id string) (*avenv1.AssistantThreadDetail, error) {
	t, err := s.thread(ctx, id)
	if err != nil {
		return nil, err
	}
	msgs, err := s.messages(ctx, id, 0)
	if err != nil {
		return nil, err
	}
	acts, err := s.actions(ctx, id)
	if err != nil {
		return nil, err
	}
	return &avenv1.AssistantThreadDetail{Thread: t, Messages: msgs, Actions: acts}, nil
}

// messages returns the thread's messages, oldest first; limit > 0 keeps
// only the newest limit.
func (s *Service) messages(ctx context.Context, threadID string, limit int) ([]*avenv1.AssistantMessage, error) {
	q := `SELECT seq, role, text, tools_json, created FROM assistant_messages WHERE thread_id = ? ORDER BY seq DESC`
	args := []any{threadID}
	if limit > 0 {
		q += ` LIMIT ?`
		args = append(args, limit)
	}
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []*avenv1.AssistantMessage
	for rows.Next() {
		m := &avenv1.AssistantMessage{}
		var tools string
		if err := rows.Scan(&m.Seq, &m.Role, &m.Text, &tools, &m.CreatedAtUnixMs); err != nil {
			return nil, err
		}
		m.Tools = decodeTools(tools)
		list = append(list, m)
	}
	for i, j := 0, len(list)-1; i < j; i, j = i+1, j-1 {
		list[i], list[j] = list[j], list[i]
	}
	return list, rows.Err()
}

func (s *Service) actions(ctx context.Context, threadID string) ([]*avenv1.AssistantAction, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, thread_id, seq, tool, params_json, status, result_json
		FROM assistant_actions WHERE thread_id = ? ORDER BY seq, created, id`, threadID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var list []*avenv1.AssistantAction
	for rows.Next() {
		a := &avenv1.AssistantAction{}
		var status string
		if err := rows.Scan(&a.Id, &a.ThreadId, &a.Seq, &a.Tool, &a.ParamsJson, &status, &a.ResultJson); err != nil {
			return nil, err
		}
		a.Status = actionStatus[status]
		list = append(list, a)
	}
	return list, rows.Err()
}

var actionStatus = map[string]avenv1.AssistantActionStatus{
	"pending":   avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_PENDING,
	"running":   avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_RUNNING,
	"done":      avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE,
	"failed":    avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_FAILED,
	"dismissed": avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DISMISSED,
}

type storedTool struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments,omitempty"`
	Summary   string `json:"summary,omitempty"`
	IsError   bool   `json:"is_error,omitempty"`
}

func encodeTools(tools []*avenv1.AssistantToolCall) string {
	out := make([]storedTool, 0, len(tools))
	for _, t := range tools {
		out = append(out, storedTool{Name: t.Name, Arguments: t.ArgumentsJson, Summary: t.Summary, IsError: t.IsError})
	}
	b, _ := json.Marshal(out)
	return string(b)
}

func decodeTools(s string) []*avenv1.AssistantToolCall {
	var in []storedTool
	_ = json.Unmarshal([]byte(s), &in)
	var out []*avenv1.AssistantToolCall
	for _, t := range in {
		out = append(out, &avenv1.AssistantToolCall{Name: t.Name, ArgumentsJson: t.Arguments, Summary: t.Summary, IsError: t.IsError})
	}
	return out
}

// addMessage appends a message to the thread and bumps its updated time.
func (s *Service) addMessage(ctx context.Context, threadID, role, text string, tools []*avenv1.AssistantToolCall, cli string) (*avenv1.AssistantMessage, error) {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	m := &avenv1.AssistantMessage{Role: role, Text: text, Tools: tools, CreatedAtUnixMs: s.now()}
	if err := tx.QueryRowContext(ctx, `SELECT COALESCE(MAX(seq), 0) + 1 FROM assistant_messages WHERE thread_id = ?`, threadID).Scan(&m.Seq); err != nil {
		return nil, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO assistant_messages(thread_id, seq, role, text, tools_json, created) VALUES(?, ?, ?, ?, ?, ?)`,
		threadID, m.Seq, role, text, encodeTools(tools), m.CreatedAtUnixMs); err != nil {
		return nil, err
	}
	res, err := tx.ExecContext(ctx, `UPDATE assistant_threads SET updated = ?, cli = CASE WHEN ? = '' THEN cli ELSE ? END WHERE id = ?`,
		m.CreatedAtUnixMs, cli, cli, threadID)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, rpc.NotFound("assistant thread %q not found", threadID)
	}
	return m, tx.Commit()
}

// DeleteThread stops the thread's live run, if any, and deletes the thread
// with its messages and actions.
func (s *Service) DeleteThread(ctx context.Context, id string) error {
	if _, err := s.thread(ctx, id); err != nil {
		return err
	}
	s.mu.Lock()
	r := s.byThread[id]
	s.mu.Unlock()
	if r != nil {
		r.cancel()
		select {
		case <-r.done:
		case <-ctx.Done():
			return ctx.Err()
		}
	}
	_, err := s.db.ExecContext(ctx, `DELETE FROM assistant_threads WHERE id = ?`, id)
	return err
}

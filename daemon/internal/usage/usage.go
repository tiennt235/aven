// Package usage keeps the subscription usage that agent CLIs report on
// this machine: Claude Code's rate_limits (statusLine input, through
// `avend statusline`) and rate_limit_event lines of `claude -p` runs, and
// Codex's rate_limits from its session files. It serves report_usage and
// get_usage and publishes usage_upserted events.
//
// By default Aven makes no API calls and reads no credentials for this:
// every number is what the user's own CLI printed or wrote. Live usage
// (live.go) is the opt-in exception, per CLI and per machine.
package usage

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// CLI ids, as agent kind ids.
const (
	CLIClaude = "claude-code"
	CLICodex  = "codex"
)

// Sources of windows.
const (
	SourceStatusline   = "statusline"
	SourceCodexSession = "codex-session"
)

// Publisher gets usage_upserted events; *events.Bus is one.
type Publisher interface {
	Publish(*avenv1.Event)
}

// Options configures the service.
type Options struct {
	// CodexHome is Codex's directory (default $CODEX_HOME or ~/.codex).
	CodexHome string
	// Now overrides the clock (tests).
	Now func() time.Time
	// Installed reports whether a CLI (an agent kind id) is installed on
	// this machine. Usage of a CLI that is not is neither listed nor
	// published (a past install leaves its session files behind). Nil: all
	// are.
	Installed func(ctx context.Context, cli string) bool
	// Log gets debug lines about live requests (never a credential).
	Log *slog.Logger

	// Live usage (live.go). Defaults: Claude Code's config directory
	// ($CLAUDE_CONFIG_DIR or ~/.claude), its .claude.json, `security` on
	// macOS (none elsewhere), http.DefaultClient's transport with a
	// timeout, and the vendors' usage endpoints.
	ClaudeConfigDir   string
	ClaudeAccountFile string
	// SecurityCommand is the macOS `security` tool; "" reads only the
	// credentials file.
	SecurityCommand string
	HTTPClient      *http.Client
	ClaudeUsageURL  string
	CodexUsageURL   string

	claudeConfigEnv string
}

// refreshEvery bounds how often an unchanged statusline report is
// persisted and published: Claude Code runs the statusLine command after
// every message, and the numbers move slowly.
const refreshEvery = time.Minute

const maxReport = 1 << 20

// Service is safe for concurrent use.
type Service struct {
	db   *store.DB
	bus  Publisher
	opts Options
	now  func() time.Time

	mu    sync.Mutex
	snaps map[string]*avenv1.UsageSnapshot
	// saved is when each CLI's snapshot was last persisted and published.
	saved map[string]time.Time
	codex codexCache
	// settings is guarded by mu.
	settings avenv1.UsageSettings

	log    *slog.Logger
	liveMu sync.Mutex
	live   map[string]*liveState
	liveWG sync.WaitGroup

	acctMu   sync.Mutex
	acctSize int64
	acctMod  time.Time
	acctKey  string

	// ctxWindows is the context window size Claude Code's statusLine
	// last reported per session id (the chat's context ring); guarded by
	// mu, at most maxContextSessions.
	ctxWindows map[string]uint64
}

// maxContextSessions bounds ctxWindows; past it the map starts over.
const maxContextSessions = 256

// ContextWindow is the context window Claude Code's statusLine reported
// for session (context_window.context_window_size), 0 when none did.
func (s *Service) ContextWindow(session string) uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ctxWindows[session]
}

func (s *Service) noteContextWindow(session string, size uint64) {
	if session == "" || size == 0 {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.ctxWindows == nil || len(s.ctxWindows) >= maxContextSessions && s.ctxWindows[session] == 0 {
		s.ctxWindows = map[string]uint64{}
	}
	s.ctxWindows[session] = size
}

var migrations = []string{
	`CREATE TABLE usage_snapshots (
		cli TEXT PRIMARY KEY,
		snapshot BLOB NOT NULL
	)`,
	`CREATE TABLE usage_settings (
		key TEXT PRIMARY KEY,
		value TEXT NOT NULL
	)`,
}

// New loads the snapshots kept by the previous daemon.
func New(ctx context.Context, db *store.DB, bus Publisher, opts Options) (*Service, error) {
	if opts.Now == nil {
		opts.Now = time.Now
	}
	if opts.CodexHome == "" {
		opts.CodexHome = defaultCodexHome()
	}
	if opts.ClaudeConfigDir == "" {
		opts.claudeConfigEnv = os.Getenv("CLAUDE_CONFIG_DIR")
		opts.ClaudeConfigDir = claudeConfigDir()
		if opts.ClaudeAccountFile == "" {
			if opts.claudeConfigEnv != "" {
				opts.ClaudeAccountFile = filepath.Join(opts.claudeConfigEnv, ".claude.json")
			} else if home, err := os.UserHomeDir(); err == nil {
				opts.ClaudeAccountFile = filepath.Join(home, ".claude.json")
			}
		}
		if opts.SecurityCommand == "" {
			opts.SecurityCommand = defaultSecurityCommand()
		}
	}
	if opts.HTTPClient == nil {
		opts.HTTPClient = &http.Client{Timeout: liveTimeout}
	}
	if opts.ClaudeUsageURL == "" {
		opts.ClaudeUsageURL = claudeUsageURL
	}
	if opts.CodexUsageURL == "" {
		opts.CodexUsageURL = codexUsageURL
	}
	log := opts.Log
	if log == nil {
		log = discardLogger()
	}
	if err := db.Migrate(ctx, "usage", migrations); err != nil {
		return nil, err
	}
	s := &Service{db: db, bus: bus, opts: opts, now: opts.Now, snaps: map[string]*avenv1.UsageSnapshot{}, saved: map[string]time.Time{}, log: log, live: map[string]*liveState{}}
	if err := s.loadSettings(ctx); err != nil {
		return nil, err
	}
	rows, err := db.QueryContext(ctx, `SELECT cli, snapshot FROM usage_snapshots`)
	if err != nil {
		return nil, fmt.Errorf("usage: load: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var cli string
		var b []byte
		if err := rows.Scan(&cli, &b); err != nil {
			return nil, err
		}
		snap := &avenv1.UsageSnapshot{}
		if proto.Unmarshal(b, snap) == nil {
			s.snaps[cli] = snap
		}
	}
	return s, rows.Err()
}

// Register serves report_usage and get_usage.
func (s *Service) Register(srv *rpc.Server) {
	srv.MarkLocalOnly("report_usage")
	srv.Unary("report_usage", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		if !rpc.IsLocal(ctx) {
			return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT, "report_usage is only accepted on the local socket")
		}
		r := f.GetReportUsage()
		return nil, s.Report(ctx, r.GetCli(), r.GetStatuslineJson())
	})
	srv.Unary("get_usage", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		// A client is watching: live usage may be due (its answer comes as usage_upserted).
		s.pokeLive()
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_UsageList{UsageList: &avenv1.UsageList{Snapshots: s.List(ctx)}}}, nil
	})
	srv.Unary("refresh_usage", func(ctx context.Context, _ *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		s.refreshLive(ctx)
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_UsageList{UsageList: &avenv1.UsageList{Snapshots: s.List(ctx)}}}, nil
	})
	srv.Unary("get_usage_settings", func(context.Context, *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_UsageSettings{UsageSettings: s.Settings()}}, nil
	})
	srv.Unary("set_usage_settings", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		st, err := s.SetSettings(ctx, f.GetSetUsageSettings())
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_UsageSettings{UsageSettings: st}}, nil
	})
}

// List returns the snapshots of the CLIs installed here, Claude Code
// first, without windows that no longer hold (fresh); a snapshot left with
// nothing to say is left out. Codex's session files are checked first
// (cheap when nothing changed). Each says whether live usage is on for its
// CLI here.
func (s *Service) List(ctx context.Context) []*avenv1.UsageSnapshot {
	s.RefreshCodex(ctx)
	s.mu.Lock()
	clis := make([]string, 0, len(s.snaps))
	for cli := range s.snaps {
		clis = append(clis, cli)
	}
	s.mu.Unlock()
	installed := map[string]bool{}
	for _, cli := range clis {
		installed[cli] = s.installed(ctx, cli)
	}
	now := s.now()
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]*avenv1.UsageSnapshot, 0, len(s.snaps))
	for cli, snap := range s.snaps {
		if !installed[cli] {
			continue
		}
		c := fresh(proto.Clone(snap).(*avenv1.UsageSnapshot), now)
		if len(c.Windows) == 0 && c.LimitStatus == "" && c.LiveError == "" {
			continue
		}
		c.LiveEnabled = s.liveOnLocked(c.Cli)
		out = append(out, c)
	}
	slices.SortFunc(out, func(a, b *avenv1.UsageSnapshot) int { return strings.Compare(a.GetCli(), b.GetCli()) })
	return out
}

// statuslineInput is the part of Claude Code's statusLine stdin Aven reads
// (checked with Claude Code 2.1.335). rate_limits appears after the first
// reply of a session, and only for subscription logins.
type statuslineInput struct {
	SessionID string `json:"session_id"`
	Model     struct {
		ID          string `json:"id"`
		DisplayName string `json:"display_name"`
	} `json:"model"`
	RateLimits map[string]struct {
		UsedPercentage *float64        `json:"used_percentage"`
		ResetsAt       json.RawMessage `json:"resets_at"`
	} `json:"rate_limits"`
	// Checked with Claude Code 2.1.353: 1000000 for Opus 5.5.
	ContextWindow struct {
		Size uint64 `json:"context_window_size"`
	} `json:"context_window"`
}

// Report applies one statusLine input: its context window is kept for
// the session; input without rate_limits changes no snapshot.
func (s *Service) Report(ctx context.Context, cli string, payload []byte) error {
	if cli == "" {
		cli = CLIClaude
	}
	if cli != CLIClaude {
		return rpc.InvalidArgument("report_usage: unknown cli %q", cli)
	}
	if len(payload) > maxReport {
		return rpc.InvalidArgument("report_usage: statusline_json over %d bytes", maxReport)
	}
	var in statuslineInput
	if err := json.Unmarshal(payload, &in); err != nil {
		return rpc.InvalidArgument("report_usage: %v", err)
	}
	s.noteContextWindow(in.SessionID, in.ContextWindow.Size)
	var windows []*avenv1.UsageWindow
	for id, w := range in.RateLimits {
		if w.UsedPercentage == nil {
			continue
		}
		windows = append(windows, &avenv1.UsageWindow{
			Id:             id,
			WindowMinutes:  claudeWindowMinutes(id),
			UsedPercent:    clampPercent(*w.UsedPercentage),
			ResetsAtUnixMs: parseTime(w.ResetsAt),
		})
	}
	if len(windows) == 0 {
		return nil
	}
	sortWindows(windows)
	model := in.Model.DisplayName
	if model == "" {
		model = in.Model.ID
	}
	acct := s.claudeAccount()
	s.upsert(ctx, cli, func(snap *avenv1.UsageSnapshot) bool {
		changed := !windowsEqual(snap.Windows, windows) || snap.Model != model || snap.SessionId != in.SessionID || snap.Source != SourceStatusline
		snap.Windows, snap.Model, snap.SessionId = windows, model, in.SessionID
		snap.Source = SourceStatusline
		snap.ObservedAtUnixMs = s.now().UnixMilli()
		if acct != "" {
			changed = changed || snap.AccountKey != acct
			snap.AccountKey = acct
		}
		return changed
	})
	return nil
}

// ObserveLimit records a rate_limit_event of a `claude -p` stream
// (assistant runs): status "allowed", "allowed_warning" or "rejected".
func (s *Service) ObserveLimit(cli, status, limitType string, resetsAtUnixMs int64) {
	if status == "" {
		return
	}
	s.upsert(context.Background(), cli, func(snap *avenv1.UsageSnapshot) bool {
		changed := snap.LimitStatus != status || snap.LimitType != limitType || snap.LimitResetsAtUnixMs != resetsAtUnixMs
		snap.LimitStatus, snap.LimitType, snap.LimitResetsAtUnixMs = status, limitType, resetsAtUnixMs
		snap.LimitObservedAtUnixMs = s.now().UnixMilli()
		return changed
	})
}

// upsert edits cli's snapshot. A change (edit returns true), or the first
// report after refreshEvery, is persisted and published.
func (s *Service) upsert(ctx context.Context, cli string, edit func(*avenv1.UsageSnapshot) bool) {
	s.mu.Lock()
	snap := s.snaps[cli]
	if snap == nil {
		snap = &avenv1.UsageSnapshot{Cli: cli}
	} else {
		snap = proto.Clone(snap).(*avenv1.UsageSnapshot)
	}
	changed := edit(snap)
	snap.LiveEnabled = false // said per answer by List and below
	s.snaps[cli] = snap
	if !changed && s.now().Sub(s.saved[cli]) < refreshEvery {
		s.mu.Unlock()
		return
	}
	s.saved[cli] = s.now()
	out := proto.Clone(snap).(*avenv1.UsageSnapshot)
	out.LiveEnabled = s.liveOnLocked(cli)
	s.mu.Unlock()

	if b, err := proto.Marshal(out); err == nil {
		_, _ = s.db.ExecContext(context.WithoutCancel(ctx),
			`INSERT INTO usage_snapshots (cli, snapshot) VALUES (?, ?) ON CONFLICT(cli) DO UPDATE SET snapshot = excluded.snapshot`, cli, b)
	}
	if s.bus != nil {
		s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_UsageUpserted{UsageUpserted: out}})
	}
}

// installed reports whether cli is installed here (Options.Installed).
func (s *Service) installed(ctx context.Context, cli string) bool {
	return s.opts.Installed == nil || s.opts.Installed(ctx, cli)
}

// fresh drops what no longer holds from snap and returns it: a window
// whose reset time has passed, or one seen longer ago than it lasts (its
// numbers have reset since), and a limit event past its reset time.
func fresh(snap *avenv1.UsageSnapshot, now time.Time) *avenv1.UsageSnapshot {
	ms := now.UnixMilli()
	snap.Windows = slices.DeleteFunc(snap.Windows, func(w *avenv1.UsageWindow) bool {
		if w.ResetsAtUnixMs > 0 {
			return w.ResetsAtUnixMs <= ms
		}
		return w.WindowMinutes > 0 && snap.ObservedAtUnixMs > 0 && ms-snap.ObservedAtUnixMs > int64(w.WindowMinutes)*60_000
	})
	if snap.LimitResetsAtUnixMs > 0 && snap.LimitResetsAtUnixMs <= ms {
		snap.LimitStatus, snap.LimitType, snap.LimitResetsAtUnixMs, snap.LimitObservedAtUnixMs = "", "", 0, 0
	}
	return snap
}

func (s *Service) liveOnLocked(cli string) bool {
	switch cli {
	case CLIClaude:
		return s.settings.LiveClaude
	case CLICodex:
		return s.settings.LiveCodex
	}
	return false
}

// claudeWindowMinutes is the length of a Claude Code rate-limit window by
// its id ("five_hour", "seven_day", "seven_day_opus", ...).
func claudeWindowMinutes(id string) uint32 {
	switch {
	case strings.HasPrefix(id, "five_hour"):
		return 300
	case strings.HasPrefix(id, "seven_day"):
		return 7 * 24 * 60
	}
	return 0
}

// windowID names a window by its length, the way Claude Code does.
func windowID(minutes uint32) string {
	switch minutes {
	case 300:
		return "five_hour"
	case 7 * 24 * 60:
		return "seven_day"
	}
	return strconv.FormatUint(uint64(minutes), 10) + "m"
}

// sortWindows orders windows by length, unknown lengths last, then id.
func sortWindows(ws []*avenv1.UsageWindow) {
	slices.SortFunc(ws, func(a, b *avenv1.UsageWindow) int {
		am, bm := a.WindowMinutes, b.WindowMinutes
		if am == 0 {
			am = math.MaxUint32
		}
		if bm == 0 {
			bm = math.MaxUint32
		}
		if am != bm {
			if am < bm {
				return -1
			}
			return 1
		}
		return strings.Compare(a.Id, b.Id)
	})
}

func windowsEqual(a, b []*avenv1.UsageWindow) bool {
	return slices.EqualFunc(a, b, func(x, y *avenv1.UsageWindow) bool { return proto.Equal(x, y) })
}

func clampPercent(p float64) float64 {
	switch {
	case math.IsNaN(p) || p < 0:
		return 0
	case p > 100:
		return 100
	}
	return p
}

// parseTime reads a reset time: unix seconds (or milliseconds) as a
// number or numeric string, or an RFC 3339 string. 0 when absent.
func parseTime(raw json.RawMessage) int64 {
	if len(raw) == 0 || string(raw) == "null" {
		return 0
	}
	var n float64
	if json.Unmarshal(raw, &n) == nil {
		return unixToMs(n)
	}
	var str string
	if json.Unmarshal(raw, &str) != nil {
		return 0
	}
	if n, err := strconv.ParseFloat(str, 64); err == nil {
		return unixToMs(n)
	}
	if t, err := time.Parse(time.RFC3339Nano, str); err == nil {
		return t.UnixMilli()
	}
	return 0
}

// unixToMs takes seconds, or milliseconds when the value is too large to
// be seconds (after the year 5000).
func unixToMs(n float64) int64 {
	if n <= 0 {
		return 0
	}
	if n > 1e11 {
		return int64(n)
	}
	return int64(n * 1000)
}

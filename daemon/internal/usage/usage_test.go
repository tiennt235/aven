package usage

import (
	"bytes"
	"context"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// A statusLine input as Claude Code 2.1.335 writes it after a reply.
const statusline = `{"session_id":"s1","cwd":"/tmp/p","model":{"id":"claude-opus-5-5","display_name":"Opus 5.5"},
"workspace":{"current_dir":"/tmp/p","project_dir":"/tmp/p"},
"rate_limits":{"five_hour":{"used_percentage":4,"resets_at":1796821200},"seven_day":{"used_percentage":27,"resets_at":1796986800}}}`

type bus struct {
	mu sync.Mutex
	ev []*avenv1.Event
}

func (b *bus) Publish(e *avenv1.Event) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.ev = append(b.ev, e)
}

func (b *bus) count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.ev)
}

type clock struct{ t time.Time }

func (c *clock) now() time.Time { return c.t }

func newService(t *testing.T, db *store.DB, b Publisher, c *clock) *Service {
	t.Helper()
	s, err := New(context.Background(), db, b, Options{CodexHome: t.TempDir(), ClaudeConfigDir: t.TempDir(), Now: c.now})
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func TestReportStoresPublishesAndPersists(t *testing.T) {
	dir := t.TempDir()
	db, err := store.Open(filepath.Join(dir, "a.db"))
	if err != nil {
		t.Fatal(err)
	}
	b := &bus{}
	c := &clock{t: time.UnixMilli(1_796_800_000_000)}
	s := newService(t, db, b, c)
	ctx := context.Background()

	// Before the first reply there are no rate_limits: nothing is kept.
	if err := s.Report(ctx, CLIClaude, []byte(`{"session_id":"s1","model":{"id":"m"}}`)); err != nil {
		t.Fatal(err)
	}
	if len(s.List(ctx)) != 0 || b.count() != 0 {
		t.Fatal("a report without rate_limits made a snapshot")
	}
	// Its context window is kept for the session (the chat's context ring).
	if err := s.Report(ctx, CLIClaude, []byte(`{"session_id":"s2","context_window":{"context_window_size":1000000,"current_usage":null}}`)); err != nil {
		t.Fatal(err)
	}
	if got := s.ContextWindow("s2"); got != 1_000_000 || s.ContextWindow("s1") != 0 {
		t.Fatalf("context window %d", got)
	}
	if err := s.Report(ctx, CLIClaude, []byte(statusline)); err != nil {
		t.Fatal(err)
	}
	list := s.List(ctx)
	if len(list) != 1 {
		t.Fatalf("list = %v", list)
	}
	snap := list[0]
	if snap.Cli != CLIClaude || snap.Model != "Opus 5.5" || snap.SessionId != "s1" || snap.Source != SourceStatusline || snap.ObservedAtUnixMs != c.t.UnixMilli() {
		t.Fatalf("snapshot = %v", snap)
	}
	if len(snap.Windows) != 2 || snap.Windows[0].Id != "five_hour" || snap.Windows[0].UsedPercent != 4 || snap.Windows[0].WindowMinutes != 300 ||
		snap.Windows[0].ResetsAtUnixMs != 1796821200000 || snap.Windows[1].Id != "seven_day" || snap.Windows[1].WindowMinutes != 10080 {
		t.Fatalf("windows = %v", snap.Windows)
	}
	if b.count() != 1 || b.ev[0].GetUsageUpserted().GetCli() != CLIClaude {
		t.Fatalf("events = %v", b.ev)
	}

	// The same numbers again within a minute: kept in memory, not re-sent.
	c.t = c.t.Add(10 * time.Second)
	_ = s.Report(ctx, CLIClaude, []byte(statusline))
	if b.count() != 1 {
		t.Fatalf("unchanged report published again: %d events", b.count())
	}
	if s.List(ctx)[0].ObservedAtUnixMs != c.t.UnixMilli() {
		t.Fatal("observed_at not refreshed")
	}
	// After a minute it is published again, so clients see it is fresh.
	c.t = c.t.Add(time.Minute)
	_ = s.Report(ctx, CLIClaude, []byte(statusline))
	if b.count() != 2 {
		t.Fatalf("events = %d, want 2", b.count())
	}
	// A change is published at once.
	_ = s.Report(ctx, CLIClaude, []byte(strings.Replace(statusline, `"used_percentage":4`, `"used_percentage":5`, 1)))
	if b.count() != 3 || b.ev[2].GetUsageUpserted().Windows[0].UsedPercent != 5 {
		t.Fatalf("change not published: %v", b.ev)
	}
	s.ObserveLimit(CLIClaude, "allowed_warning", "seven_day", 1796986800000)
	if b.count() != 4 {
		t.Fatal("limit event not published")
	}

	// A new daemon on the same database starts with the snapshot.
	db.Close()
	db2, err := store.Open(filepath.Join(dir, "a.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer db2.Close()
	s2 := newService(t, db2, nil, c)
	got := s2.List(ctx)
	if len(got) != 1 || got[0].Windows[0].UsedPercent != 5 || got[0].LimitStatus != "allowed_warning" || got[0].LimitType != "seven_day" {
		t.Fatalf("after restart: %v", got)
	}
}

func TestReportRejectsBadInput(t *testing.T) {
	s := newService(t, store.OpenTest(t), nil, &clock{t: time.Now()})
	if err := s.Report(context.Background(), "gemini", []byte(statusline)); err == nil {
		t.Fatal("unknown cli accepted")
	}
	if err := s.Report(context.Background(), CLIClaude, []byte(`{`)); err == nil {
		t.Fatal("bad json accepted")
	}
}

func TestParseTime(t *testing.T) {
	for in, want := range map[string]int64{
		`1796821200`:             1796821200000,
		`1796821200123`:          1796821200123,
		`"1796821200"`:           1796821200000,
		`"2026-12-09T04:00:00Z"`: 1796788800000,
		`null`:                   0,
		`"soon"`:                 0,
	} {
		if got := parseTime([]byte(in)); got != want {
			t.Errorf("parseTime(%s) = %d, want %d", in, got, want)
		}
	}
}

// Handler test: report_usage and get_usage over the wire, with the event.
func TestUsageHandlers(t *testing.T) {
	b := &bus{}
	s := newService(t, store.OpenTest(t), b, &clock{t: time.UnixMilli(1_796_800_000_000)})
	srv := rpc.NewTestServer(t)
	s.Register(srv)
	c := rpc.StartTest(t, srv)

	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReportUsage{ReportUsage: &avenv1.ReportUsageRequest{Cli: CLIClaude, StatuslineJson: []byte(statusline)}}})
	if r.GetOk() == nil {
		t.Fatalf("report_usage = %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReportUsage{ReportUsage: &avenv1.ReportUsageRequest{Cli: CLIClaude, StatuslineJson: []byte(`nope`)}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("bad report = %v", r)
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetUsage{GetUsage: &avenv1.GetUsageRequest{}}})
	snaps := r.GetUsageList().GetSnapshots()
	if len(snaps) != 1 || snaps[0].Windows[1].UsedPercent != 27 {
		t.Fatalf("get_usage = %v", r)
	}
	if b.count() != 1 {
		t.Fatalf("events = %d", b.count())
	}
}

// Contract test against the (hand-made) Codex session sample.
func TestCodexSessionFile(t *testing.T) {
	home := t.TempDir()
	day := filepath.Join(home, "sessions", "2026", "12", "09")
	older := filepath.Join(home, "sessions", "2026", "12", "08")
	for _, d := range []string{day, older} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}
	sample, err := os.ReadFile("testdata/codex-rollout.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	// Yesterday's file has numbers; today's newest has none yet.
	os.WriteFile(filepath.Join(older, "rollout-2026-12-08T10-00-00-a.jsonl"), sample, 0o644)
	os.WriteFile(filepath.Join(day, "rollout-2026-12-09T09-00-00-b.jsonl"), []byte(`{"timestamp":"2026-12-09T09:00:00Z","type":"session_meta","payload":{}}`+"\n"), 0o644)

	b := &bus{}
	// An hour after the sample's numbers, before its windows reset.
	c := &clock{t: time.Date(2026, 12, 9, 4, 0, 0, 0, time.UTC)}
	s, err := New(context.Background(), store.OpenTest(t), b, Options{CodexHome: home, Now: c.now})
	if err != nil {
		t.Fatal(err)
	}
	list := s.List(context.Background())
	if len(list) != 1 {
		t.Fatalf("list = %v", list)
	}
	snap := list[0]
	at := time.Date(2026, 12, 9, 3, 0, 7, 0, time.UTC)
	if snap.Cli != CLICodex || snap.Source != SourceCodexSession || snap.ObservedAtUnixMs != at.UnixMilli() {
		t.Fatalf("snapshot = %v", snap)
	}
	w := snap.Windows
	if len(w) != 2 || w[0].Id != "five_hour" || w[0].UsedPercent != 12.5 || w[0].ResetsAtUnixMs != 1796821200000 ||
		w[1].Id != "seven_day" || w[1].UsedPercent != 31 || w[1].ResetsAtUnixMs != at.Add(259190*time.Second).UnixMilli() {
		t.Fatalf("windows = %v", w)
	}
	// Nothing changed: no new event.
	s.List(context.Background())
	if b.count() != 1 {
		t.Fatalf("events = %d", b.count())
	}
}

func TestCodexFlatRateLimits(t *testing.T) {
	line := `{"timestamp":"2025-09-01T00:00:00Z","type":"event_msg","payload":{"type":"token_count","rate_limits":{"primary_used_percent":50,"secondary_used_percent":10,"primary_window_minutes":300,"secondary_window_minutes":10080,"primary_resets_in_seconds":60}}}`
	ws, _, ok := parseCodexLine([]byte(line), time.Now())
	if !ok || len(ws) != 2 || ws[0].UsedPercent != 50 || ws[1].Id != "seven_day" {
		t.Fatalf("windows = %v", ws)
	}
}

// fakeDaemon serves usage on a temp socket.
func fakeDaemon(t *testing.T) (string, *Service) {
	t.Helper()
	// Before the fixture's windows reset: they still hold.
	s := newService(t, store.OpenTest(t), nil, &clock{t: time.UnixMilli(1_796_800_000_000)})
	srv := rpc.NewTestServer(t)
	s.Register(srv)
	sock := rpc.TestSocket(t)
	rpc.StartTestAt(t, srv, sock)
	return sock, s
}

// userSettings points CLAUDE_CONFIG_DIR at a temp dir with a statusLine.
func userSettings(t *testing.T, command string) {
	t.Helper()
	dir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", dir)
	t.Setenv(depthEnv, "")
	if command == "" {
		return
	}
	b := `{"statusLine":{"type":"command","command":` + quoteJSON(command) + `,"padding":1}}`
	if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(b), 0o644); err != nil {
		t.Fatal(err)
	}
}

func quoteJSON(s string) string {
	return `"` + strings.ReplaceAll(strings.ReplaceAll(s, `\`, `\\`), `"`, `\"`) + `"`
}

func TestStatuslineReportsAndChains(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses /bin/sh")
	}
	sock, s := fakeDaemon(t)
	userSettings(t, `printf 'mine '; grep -c five_hour`)
	var out bytes.Buffer
	if err := RunStatusline([]string{"--socket", sock}, strings.NewReader(statusline), &out); err != nil {
		t.Fatal(err)
	}
	if out.String() != "mine 1\n" {
		t.Fatalf("output = %q", out.String())
	}
	if got := s.List(context.Background()); len(got) != 1 || got[0].Windows[0].UsedPercent != 4 {
		t.Fatalf("not reported: %v", got)
	}
}

func TestStatuslineWithoutUserCommandPrintsNothing(t *testing.T) {
	sock, s := fakeDaemon(t)
	userSettings(t, "")
	var out bytes.Buffer
	if err := RunStatusline([]string{"--socket", sock}, strings.NewReader(statusline), &out); err != nil {
		t.Fatal(err)
	}
	if out.Len() != 0 {
		t.Fatalf("output = %q", out.String())
	}
	if len(s.List(context.Background())) != 1 {
		t.Fatal("not reported")
	}
}

// The daemon is down, or up but not answering: the user's line still
// prints, and quickly.
func TestStatuslineNeverBlocks(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("uses /bin/sh and a unix socket")
	}
	userSettings(t, `echo ok`)
	var out bytes.Buffer
	start := time.Now()
	if err := RunStatusline([]string{"--socket", filepath.Join(t.TempDir(), "none.sock")}, strings.NewReader(statusline), &out); err != nil {
		t.Fatal(err)
	}
	if out.String() != "ok\n" || time.Since(start) > 2*time.Second {
		t.Fatalf("daemon down: %q after %v", out.String(), time.Since(start))
	}

	// A socket that accepts and never answers.
	dir, _ := os.MkdirTemp("", "aven")
	defer os.RemoveAll(dir)
	sock := filepath.Join(dir, "s.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	go func() {
		for {
			c, err := ln.Accept()
			if err != nil {
				return
			}
			defer c.Close()
		}
	}()
	out.Reset()
	start = time.Now()
	_ = RunStatusline([]string{"--socket", sock}, strings.NewReader(statusline), &out)
	if out.String() != "ok\n" || time.Since(start) > reportTimeout+time.Second {
		t.Fatalf("daemon stuck: %q after %v", out.String(), time.Since(start))
	}
}

func TestUserStatusLinePrecedence(t *testing.T) {
	userSettings(t, "user-cmd")
	proj := t.TempDir()
	if sl := UserStatusLine(proj); sl == nil || sl.Command != "user-cmd" || *sl.Padding != 1 {
		t.Fatalf("user level: %+v", sl)
	}
	os.MkdirAll(filepath.Join(proj, ".claude"), 0o755)
	os.WriteFile(filepath.Join(proj, ".claude", "settings.json"), []byte(`{"statusLine":{"type":"command","command":"project-cmd"}}`), 0o644)
	if sl := UserStatusLine(proj); sl.Command != "project-cmd" {
		t.Fatalf("project: %+v", sl)
	}
	os.WriteFile(filepath.Join(proj, ".claude", "settings.local.json"), []byte(`{"statusLine":{"type":"command","command":"/opt/avend statusline --socket x"}}`), 0o644)
	if sl := UserStatusLine(proj); sl.Command != "project-cmd" {
		t.Fatalf("own statusline not skipped: %+v", sl)
	}
}

// Usage shows only for a CLI installed here: Codex's session files outlive
// an uninstall. Windows past their reset, or seen longer ago than they
// last, are dropped; a snapshot left with nothing is not listed.
func TestUsageOnlyInstalledAndFresh(t *testing.T) {
	home := t.TempDir()
	day := filepath.Join(home, "sessions", "2026", "12", "08")
	if err := os.MkdirAll(day, 0o755); err != nil {
		t.Fatal(err)
	}
	sample, err := os.ReadFile("testdata/codex-rollout.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	os.WriteFile(filepath.Join(day, "rollout-2026-12-08T10-00-00-a.jsonl"), sample, 0o644)

	installed := map[string]bool{CLIClaude: true}
	b := &bus{}
	// The sample's numbers are from 2026-12-09 03:00:07; its 5-hour window resets at 13:00.
	c := &clock{t: time.Date(2026, 12, 9, 4, 0, 0, 0, time.UTC)}
	s, err := New(context.Background(), store.OpenTest(t), b, Options{
		CodexHome: home, ClaudeConfigDir: t.TempDir(), Now: c.now,
		Installed: func(_ context.Context, cli string) bool { return installed[cli] },
	})
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	if list := s.List(ctx); len(list) != 0 || b.count() != 0 {
		t.Fatalf("codex not installed: list %v, %d events", list, b.count())
	}
	installed[CLICodex] = true
	if list := s.List(ctx); len(list) != 1 || len(list[0].Windows) != 2 {
		t.Fatalf("codex installed: %v", list)
	}

	// Past the 5-hour reset: only the weekly window is left.
	c.t = time.Date(2026, 12, 9, 13, 0, 1, 0, time.UTC)
	if list := s.List(ctx); len(list) != 1 || len(list[0].Windows) != 1 || list[0].Windows[0].Id != "seven_day" {
		t.Fatalf("after the 5-hour reset: %v", list)
	}
	// Past the weekly one too: nothing to show.
	c.t = c.t.Add(8 * 24 * time.Hour)
	if list := s.List(ctx); len(list) != 0 {
		t.Fatalf("after both resets: %v", list)
	}

	// A window with no reset time is stale once seen longer ago than it lasts.
	snap := fresh(&avenv1.UsageSnapshot{ObservedAtUnixMs: 0 + 1000, Windows: []*avenv1.UsageWindow{{Id: "five_hour", WindowMinutes: 300}, {Id: "x"}}}, time.UnixMilli(1000+301*60_000))
	if len(snap.Windows) != 1 || snap.Windows[0].Id != "x" {
		t.Fatalf("fresh = %v", snap.Windows)
	}
	// The same rule holds for Claude Code: uninstalled, its reports are not listed.
	installed[CLIClaude] = false
	c.t = time.UnixMilli(1_796_800_000_000)
	_ = s.Report(ctx, CLIClaude, []byte(statusline))
	for _, snap := range s.List(ctx) {
		if snap.Cli == CLIClaude {
			t.Fatalf("claude not installed: %v", snap)
		}
	}
}

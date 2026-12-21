package usage

import (
	"bytes"
	"context"
	"encoding/base64"
	"fmt"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/store"
)

// A made-up token: it must never show up in logs, errors, snapshots or events.
const secretToken = "sk-ant-oat01-FAKE-SECRET-TOKEN-do-not-leak"

// An /api/oauth/usage answer, with fields Aven does not know and a null window.
const claudeAnswer = `{
 "five_hour": {"utilization": 61.0, "resets_at": "2026-12-11T15:00:00.000000+00:00", "new_field": true},
 "seven_day": {"utilization": 79, "resets_at": "2026-12-15T08:00:00Z"},
 "seven_day_oauth_apps": null,
 "seven_day_opus": {"utilization": 3, "resets_at": null},
 "extra_usage": {"is_enabled": false, "utilization": 50},
 "limits": [{"kind": "something"}],
 "iguana_necktie": null
}`

func credentials(t *testing.T, dir string, expiresAt time.Time) {
	t.Helper()
	body := fmt.Sprintf(`{"claudeAiOauth":{"accessToken":%q,"refreshToken":"rt-FAKE","expiresAt":%d,"scopes":["user:inference","user:profile"]}}`, secretToken, expiresAt.UnixMilli())
	if err := os.WriteFile(filepath.Join(dir, ".credentials.json"), []byte(body), 0o600); err != nil {
		t.Fatal(err)
	}
}

type liveEnv struct {
	s     *Service
	b     *bus
	c     *clock
	dir   string
	codex string
	hits  atomic.Int32
	// status the fake endpoints answer with (200 by default).
	status atomic.Int32
	body   atomic.Value
	mu     sync.Mutex
	hdrs   []http.Header
	logs   *bytes.Buffer
}

func newLiveEnv(t *testing.T, mutate func(*Options)) *liveEnv {
	t.Helper()
	e := &liveEnv{b: &bus{}, c: &clock{t: time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)}, dir: t.TempDir(), codex: t.TempDir(), logs: &bytes.Buffer{}}
	e.status.Store(200)
	e.body.Store(claudeAnswer)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		e.hits.Add(1)
		e.mu.Lock()
		e.hdrs = append(e.hdrs, r.Header.Clone())
		e.mu.Unlock()
		w.WriteHeader(int(e.status.Load()))
		// Error bodies echo the token, as a careless server might: it must not get through.
		if e.status.Load() != 200 {
			fmt.Fprintf(w, `{"error":"bad token %s"}`, r.Header.Get("Authorization"))
			return
		}
		fmt.Fprint(w, e.body.Load().(string))
	}))
	t.Cleanup(srv.Close)
	var logMu sync.Mutex
	opts := Options{
		CodexHome: e.codex, ClaudeConfigDir: e.dir, ClaudeAccountFile: filepath.Join(e.dir, ".claude.json"), Now: e.c.now,
		HTTPClient: srv.Client(), ClaudeUsageURL: srv.URL + "/api/oauth/usage", CodexUsageURL: srv.URL + "/backend-api/wham/usage",
		Log: slog.New(slog.NewTextHandler(&lockedWriter{w: e.logs, mu: &logMu}, &slog.HandlerOptions{Level: slog.LevelDebug})),
	}
	if mutate != nil {
		mutate(&opts)
	}
	s, err := New(context.Background(), store.OpenTest(t), e.b, opts)
	if err != nil {
		t.Fatal(err)
	}
	e.s = s
	return e
}

type lockedWriter struct {
	w  *bytes.Buffer
	mu *sync.Mutex
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

func (e *liveEnv) on(t *testing.T, claude, codex bool) {
	t.Helper()
	if _, err := e.s.SetSettings(context.Background(), &avenv1.SetUsageSettingsRequest{LiveClaude: proto.Bool(claude), LiveCodex: proto.Bool(codex)}); err != nil {
		t.Fatal(err)
	}
	e.s.liveWG.Wait()
}

// poke is what get_usage does, then waits for the requests it started.
func (e *liveEnv) poke() *avenv1.UsageSnapshot {
	e.s.pokeLive()
	e.s.liveWG.Wait()
	for _, s := range e.s.List(context.Background()) {
		if s.Cli == CLIClaude {
			return s
		}
	}
	return nil
}

func (e *liveEnv) advance(d time.Duration) { e.c.t = e.c.t.Add(d) }

// assertNoToken checks every place a token could leak to.
func (e *liveEnv) assertNoToken(t *testing.T) {
	t.Helper()
	for _, s := range e.s.List(context.Background()) {
		if strings.Contains(s.String(), secretToken) || strings.Contains(s.String(), "FAKE-SECRET") {
			t.Fatalf("snapshot carries the token: %v", s)
		}
	}
	e.b.mu.Lock()
	for _, ev := range e.b.ev {
		if strings.Contains(ev.String(), "FAKE-SECRET") {
			t.Fatalf("event carries the token: %v", ev)
		}
	}
	e.b.mu.Unlock()
	if strings.Contains(e.logs.String(), "FAKE-SECRET") || strings.Contains(e.logs.String(), "Bearer") {
		t.Fatalf("log carries the token or an Authorization value:\n%s", e.logs.String())
	}
}

func TestClaudeTokenFromFile(t *testing.T) {
	e := newLiveEnv(t, nil)
	ctx := context.Background()
	if _, err := e.s.claudeToken(ctx); err == nil || err.Error() != "No Claude login found: run claude and log in" {
		t.Fatalf("missing: %v", err)
	}
	credentials(t, e.dir, e.c.t.Add(time.Hour))
	tok, err := e.s.claudeToken(ctx)
	if err != nil || tok != secretToken {
		t.Fatalf("token = %q, %v", tok, err)
	}
	credentials(t, e.dir, e.c.t.Add(-time.Minute))
	if _, err := e.s.claudeToken(ctx); err == nil || err.Error() != "Claude login expired: run claude once" {
		t.Fatalf("expired: %v", err)
	}
	os.WriteFile(filepath.Join(e.dir, ".credentials.json"), []byte(`{"mcpOAuth":{}}`), 0o600)
	if _, err := e.s.claudeToken(ctx); err == nil || !strings.Contains(err.Error(), "No Claude subscription login") {
		t.Fatalf("no oauth: %v", err)
	}
	os.WriteFile(filepath.Join(e.dir, ".credentials.json"), []byte(`{"claudeAiOauth":`+secretToken), 0o600)
	if _, err := e.s.claudeToken(ctx); err == nil || strings.Contains(err.Error(), "FAKE") {
		t.Fatalf("unreadable: %v", err)
	}
}

func TestClaudeConfigDirRespected(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("CLAUDE_CONFIG_DIR", dir)
	s, err := New(context.Background(), store.OpenTest(t), nil, Options{CodexHome: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if s.opts.ClaudeConfigDir != dir || s.opts.ClaudeAccountFile != filepath.Join(dir, ".claude.json") {
		t.Fatalf("config dir = %q, account file = %q", s.opts.ClaudeConfigDir, s.opts.ClaudeAccountFile)
	}
	svcs := s.keychainServices()
	if len(svcs) != 1 || !strings.HasPrefix(svcs[0], "Claude Code-credentials-") || len(svcs[0]) != len("Claude Code-credentials-")+8 {
		t.Fatalf("keychain services = %q", svcs)
	}
	credentials(t, dir, time.Now().Add(time.Hour))
	if s.opts.SecurityCommand == "" {
		if tok, err := s.claudeToken(context.Background()); err != nil || tok != secretToken {
			t.Fatalf("token from CLAUDE_CONFIG_DIR = %v", err)
		}
	}
}

// fakeSecurity writes a stand-in for /usr/bin/security that logs its
// arguments and runs script.
func fakeSecurity(t *testing.T, script string) (cmd, argsLog string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("shell script stand-in")
	}
	dir := t.TempDir()
	argsLog = filepath.Join(dir, "args")
	cmd = filepath.Join(dir, "security")
	if err := os.WriteFile(cmd, []byte("#!/bin/sh\necho \"$@\" >> "+argsLog+"\n"+script+"\n"), 0o755); err != nil {
		t.Fatal(err)
	}
	return cmd, argsLog
}

func TestClaudeTokenFromKeychain(t *testing.T) {
	ctx := context.Background()
	exp := time.Date(2026, 12, 11, 13, 0, 0, 0, time.UTC).UnixMilli()

	// The item holds the same JSON as the file.
	cmd, args := fakeSecurity(t, fmt.Sprintf(`printf '%%s\n' '{"claudeAiOauth":{"accessToken":"%s","expiresAt":%d}}'`, secretToken, exp))
	e := newLiveEnv(t, func(o *Options) { o.SecurityCommand = cmd })
	tok, err := e.s.claudeToken(ctx)
	if err != nil || tok != secretToken {
		t.Fatalf("keychain token = %q, %v", tok, err)
	}
	if b, _ := os.ReadFile(args); strings.TrimSpace(string(b)) != "find-generic-password -s Claude Code-credentials -w" {
		t.Fatalf("security args = %q", b)
	}

	// No item (exit 44): the credentials file.
	cmd, _ = fakeSecurity(t, `echo "security: SecKeychainSearchCopyNext: The specified item could not be found in the keychain." >&2; exit 44`)
	e = newLiveEnv(t, func(o *Options) { o.SecurityCommand = cmd })
	if _, err := e.s.claudeToken(ctx); err == nil || !strings.Contains(err.Error(), "No Claude login found") {
		t.Fatalf("not found, no file: %v", err)
	}
	credentials(t, e.dir, e.c.t.Add(time.Hour))
	if tok, err := e.s.claudeToken(ctx); err != nil || tok != secretToken {
		t.Fatalf("not found, file: %v", err)
	}

	// The user denied the prompt: paused until they refresh.
	cmd, args = fakeSecurity(t, `echo "security: SecKeychainItemCopyAccess: User canceled the operation." >&2; exit 128`)
	e = newLiveEnv(t, func(o *Options) { o.SecurityCommand = cmd })
	credentials(t, e.dir, e.c.t.Add(time.Hour))
	e.on(t, true, false)
	snap := e.poke()
	if snap.GetLiveError() != "Keychain access denied: refresh to ask again" || e.hits.Load() != 0 {
		t.Fatalf("denied: %v, hits %d", snap, e.hits.Load())
	}
	asked := func() int { b, _ := os.ReadFile(args); return strings.Count(string(b), "\n") }
	n := asked()
	e.advance(time.Hour)
	e.poke()
	if asked() != n {
		t.Fatal("asked the Keychain again after a denial without a refresh")
	}
	e.s.refreshLive(ctx)
	if asked() != n+1 {
		t.Fatal("refresh did not ask the Keychain again")
	}
}

func TestFetchClaudeParsesAndSendsHeaders(t *testing.T) {
	e := newLiveEnv(t, nil)
	credentials(t, e.dir, e.c.t.Add(time.Hour))
	os.WriteFile(filepath.Join(e.dir, ".claude.json"), []byte(`{"oauthAccount":{"accountUuid":"acc-1","organizationUuid":"org-1","emailAddress":"a@example.com"},"projects":{}}`), 0o600)
	e.on(t, true, false)
	snap := e.poke()
	if e.hits.Load() != 1 {
		t.Fatalf("hits = %d", e.hits.Load())
	}
	h := e.hdrs[0]
	if h.Get("Authorization") != "Bearer "+secretToken || h.Get("anthropic-beta") != "oauth-2025-04-20" || h.Get("User-Agent") == "" {
		t.Fatalf("headers = %v", redactHeaders(h))
	}
	if snap.Source != SourceLive || snap.LiveError != "" || !snap.LiveEnabled || snap.ObservedAtUnixMs != e.c.t.UnixMilli() {
		t.Fatalf("snapshot = %v", snap)
	}
	if snap.AccountKey == "" || snap.AccountKey != accountKey(CLIClaude, "acc-1", "org-1") || strings.Contains(snap.AccountKey, "acc-1") {
		t.Fatalf("account key = %q", snap.AccountKey)
	}
	got := map[string]float64{}
	for _, w := range snap.Windows {
		got[w.Id] = w.UsedPercent
	}
	if len(snap.Windows) != 3 || got["five_hour"] != 61 || got["seven_day"] != 79 || got["seven_day_opus"] != 3 {
		t.Fatalf("windows = %v", snap.Windows)
	}
	if snap.Windows[0].Id != "five_hour" || snap.Windows[0].ResetsAtUnixMs != time.Date(2026, 12, 11, 15, 0, 0, 0, time.UTC).UnixMilli() {
		t.Fatalf("five_hour = %v", snap.Windows[0])
	}
	e.assertNoToken(t)
}

func TestParseClaudeUsageEdgeCases(t *testing.T) {
	for _, body := range []string{`nope`, `{}`, `{"five_hour":null,"seven_day":null}`, `{"five_hour":{"utilization":"12%"}}`, `[]`} {
		if ws, err := parseClaudeUsage([]byte(body)); err == nil {
			t.Errorf("%s: windows %v, want an error", body, ws)
		}
	}
	ws, err := parseClaudeUsage([]byte(`{"five_hour":{"utilization":140,"resets_at":"2026-12-11T15:00:00Z"},"seven_day_sonnet":{"utilization":-3}}`))
	if err != nil || len(ws) != 2 || ws[0].UsedPercent != 100 || ws[1].UsedPercent != 0 {
		t.Fatalf("clamped = %v, %v", ws, err)
	}
}

func TestLiveErrorsBackOffAndFallBack(t *testing.T) {
	e := newLiveEnv(t, nil)
	credentials(t, e.dir, e.c.t.Add(24*time.Hour))
	// A reported snapshot first: it stays when live fails.
	if err := e.s.Report(context.Background(), CLIClaude, []byte(statusline)); err != nil {
		t.Fatal(err)
	}
	e.status.Store(500)
	e.on(t, true, false) // asks at once, and fails
	snap := e.poke()
	if snap.LiveError != "Anthropic answered HTTP 500" || snap.Source != SourceStatusline || snap.Windows[0].UsedPercent != 4 {
		t.Fatalf("after 500: %v", snap)
	}
	hits := e.hits.Load()
	for i, wait := range []time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute, 15 * time.Minute} {
		e.advance(wait - time.Second)
		e.poke()
		if e.hits.Load() != hits {
			t.Fatalf("backoff %d: asked again after %v", i, wait-time.Second)
		}
		e.advance(time.Second)
		e.poke()
		hits++
		if e.hits.Load() != hits {
			t.Fatalf("backoff %d: not asked after %v", i, wait)
		}
	}

	e.advance(liveManualEvery)
	for status, want := range map[int32]string{401: "Anthropic refused the login (HTTP 401): run claude once", 429: "Anthropic is rate limiting (HTTP 429)", 503: "Anthropic answered HTTP 503"} {
		e.status.Store(status)
		e.s.refreshLive(context.Background())
		if s := e.poke(); s.LiveError != want {
			t.Fatalf("%d: %q", status, s.LiveError)
		}
		e.advance(liveManualEvery)
	}
	e.status.Store(200)
	e.body.Store(`{"unexpected": true}`)
	e.s.refreshLive(context.Background())
	if s := e.poke(); !strings.Contains(s.LiveError, "no limits in Anthropic's answer") {
		t.Fatalf("parse error: %q", s.LiveError)
	}
	e.advance(liveManualEvery)

	// Success clears the error and the backoff.
	e.body.Store(claudeAnswer)
	e.s.refreshLive(context.Background())
	snap = e.poke()
	if snap.LiveError != "" || snap.Source != SourceLive || snap.Windows[0].UsedPercent != 61 {
		t.Fatalf("after success: %v", snap)
	}
	hits = e.hits.Load()
	e.advance(liveEvery)
	e.poke()
	if e.hits.Load() != hits+1 {
		t.Fatal("success did not reset the pace")
	}

	// Expired login: no request, the reason, the numbers kept.
	credentials(t, e.dir, e.c.t.Add(-time.Second))
	hits = e.hits.Load()
	e.advance(liveEvery)
	snap = e.poke()
	if e.hits.Load() != hits || snap.LiveError != "Claude login expired: run claude once" || len(snap.Windows) != 3 {
		t.Fatalf("expired: hits %d->%d, %v", hits, e.hits.Load(), snap)
	}
	e.assertNoToken(t)
}

func TestLiveOnlyWhileClientsAsk(t *testing.T) {
	e := newLiveEnv(t, nil)
	credentials(t, e.dir, e.c.t.Add(24*time.Hour))
	// Off: get_usage never asks.
	e.poke()
	if e.hits.Load() != 0 {
		t.Fatal("asked with live usage off")
	}
	srv := rpc.NewTestServer(t)
	e.s.Register(srv)
	c := rpc.StartTest(t, srv)
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetUsageSettings{SetUsageSettings: &avenv1.SetUsageSettingsRequest{LiveClaude: proto.Bool(true)}}})
	if !r.GetUsageSettings().GetLiveClaude() {
		t.Fatalf("set_usage_settings = %v", r)
	}
	e.s.liveWG.Wait() // turning it on asks once
	if e.hits.Load() != 1 {
		t.Fatalf("hits after turning on = %d", e.hits.Load())
	}
	// Time passes with no client asking: nothing.
	e.advance(10 * time.Minute)
	time.Sleep(20 * time.Millisecond)
	if e.hits.Load() != 1 {
		t.Fatal("asked with no client watching")
	}
	// A client asks: one request; asking again within the minute: none.
	get := func() *avenv1.ServerFrame {
		r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetUsage{GetUsage: &avenv1.GetUsageRequest{}}})
		e.s.liveWG.Wait()
		return r
	}
	get()
	get()
	if e.hits.Load() != 2 {
		t.Fatalf("hits = %d, want 2", e.hits.Load())
	}
	e.advance(liveEvery)
	get()
	if e.hits.Load() != 3 {
		t.Fatalf("hits = %d, want 3", e.hits.Load())
	}
	// refresh_usage asks now, answers with the list.
	e.advance(liveManualEvery)
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RefreshUsage{RefreshUsage: &avenv1.RefreshUsageRequest{}}})
	if e.hits.Load() != 4 || len(r.GetUsageList().GetSnapshots()) != 1 || r.GetUsageList().GetSnapshots()[0].Source != SourceLive {
		t.Fatalf("refresh_usage: hits %d, %v", e.hits.Load(), r)
	}
	// Twice in a row: once.
	c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RefreshUsage{RefreshUsage: &avenv1.RefreshUsageRequest{}}})
	if e.hits.Load() != 4 {
		t.Fatal("refresh_usage did not keep its pace")
	}
	e.assertNoToken(t)
}

func TestUsageSettingsPersistAndPublish(t *testing.T) {
	db := store.OpenTest(t)
	b := &bus{}
	c := &clock{t: time.Now()}
	s, err := New(context.Background(), db, b, Options{CodexHome: t.TempDir(), ClaudeConfigDir: t.TempDir(), Now: c.now, ClaudeUsageURL: "http://127.0.0.1:1/never"})
	if err != nil {
		t.Fatal(err)
	}
	if st := s.Settings(); st.LiveClaude || st.LiveCodex {
		t.Fatalf("default = %v, want off", st)
	}
	srv := rpc.NewTestServer(t)
	s.Register(srv)
	cl := rpc.StartTest(t, srv)
	r := cl.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetUsageSettings{SetUsageSettings: &avenv1.SetUsageSettingsRequest{LiveCodex: proto.Bool(true)}}})
	if st := r.GetUsageSettings(); st == nil || !st.LiveCodex || st.LiveClaude {
		t.Fatalf("set = %v", r)
	}
	s.liveWG.Wait()
	b.mu.Lock()
	var changed *avenv1.UsageSettings
	for _, ev := range b.ev {
		if c := ev.GetUsageSettingsChanged(); c != nil {
			changed = c
		}
	}
	b.mu.Unlock()
	if changed == nil || !changed.LiveCodex {
		t.Fatal("no usage_settings_changed")
	}
	// No Codex login: the reason is on the snapshot; turning it off clears it.
	if list := s.List(context.Background()); len(list) != 1 || list[0].LiveError != "No Codex login found: run codex and log in" || !list[0].LiveEnabled {
		t.Fatalf("list = %v", list)
	}
	s2, err := New(context.Background(), db, nil, Options{CodexHome: t.TempDir(), ClaudeConfigDir: t.TempDir()})
	if err != nil {
		t.Fatal(err)
	}
	if !s2.Settings().LiveCodex {
		t.Fatal("setting not persisted")
	}
	r = cl.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetUsageSettings{GetUsageSettings: &avenv1.GetUsageSettingsRequest{}}})
	if !r.GetUsageSettings().GetLiveCodex() {
		t.Fatalf("get = %v", r)
	}
	if _, err := s.SetSettings(context.Background(), &avenv1.SetUsageSettingsRequest{LiveCodex: proto.Bool(false)}); err != nil {
		t.Fatal(err)
	}
	// Then the snapshot has nothing left to say: it is not listed.
	if list := s.List(context.Background()); len(list) != 0 {
		t.Fatalf("after off = %v", list)
	}
}

func jwt(claims string) string {
	enc := base64.RawURLEncoding.EncodeToString
	return enc([]byte(`{"alg":"none"}`)) + "." + enc([]byte(claims)) + ".FAKE-SECRET-sig"
}

func TestFetchCodex(t *testing.T) {
	e := newLiveEnv(t, nil)
	tok := jwt(fmt.Sprintf(`{"exp":%d,"https://api.openai.com/auth":{"chatgpt_account_id":"acct-from-jwt"}}`, e.c.t.Add(time.Hour).Unix()))
	os.WriteFile(filepath.Join(e.codex, "auth.json"), []byte(fmt.Sprintf(`{"OPENAI_API_KEY":null,"tokens":{"access_token":%q,"refresh_token":"FAKE-SECRET-r","id_token":"x"},"last_refresh":"2026-12-11T10:00:00Z"}`, tok)), 0o600)
	e.body.Store(`{"plan_type":"plus","rate_limit":{"allowed":true,"primary_window":{"used_percent":12,"limit_window_seconds":18000,"reset_at":1796997600},"secondary_window":{"used_percent":40,"limit_window_seconds":604800,"reset_after_seconds":3600}},"credits":{"has_credits":false},"new":1}`)
	e.on(t, false, true)
	var snap *avenv1.UsageSnapshot
	for _, s := range e.s.List(context.Background()) {
		if s.Cli == CLICodex {
			snap = s
		}
	}
	if snap == nil || snap.Source != SourceLive || len(snap.Windows) != 2 || snap.Windows[0].Id != "five_hour" || snap.Windows[0].UsedPercent != 12 || snap.Windows[0].ResetsAtUnixMs != 1796997600000 {
		t.Fatalf("codex = %v", snap)
	}
	if snap.Windows[1].Id != "seven_day" || snap.Windows[1].ResetsAtUnixMs != e.c.t.Add(time.Hour).UnixMilli() || snap.AccountKey != accountKey(CLICodex, "acct-from-jwt") {
		t.Fatalf("codex weekly = %v", snap)
	}
	h := e.hdrs[0]
	if h.Get("Authorization") != "Bearer "+tok || h.Get("Chatgpt-Account-Id") != "acct-from-jwt" {
		t.Fatalf("headers = %v", redactHeaders(h))
	}
	if strings.Contains(fmt.Sprint(redactHeaders(h)), "acct-from-jwt") || strings.Contains(fmt.Sprint(redactHeaders(h)), "FAKE") {
		t.Fatal("redactHeaders left a credential")
	}
	// Expired: no request.
	tok = jwt(fmt.Sprintf(`{"exp":%d}`, e.c.t.Add(-time.Hour).Unix()))
	os.WriteFile(filepath.Join(e.codex, "auth.json"), []byte(fmt.Sprintf(`{"tokens":{"access_token":%q,"account_id":"a"}}`, tok)), 0o600)
	hits := e.hits.Load()
	e.advance(liveManualEvery)
	e.s.refreshLive(context.Background())
	if e.hits.Load() != hits {
		t.Fatal("asked with an expired Codex login")
	}
	for _, s := range e.s.List(context.Background()) {
		if s.Cli == CLICodex && s.LiveError != "Codex login expired: run codex once" {
			t.Fatalf("codex expired = %q", s.LiveError)
		}
	}
	e.assertNoToken(t)
}

func TestParseCodexUsageEdgeCases(t *testing.T) {
	for _, body := range []string{`nope`, `{}`, `{"rate_limit":null}`, `{"rate_limit":{"primary_window":null}}`} {
		if _, err := parseCodexUsage([]byte(body), time.Now()); err == nil {
			t.Errorf("%s: want an error", body)
		}
	}
}

func TestRedactHeaders(t *testing.T) {
	h := http.Header{}
	h.Set("Authorization", "Bearer "+secretToken)
	h.Set("ChatGPT-Account-Id", "acct")
	h.Set("anthropic-beta", claudeBeta)
	r := redactHeaders(h)
	if r.Get("Authorization") != "[redacted]" || r.Get("Chatgpt-Account-Id") != "[redacted]" || r.Get("Anthropic-Beta") != claudeBeta {
		t.Fatalf("redacted = %v", r)
	}
	if h.Get("Authorization") != "Bearer "+secretToken {
		t.Fatal("redactHeaders changed its input")
	}
}

func TestStatuslineCarriesAccountKey(t *testing.T) {
	e := newLiveEnv(t, nil)
	os.WriteFile(filepath.Join(e.dir, ".claude.json"), []byte(`{"oauthAccount":{"emailAddress":"A@Example.com"}}`), 0o600)
	if err := e.s.Report(context.Background(), CLIClaude, []byte(statusline)); err != nil {
		t.Fatal(err)
	}
	if s := e.s.List(context.Background())[0]; s.AccountKey != accountKey(CLIClaude, "a@example.com") || strings.Contains(s.String(), "example") {
		t.Fatalf("account = %v", s)
	}
}

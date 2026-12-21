package usage

// Live usage (opt-in, per machine, off by default): the one exception to
// "Aven makes no Anthropic/OpenAI API calls". When the user turns it on
// for a CLI in Settings, this daemon reads the login that CLI saved on
// this machine and asks the vendor's usage endpoint for the current
// limits, at most once every liveEvery, and only while a client asks for
// usage (get_usage, which clients send every minute while the status
// bar's usage shows). Only the numbers are kept.
//
// The login (an OAuth access token) is read at call time into a local
// variable, sent only in that request's Authorization header, and never
// stored, logged, put in an error, or sent to a client. The token is
// never refreshed here: that would race the CLI's own refresh; an expired
// login is reported ("Claude login expired: run claude once").
//
// Both endpoints are undocumented. The requests follow what open-source
// usage meters send (CodexBar: ClaudeOAuthUsageFetcher.swift,
// CodexOAuthUsageFetcher.swift, checked December 2026).

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// SourceLive marks windows read from the vendor's usage endpoint.
const SourceLive = "live"

const (
	claudeUsageURL = "https://api.anthropic.com/api/oauth/usage"
	codexUsageURL  = "https://chatgpt.com/backend-api/wham/usage"
	// What CodexBar sends; the endpoint expects a Claude Code client.
	claudeUserAgent = "claude-code/2.1.0"
	claudeBeta      = "oauth-2025-04-20"
	codexUserAgent  = "aven"
	// The macOS Keychain item Claude Code keeps its login in.
	claudeKeychainService = "Claude Code-credentials"
)

// Pacing of live requests, per CLI.
var (
	// liveEvery is the least time between two automatic requests. A little
	// under a minute, so clients asking every minute get one each time.
	liveEvery = 55 * time.Second
	// liveManualEvery is the least time between two requests when the user
	// asks (the panel's refresh).
	liveManualEvery = 5 * time.Second
	// liveBackoff is the wait after the 1st, 2nd and later failed requests.
	liveBackoff = []time.Duration{time.Minute, 5 * time.Minute, 15 * time.Minute}
	// liveTimeout bounds one request; keychainTimeout bounds the Keychain
	// read, which may wait for the user to answer macOS's prompt.
	liveTimeout     = 20 * time.Second
	keychainTimeout = 2 * time.Minute
)

// maxLiveBody bounds a usage response.
const maxLiveBody = 1 << 20

// liveError is a reason live usage failed, in words fit for the panel:
// it never carries the token, a header or a response body.
type liveError struct {
	msg string
	// kind decides what happens next.
	kind liveErrKind
}

type liveErrKind int

const (
	// errRemote: the request failed or its answer was not understood; back off.
	errRemote liveErrKind = iota
	// errLogin: no request was made (no login, expired, unreadable); try
	// again at the normal pace, it is a local file read.
	errLogin
	// errDenied: the user denied the Keychain prompt; do not ask again
	// until they refresh or turn the setting off and on.
	errDenied
)

func (e *liveError) Error() string { return e.msg }

func loginErr(msg string) error  { return &liveError{msg: msg, kind: errLogin} }
func remoteErr(msg string) error { return &liveError{msg: msg, kind: errRemote} }

// liveState paces one CLI's requests. Guarded by Service.liveMu.
type liveState struct {
	running bool
	done    chan struct{} // closed when the running request ends
	last    time.Time     // last attempt
	next    time.Time     // no automatic attempt before
	fails   int
	paused  bool // Keychain denied
}

// claudeLogin is the part of Claude Code's saved login Aven reads.
type claudeLogin struct {
	ClaudeAiOauth *struct {
		AccessToken string `json:"accessToken"`
		// Unix milliseconds.
		ExpiresAt json.Number `json:"expiresAt"`
	} `json:"claudeAiOauth"`
}

// claudeToken returns the access token Claude Code saved on this machine:
// the macOS Keychain item when there is one, else .credentials.json in
// Claude Code's config directory.
func (s *Service) claudeToken(ctx context.Context) (string, error) {
	var raw []byte
	if s.opts.SecurityCommand != "" {
		b, err := s.keychain(ctx)
		if err != nil {
			return "", err
		}
		raw = b
	}
	if raw == nil {
		b, err := os.ReadFile(filepath.Join(s.opts.ClaudeConfigDir, ".credentials.json"))
		if errors.Is(err, os.ErrNotExist) {
			return "", loginErr("No Claude login found: run claude and log in")
		}
		if err != nil {
			return "", loginErr("Claude login unreadable")
		}
		raw = b
	}
	var l claudeLogin
	d := json.NewDecoder(bytes.NewReader(raw))
	d.UseNumber()
	if d.Decode(&l) != nil {
		return "", loginErr("Claude login unreadable")
	}
	if l.ClaudeAiOauth == nil || l.ClaudeAiOauth.AccessToken == "" {
		return "", loginErr("No Claude subscription login found: run claude and log in")
	}
	if exp, err := l.ClaudeAiOauth.ExpiresAt.Float64(); err == nil && exp > 0 {
		if !s.now().Before(time.UnixMilli(unixToMs(exp))) {
			return "", loginErr("Claude login expired: run claude once")
		}
	}
	return l.ClaudeAiOauth.AccessToken, nil
}

// keychainServices are the Keychain items to try. Claude Code names its
// item after CLAUDE_CONFIG_DIR when that is set (first 8 hex digits of
// its SHA-256, as CodexBar reads it); the plain name is then another
// config's login, so it is not tried.
func (s *Service) keychainServices() []string {
	if d := s.opts.claudeConfigEnv; d != "" {
		sum := sha256.Sum256([]byte(d))
		return []string{claudeKeychainService + "-" + hex.EncodeToString(sum[:])[:8]}
	}
	return []string{claudeKeychainService}
}

// keychain reads Claude Code's login from the macOS Keychain through
// `security`, which the item's access list names, so macOS asks the user
// at most once. Nil, nil when there is no such item (a file login).
func (s *Service) keychain(ctx context.Context) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, keychainTimeout)
	defer cancel()
	for _, svc := range s.keychainServices() {
		cmd := exec.CommandContext(ctx, s.opts.SecurityCommand, "find-generic-password", "-s", svc, "-w")
		var stderr bytes.Buffer
		cmd.Stderr = &stderr
		out, err := cmd.Output()
		if err == nil {
			return bytes.TrimSpace(out), nil
		}
		var ee *exec.ExitError
		// 44: errSecItemNotFound.
		if errors.As(err, &ee) && (ee.ExitCode() == 44 || strings.Contains(stderr.String(), "could not be found")) {
			continue
		}
		if ctx.Err() != nil {
			return nil, &liveError{msg: "Keychain did not answer", kind: errDenied}
		}
		return nil, &liveError{msg: "Keychain access denied: refresh to ask again", kind: errDenied}
	}
	return nil, nil
}

// codexLogin is the part of Codex's auth.json Aven reads.
type codexLogin struct {
	Tokens *struct {
		AccessToken string `json:"access_token"`
		AccountID   string `json:"account_id"`
	} `json:"tokens"`
}

// codexToken returns the ChatGPT access token and account id Codex saved.
func (s *Service) codexToken() (token, account string, err error) {
	b, err := os.ReadFile(filepath.Join(s.opts.CodexHome, "auth.json"))
	if errors.Is(err, os.ErrNotExist) {
		return "", "", loginErr("No Codex login found: run codex and log in")
	}
	if err != nil {
		return "", "", loginErr("Codex login unreadable")
	}
	var l codexLogin
	if json.Unmarshal(b, &l) != nil {
		return "", "", loginErr("Codex login unreadable")
	}
	if l.Tokens == nil || l.Tokens.AccessToken == "" {
		return "", "", loginErr("Codex is not logged in with ChatGPT")
	}
	claims := jwtClaims(l.Tokens.AccessToken)
	if exp := claims.Exp; exp > 0 && !s.now().Before(time.Unix(int64(exp), 0)) {
		return "", "", loginErr("Codex login expired: run codex once")
	}
	account = l.Tokens.AccountID
	if account == "" {
		account = claims.Auth.ChatGPTAccountID
	}
	return l.Tokens.AccessToken, account, nil
}

type tokenClaims struct {
	Exp  float64 `json:"exp"`
	Auth struct {
		ChatGPTAccountID string `json:"chatgpt_account_id"`
	} `json:"https://api.openai.com/auth"`
}

// jwtClaims reads a JWT's payload without checking it (only for its
// expiry and account id). Zero when it is not a JWT.
func jwtClaims(tok string) tokenClaims {
	var c tokenClaims
	parts := strings.Split(tok, ".")
	if len(parts) != 3 {
		return c
	}
	b, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(parts[1], "="))
	if err == nil {
		_ = json.Unmarshal(b, &c)
	}
	return c
}

// accountKey hashes an account id so clients can match snapshots of one
// account without learning the id.
func accountKey(cli string, ids ...string) string {
	id := strings.Join(ids, ":")
	if strings.Trim(id, ":") == "" {
		return ""
	}
	sum := sha256.Sum256([]byte(cli + "\x00" + id))
	return hex.EncodeToString(sum[:8])
}

// claudeAccount is the account Claude Code is logged in to, from its
// global config (.claude.json: oauthAccount; no secret in it). Cached
// until the file changes.
func (s *Service) claudeAccount() string {
	p := s.opts.ClaudeAccountFile
	fi, err := os.Stat(p)
	if err != nil {
		return ""
	}
	s.acctMu.Lock()
	defer s.acctMu.Unlock()
	if fi.Size() == s.acctSize && fi.ModTime().Equal(s.acctMod) {
		return s.acctKey
	}
	s.acctSize, s.acctMod, s.acctKey = fi.Size(), fi.ModTime(), ""
	if fi.Size() > 64<<20 {
		return ""
	}
	b, err := os.ReadFile(p)
	if err != nil {
		return ""
	}
	var c struct {
		OAuthAccount *struct {
			AccountUUID      string `json:"accountUuid"`
			OrganizationUUID string `json:"organizationUuid"`
			EmailAddress     string `json:"emailAddress"`
		} `json:"oauthAccount"`
	}
	if json.Unmarshal(b, &c) != nil || c.OAuthAccount == nil {
		return ""
	}
	a := c.OAuthAccount
	if a.AccountUUID != "" || a.OrganizationUUID != "" {
		s.acctKey = accountKey(CLIClaude, a.AccountUUID, a.OrganizationUUID)
	} else {
		s.acctKey = accountKey(CLIClaude, strings.ToLower(a.EmailAddress))
	}
	return s.acctKey
}

// redactHeaders is a copy of h fit for a log line: credentials and
// account ids replaced.
func redactHeaders(h http.Header) http.Header {
	out := h.Clone()
	for _, k := range []string{"Authorization", "Chatgpt-Account-Id", "Cookie"} {
		if out.Get(k) != "" {
			out.Set(k, "[redacted]")
		}
	}
	return out
}

// getJSON makes one GET and returns the body of a 200 answer; any other
// outcome is a remoteErr naming vendor and status, never the body.
func (s *Service) getJSON(ctx context.Context, cli, vendor, url string, h http.Header) ([]byte, error) {
	ctx, cancel := context.WithTimeout(ctx, liveTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, remoteErr("bad usage address")
	}
	req.Header = h
	resp, err := s.opts.HTTPClient.Do(req)
	if err != nil {
		s.log.Debug("live usage request failed", "cli", cli, "url", url, "headers", redactHeaders(h))
		return nil, remoteErr("can't reach " + vendor)
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxLiveBody+1))
	s.log.Debug("live usage", "cli", cli, "url", url, "status", resp.StatusCode, "headers", redactHeaders(h))
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return nil, remoteErr(fmt.Sprintf("%s refused the login (HTTP %d): run %s once", vendor, resp.StatusCode, cliCommand(cli)))
	case resp.StatusCode == http.StatusTooManyRequests:
		return nil, remoteErr(vendor + " is rate limiting (HTTP 429)")
	case resp.StatusCode != http.StatusOK:
		return nil, remoteErr(fmt.Sprintf("%s answered HTTP %d", vendor, resp.StatusCode))
	case err != nil:
		return nil, remoteErr("can't reach " + vendor)
	case len(body) > maxLiveBody:
		return nil, remoteErr("unexpected answer from " + vendor)
	}
	return body, nil
}

func cliCommand(cli string) string {
	if cli == CLICodex {
		return "codex"
	}
	return "claude"
}

// fetchClaude asks Anthropic for the usage of Claude Code's login.
func (s *Service) fetchClaude(ctx context.Context) ([]*avenv1.UsageWindow, error) {
	token, err := s.claudeToken(ctx)
	if err != nil {
		return nil, err
	}
	h := http.Header{}
	h.Set("Authorization", "Bearer "+token)
	h.Set("anthropic-beta", claudeBeta)
	h.Set("Accept", "application/json")
	h.Set("Content-Type", "application/json")
	h.Set("User-Agent", claudeUserAgent)
	body, err := s.getJSON(ctx, CLIClaude, "Anthropic", s.opts.ClaudeUsageURL, h)
	if err != nil {
		return nil, err
	}
	return parseClaudeUsage(body)
}

// parseClaudeUsage reads the windows of an /api/oauth/usage answer:
// five_hour, seven_day and per-model ones (seven_day_opus, ...), each
// {"utilization": 0-100, "resets_at": RFC 3339}. Null windows, other keys
// (extra_usage, limits, ...) and unknown fields are skipped.
func parseClaudeUsage(body []byte) ([]*avenv1.UsageWindow, error) {
	var top map[string]json.RawMessage
	if json.Unmarshal(body, &top) != nil {
		return nil, remoteErr("unexpected answer from Anthropic")
	}
	var out []*avenv1.UsageWindow
	for id, raw := range top {
		minutes := claudeWindowMinutes(id)
		if minutes == 0 {
			continue
		}
		var w struct {
			Utilization *float64        `json:"utilization"`
			ResetsAt    json.RawMessage `json:"resets_at"`
		}
		if json.Unmarshal(raw, &w) != nil || w.Utilization == nil {
			continue
		}
		out = append(out, &avenv1.UsageWindow{Id: id, WindowMinutes: minutes, UsedPercent: clampPercent(*w.Utilization), ResetsAtUnixMs: parseTime(w.ResetsAt)})
	}
	if len(out) == 0 {
		return nil, remoteErr("no limits in Anthropic's answer (no subscription?)")
	}
	sortWindows(out)
	return out, nil
}

// fetchCodex asks OpenAI for the usage of Codex's ChatGPT login.
func (s *Service) fetchCodex(ctx context.Context) ([]*avenv1.UsageWindow, string, error) {
	token, account, err := s.codexToken()
	if err != nil {
		return nil, "", err
	}
	h := http.Header{}
	h.Set("Authorization", "Bearer "+token)
	h.Set("Accept", "application/json")
	h.Set("User-Agent", codexUserAgent)
	if account != "" {
		h.Set("ChatGPT-Account-Id", account)
	}
	body, err := s.getJSON(ctx, CLICodex, "OpenAI", s.opts.CodexUsageURL, h)
	if err != nil {
		return nil, "", err
	}
	ws, err := parseCodexUsage(body, s.now())
	return ws, accountKey(CLICodex, account), err
}

type codexWindow struct {
	UsedPercent        *float64        `json:"used_percent"`
	LimitWindowSeconds float64         `json:"limit_window_seconds"`
	ResetAt            json.RawMessage `json:"reset_at"`
	ResetAfterSeconds  *float64        `json:"reset_after_seconds"`
}

// parseCodexUsage reads rate_limit.primary_window and secondary_window of
// a wham/usage answer: used_percent 0-100, limit_window_seconds, reset_at
// (unix seconds) or reset_after_seconds.
func parseCodexUsage(body []byte, now time.Time) ([]*avenv1.UsageWindow, error) {
	var r struct {
		RateLimit *struct {
			Primary   *codexWindow `json:"primary_window"`
			Secondary *codexWindow `json:"secondary_window"`
		} `json:"rate_limit"`
	}
	if json.Unmarshal(body, &r) != nil {
		return nil, remoteErr("unexpected answer from OpenAI")
	}
	var out []*avenv1.UsageWindow
	if r.RateLimit != nil {
		for i, w := range []*codexWindow{r.RateLimit.Primary, r.RateLimit.Secondary} {
			if w == nil || w.UsedPercent == nil {
				continue
			}
			minutes := uint32(w.LimitWindowSeconds / 60)
			if minutes == 0 {
				minutes = []uint32{300, 7 * 24 * 60}[i]
			}
			uw := &avenv1.UsageWindow{Id: windowID(minutes), WindowMinutes: minutes, UsedPercent: clampPercent(*w.UsedPercent)}
			if t := parseTime(w.ResetAt); t > 0 {
				uw.ResetsAtUnixMs = t
			} else if w.ResetAfterSeconds != nil && *w.ResetAfterSeconds >= 0 {
				uw.ResetsAtUnixMs = now.Add(time.Duration(*w.ResetAfterSeconds * float64(time.Second))).UnixMilli()
			}
			out = append(out, uw)
		}
	}
	if len(out) == 0 {
		return nil, remoteErr("no limits in OpenAI's answer")
	}
	sortWindows(out)
	return out, nil
}

// liveOn reports whether live usage is on for cli.
func (s *Service) liveOn(cli string) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.liveOnLocked(cli)
}

// pokeLive starts a live request for each CLI whose live usage is on and
// whose pace allows one now. Called by get_usage: live usage is fetched
// only while some client asks for usage.
func (s *Service) pokeLive() {
	for _, cli := range []string{CLIClaude, CLICodex} {
		if !s.liveOn(cli) || !s.installed(context.Background(), cli) {
			continue
		}
		s.liveMu.Lock()
		st := s.liveState(cli)
		due := !st.running && !st.paused && !s.now().Before(st.next)
		if due {
			st.running, st.done = true, make(chan struct{})
		}
		s.liveMu.Unlock()
		if due {
			s.liveWG.Add(1)
			go func() {
				defer s.liveWG.Done()
				s.runLive(context.Background(), cli)
			}()
		}
	}
}

// refreshLive makes a live request now for each CLI whose live usage is
// on (the user asked: past a Keychain denial and a backoff, but not more
// often than liveManualEvery), and waits for them. A request already on
// its way is waited for instead.
func (s *Service) refreshLive(ctx context.Context) {
	var wg sync.WaitGroup
	for _, cli := range []string{CLIClaude, CLICodex} {
		if !s.liveOn(cli) || !s.installed(ctx, cli) {
			continue
		}
		s.liveMu.Lock()
		st := s.liveState(cli)
		if st.running {
			done := st.done
			s.liveMu.Unlock()
			select {
			case <-done:
			case <-ctx.Done():
			}
			continue
		}
		due := s.now().Sub(st.last) >= liveManualEvery
		if due {
			st.running, st.paused, st.done = true, false, make(chan struct{})
		}
		s.liveMu.Unlock()
		if due {
			wg.Add(1)
			go func() {
				defer wg.Done()
				s.runLive(ctx, cli)
			}()
		}
	}
	wg.Wait()
}

func (s *Service) liveState(cli string) *liveState {
	st := s.live[cli]
	if st == nil {
		st = &liveState{}
		s.live[cli] = st
	}
	return st
}

// runLive makes one live request for cli (its state is marked running)
// and records the outcome: the windows, or the reason in live_error with
// the windows left as they were.
func (s *Service) runLive(ctx context.Context, cli string) {
	start := s.now()
	var windows []*avenv1.UsageWindow
	var acct string
	var err error
	switch cli {
	case CLIClaude:
		windows, err = s.fetchClaude(ctx)
		if err == nil {
			acct = s.claudeAccount()
		}
	case CLICodex:
		windows, acct, err = s.fetchCodex(ctx)
	}

	s.liveMu.Lock()
	st := s.liveState(cli)
	st.running, st.last = false, start
	if st.done != nil {
		close(st.done)
		st.done = nil
	}
	var le *liveError
	switch {
	case err == nil:
		st.fails, st.next = 0, start.Add(liveEvery)
	case errors.As(err, &le) && le.kind == errDenied:
		st.paused = true
	case errors.As(err, &le) && le.kind == errLogin:
		st.next = start.Add(liveEvery)
	default:
		st.next = start.Add(liveBackoff[min(st.fails, len(liveBackoff)-1)])
		st.fails++
	}
	s.liveMu.Unlock()

	if !s.liveOn(cli) {
		return // turned off meanwhile: keep nothing
	}
	if err != nil {
		msg := "unknown error"
		if le != nil {
			msg = le.msg
		}
		s.log.Debug("live usage unavailable", "cli", cli, "reason", msg)
		s.upsert(ctx, cli, func(snap *avenv1.UsageSnapshot) bool {
			changed := snap.LiveError != msg
			snap.LiveError = msg
			return changed
		})
		return
	}
	s.upsert(ctx, cli, func(snap *avenv1.UsageSnapshot) bool {
		changed := !windowsEqual(snap.Windows, windows) || snap.Source != SourceLive || snap.LiveError != "" || (acct != "" && snap.AccountKey != acct)
		snap.Windows, snap.Source, snap.LiveError = windows, SourceLive, ""
		snap.ObservedAtUnixMs = s.now().UnixMilli()
		snap.Model, snap.SessionId = "", ""
		if acct != "" {
			snap.AccountKey = acct
		}
		return changed
	})
}

// --- settings ---

const (
	settingLiveClaude = "live_claude"
	settingLiveCodex  = "live_codex"
)

func (s *Service) loadSettings(ctx context.Context) error {
	rows, err := s.db.QueryContext(ctx, `SELECT key, value FROM usage_settings`)
	if err != nil {
		return fmt.Errorf("usage: settings: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var k, v string
		if err := rows.Scan(&k, &v); err != nil {
			return err
		}
		on, _ := strconv.ParseBool(v)
		switch k {
		case settingLiveClaude:
			s.settings.LiveClaude = on
		case settingLiveCodex:
			s.settings.LiveCodex = on
		}
	}
	return rows.Err()
}

// Settings returns this machine's usage settings.
func (s *Service) Settings() *avenv1.UsageSettings {
	s.mu.Lock()
	defer s.mu.Unlock()
	return &avenv1.UsageSettings{LiveClaude: s.settings.LiveClaude, LiveCodex: s.settings.LiveCodex}
}

// SetSettings saves the fields given, publishes usage_settings_changed
// and, for a CLI just turned on, asks for live usage at once. Turning one
// off forgets its live error and pacing.
func (s *Service) SetSettings(ctx context.Context, r *avenv1.SetUsageSettingsRequest) (*avenv1.UsageSettings, error) {
	type change struct {
		key, cli string
		on       bool
	}
	var changes []change
	if r.LiveClaude != nil {
		changes = append(changes, change{settingLiveClaude, CLIClaude, r.GetLiveClaude()})
	}
	if r.LiveCodex != nil {
		changes = append(changes, change{settingLiveCodex, CLICodex, r.GetLiveCodex()})
	}
	for _, c := range changes {
		if _, err := s.db.ExecContext(ctx, `INSERT INTO usage_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`, c.key, strconv.FormatBool(c.on)); err != nil {
			return nil, fmt.Errorf("usage: save settings: %w", err)
		}
	}
	s.mu.Lock()
	for _, c := range changes {
		if c.cli == CLIClaude {
			s.settings.LiveClaude = c.on
		} else {
			s.settings.LiveCodex = c.on
		}
	}
	s.mu.Unlock()
	for _, c := range changes {
		s.liveMu.Lock()
		if st := s.live[c.cli]; st != nil && !st.running {
			delete(s.live, c.cli)
		}
		s.liveMu.Unlock()
		if !c.on {
			s.mu.Lock()
			snap := s.snaps[c.cli]
			hadErr := snap != nil && snap.LiveError != ""
			s.mu.Unlock()
			if hadErr {
				s.upsert(ctx, c.cli, func(snap *avenv1.UsageSnapshot) bool { snap.LiveError = ""; return true })
			}
		}
	}
	out := s.Settings()
	if s.bus != nil && len(changes) > 0 {
		s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_UsageSettingsChanged{UsageSettingsChanged: out}})
	}
	if len(changes) > 0 {
		s.pokeLive()
	}
	return out, nil
}

// defaultSecurityCommand is `security` on macOS, where Claude Code keeps
// its login in the Keychain; none elsewhere (the credentials file).
func defaultSecurityCommand() string {
	if runtime.GOOS == "darwin" {
		return "/usr/bin/security"
	}
	return ""
}

func discardLogger() *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

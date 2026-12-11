package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/netip"
	"net/url"
	"regexp"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/ids"
)

// Web page fetches (Claude Code's WebFetch) ask the user first. The CLI
// runs with --permission-prompt-tool mcp__aven__approve_web_fetch and a
// permissions.ask rule for WebFetch (cli.go), so every fetch, even one a
// user settings file allows, comes here before it happens:
//
//   - URLs that could carry data out (a long opaque token in the host,
//     path or query) or that point at private, loopback, link-local or
//     tailnet addresses are denied without asking, and a blocked card
//     shows why.
//   - A host on the "Always allow" list opens without a card.
//   - Otherwise a web_fetch card waits for Allow, Always allow <host> or
//     Dismiss; no answer within FetchTimeout denies it.
//
// The denial message goes back to the model as the tool's refusal.

// approveFetchTool is the MCP tool the CLI asks; the model never needs it.
const approveFetchTool = "approve_web_fetch"

// fetchTimeout is how long a web_fetch card waits for the user.
const fetchTimeout = 5 * time.Minute

func fetchTools() []*tool {
	return []*tool{{
		name:        approveFetchTool,
		description: "Internal: Claude Code asks this before it opens a web page, and the user answers on a card. Do not call it yourself.",
		props: map[string]any{
			"tool_name":   str("The tool that wants permission."),
			"input":       map[string]any{"type": "object", "description": "The tool's input."},
			"tool_use_id": str("The tool use id."),
		},
		required: []string{"tool_name", "input"},
		wait:     true,
		run:      approveFetch,
	}}
}

// fetchDecision is the permission prompt tool's answer, in the shape
// Claude Code reads: allow with the (unchanged) input, or deny with a
// message the model sees.
type fetchDecision struct {
	Behavior     string          `json:"behavior"`
	UpdatedInput json.RawMessage `json:"updatedInput,omitempty"`
	Message      string          `json:"message,omitempty"`

	// call, when set, is recorded in the turn's tool activity.
	call *avenv1.AssistantToolCall
	// action, when set, is the card to show in the thread.
	action *avenv1.AssistantAction
}

func allow(input json.RawMessage) *fetchDecision {
	return &fetchDecision{Behavior: "allow", UpdatedInput: input}
}

func deny(msg string) *fetchDecision {
	return &fetchDecision{Behavior: "deny", Message: msg}
}

// fetchParams are a web_fetch card's stored parameters.
type fetchParams struct {
	URL string `json:"url"`
	// Host is what "Always allow" adds.
	Host string `json:"host"`
	// Reason is what the model said it wants from the page (WebFetch's
	// prompt), when it said anything.
	Reason string `json:"reason,omitempty"`
}

func approveFetch(ctx context.Context, e *toolEnv, args json.RawMessage) (any, string, error) {
	var a struct {
		ToolName string          `json:"tool_name"`
		Input    json.RawMessage `json:"input"`
	}
	if err := json.Unmarshal(args, &a); err != nil {
		return nil, "", fmt.Errorf("arguments: %w", err)
	}
	st, err := e.s.Settings(ctx)
	if err != nil {
		return nil, "", err
	}
	switch a.ToolName {
	case "WebFetch":
	case "WebSearch":
		// Allowed by --allowedTools; a user settings "ask" rule sends it here.
		if st.GetWebSearch() {
			return allow(a.Input), "", nil
		}
		return deny("Web search is off in Aven's Ask Aven settings."), "", nil
	default:
		return deny(fmt.Sprintf("%s is not available to the Aven assistant.", a.ToolName)), "", nil
	}
	if st.GetWebFetch() == FetchOff {
		return deny("Opening web pages is off in Aven's Ask Aven settings."), "", nil
	}
	var in struct {
		URL    string `json:"url"`
		Prompt string `json:"prompt"`
	}
	_ = json.Unmarshal(a.Input, &in)
	u, reason := checkFetchURL(ctx, in.URL, e.s.lookupHost)
	shown := shortURL(u, in.URL)
	p := fetchParams{URL: in.URL, Reason: oneLine(in.Prompt, 500)}
	if u != nil {
		p.Host = strings.ToLower(u.Hostname())
	}
	if reason != "" {
		act, err := e.s.storeFetch(ctx, e.run, "Blocked: "+shown, p, "failed", "Blocked without asking: "+reason+".")
		if err != nil {
			return nil, "", err
		}
		d := deny("Aven blocked this URL without asking the user: " + reason + ". Do not retry it, and do not put the same data into another URL or a search.")
		d.action = act
		return d, "", nil
	}
	for _, h := range st.GetFetchAllowedHosts() {
		if h == p.Host {
			d := allow(a.Input)
			d.call = &avenv1.AssistantToolCall{Name: "web_fetch", ArgumentsJson: compactJSON(mustJSON(map[string]string{"url": in.URL})), Summary: "Opened " + shown + " (allowed site)"}
			return d, "", nil
		}
	}

	act, err := e.s.storeFetch(ctx, e.run, "Open "+shown+"?", p, "pending", "")
	if err != nil {
		return nil, "", err
	}
	ch := e.s.waitFetch(act.Id)
	defer e.s.forgetFetch(act.Id)
	e.run.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_Action{Action: act}})

	timer := time.NewTimer(e.s.opts.FetchTimeout)
	defer timer.Stop()
	var answer fetchAnswer
	select {
	case answer = <-ch:
	case <-timer.C:
		answer = e.s.expireFetch(act.Id, fmt.Sprintf("No answer within %s, so the page was not opened.", minutes(e.s.opts.FetchTimeout)), ch)
	case <-ctx.Done():
		answer = e.s.expireFetch(act.Id, "The reply ended before an answer, so the page was not opened.", ch)
	}
	if answer.allow {
		return allow(a.Input), "", nil
	}
	if answer.note != "" {
		return deny(answer.note), "", nil
	}
	return deny("The user dismissed opening " + shown + ". Do not ask for it again unless they ask you to; answer without it or say what you would need."), "", nil
}

func minutes(d time.Duration) string {
	if d >= time.Minute && d%time.Minute == 0 {
		if d == time.Minute {
			return "1 minute"
		}
		return fmt.Sprintf("%d minutes", int(d/time.Minute))
	}
	return d.String()
}

// shortURL is the card's title form: host and path, no scheme or query
// (the card shows the full URL under the title).
func shortURL(u *url.URL, raw string) string {
	if u == nil || u.Host == "" {
		return oneLine(raw, 80)
	}
	return oneLine(u.Host+u.EscapedPath(), 80)
}

// storeFetch stores a web_fetch card in status (pending or failed).
func (s *Service) storeFetch(ctx context.Context, r *run, title string, p fetchParams, status, errText string) (*avenv1.AssistantAction, error) {
	b, err := json.Marshal(p)
	if err != nil {
		return nil, err
	}
	st := avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_PENDING
	if status == "failed" {
		st = avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_FAILED
	}
	a := &avenv1.AssistantAction{
		Id: ids.New("act"), ThreadId: r.threadID, Seq: r.seq, Tool: "web_fetch", ParamsJson: string(b),
		Status: st, Title: oneLine(title, maxTitleChars), Error: errText, CreatedAtUnixMs: s.now(),
	}
	if _, err := s.db.ExecContext(ctx, `INSERT INTO assistant_actions(id, thread_id, seq, tool, params_json, status, result_json, machine, machine_name, title, error, created)
		VALUES(?, ?, ?, ?, ?, ?, '', '', '', ?, ?, ?)`,
		a.Id, a.ThreadId, a.Seq, a.Tool, a.ParamsJson, status, a.Title, a.Error, a.CreatedAtUnixMs); err != nil {
		return nil, err
	}
	s.publishAction(a)
	return a, nil
}

// fetchAnswer is what became of a web_fetch card.
type fetchAnswer struct {
	allow bool
	// note replaces the default denial message.
	note string
}

func (s *Service) waitFetch(id string) chan fetchAnswer {
	ch := make(chan fetchAnswer, 1)
	s.mu.Lock()
	if s.fetches == nil {
		s.fetches = map[string]chan fetchAnswer{}
	}
	s.fetches[id] = ch
	s.mu.Unlock()
	return ch
}

func (s *Service) forgetFetch(id string) {
	s.mu.Lock()
	delete(s.fetches, id)
	s.mu.Unlock()
}

func (s *Service) fetchWaiter(id string) chan fetchAnswer {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.fetches[id]
}

// expireFetch dismisses a card nobody answered. When a click got there
// first, its answer wins.
func (s *Service) expireFetch(id, note string, ch chan fetchAnswer) fetchAnswer {
	ctx := context.Background()
	ok, err := s.claim(ctx, id, "dismissed")
	if err == nil && !ok {
		return <-ch // the click claimed it and sends its answer
	}
	_, _ = s.db.ExecContext(ctx, `UPDATE assistant_actions SET error = ? WHERE id = ?`, note, id)
	if a, err := s.action(ctx, id); err == nil {
		s.publishAction(a)
	}
	return fetchAnswer{note: note}
}

// resolveFetch answers a web_fetch card: allow (with always, the host is
// added to the allowed list) or deny. A card whose run has ended is
// dismissed whatever was clicked: nothing waits to open it.
func (s *Service) resolveFetch(ctx context.Context, a *avenv1.AssistantAction, run, always bool) (*avenv1.AssistantAction, error) {
	ch := s.fetchWaiter(a.Id)
	if ch == nil {
		ok, err := s.claim(ctx, a.Id, "dismissed")
		if err != nil {
			return nil, err
		}
		if ok {
			_, _ = s.db.ExecContext(ctx, `UPDATE assistant_actions SET error = ? WHERE id = ?`, "The reply that asked for this has ended; nothing was opened.", a.Id)
		}
		return s.republish(ctx, a.Id, ok)
	}
	status := "dismissed"
	if run {
		status = "done"
	}
	ok, err := s.claim(ctx, a.Id, status)
	if err != nil || !ok {
		if err != nil {
			return nil, err
		}
		return s.action(ctx, a.Id)
	}
	var p fetchParams
	_ = unmarshalParams(a, &p)
	answer := fetchAnswer{allow: run}
	if run {
		res := map[string]any{"summary": "Allowed"}
		if always && p.Host != "" {
			if err := s.allowHost(ctx, p.Host); err != nil {
				res["summary"] = "Allowed once; could not save " + p.Host + ": " + err.Error()
			} else {
				res["summary"] = "Allowed. " + p.Host + " opens without asking from now on"
				res["always"] = true
			}
		}
		b, _ := json.Marshal(res)
		_, _ = s.db.ExecContext(ctx, `UPDATE assistant_actions SET result_json = ? WHERE id = ?`, string(b), a.Id)
	}
	ch <- answer
	return s.republish(ctx, a.Id, true)
}

func (s *Service) republish(ctx context.Context, id string, changed bool) (*avenv1.AssistantAction, error) {
	a, err := s.action(ctx, id)
	if err != nil {
		return nil, err
	}
	if changed {
		s.publishAction(a)
	}
	return a, nil
}

// allowHost adds host to the allowed list.
func (s *Service) allowHost(ctx context.Context, host string) error {
	st, err := s.Settings(ctx)
	if err != nil {
		return err
	}
	for _, h := range st.GetFetchAllowedHosts() {
		if h == host {
			return nil
		}
	}
	_, err = s.SetSettings(ctx, &avenv1.SetAssistantSettingsRequest{
		Cli: st.GetCli(), Model: st.GetModel(),
		FetchAllowedHosts: &avenv1.AssistantHostList{Hosts: append(st.GetFetchAllowedHosts(), host)},
	})
	return err
}

// ---- the URL guard ----

// hostRE is a DNS host name: labels of letters, digits and hyphens.
var hostRE = regexp.MustCompile(`^(?i)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$`)

// normalHost lower-cases a host name for the allowed list.
func normalHost(h string) (string, bool) {
	h = strings.TrimSuffix(strings.ToLower(strings.TrimSpace(h)), ".")
	if h == "" || len(h) > 253 || !hostRE.MatchString(h) {
		return "", false
	}
	return h, true
}

// lookupHost resolves a host name for the private address check; tests
// replace it.
func (s *Service) lookupHost(ctx context.Context, host string) ([]netip.Addr, error) {
	if s.opts.LookupHost != nil {
		return s.opts.LookupHost(ctx, host)
	}
	ctx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	return net.DefaultResolver.LookupNetIP(ctx, "ip", host)
}

// privatePrefixes are addresses a fetch must not reach: loopback, private,
// link-local, CGNAT (Tailscale's 100.64/10), unique local, unspecified.
var privatePrefixes = func() []netip.Prefix {
	var out []netip.Prefix
	for _, p := range []string{
		"0.0.0.0/8", "127.0.0.0/8", "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16",
		"169.254.0.0/16", "100.64.0.0/10",
		"::/128", "::1/128", "fc00::/7", "fe80::/10",
	} {
		out = append(out, netip.MustParsePrefix(p))
	}
	return out
}()

func privateAddr(a netip.Addr) bool {
	a = a.Unmap()
	for _, p := range privatePrefixes {
		if p.Contains(a) {
			return true
		}
	}
	return a.IsMulticast()
}

// privateSuffixes are names that only mean something on a local network
// or a tailnet.
var privateSuffixes = []string{".local", ".localhost", ".internal", ".lan", ".home.arpa", ".ts.net"}

// numericHostRE is a host written as one number (http://2130706433/ or
// 0x7f000001), which some resolvers read as an IPv4 address.
var numericHostRE = regexp.MustCompile(`^(?i)(0x[0-9a-f]+|[0-9]+)(\.(0x[0-9a-f]+|[0-9]+))*$`)

// checkFetchURL parses raw and returns why it is blocked ("" when it may
// be asked about).
func checkFetchURL(ctx context.Context, raw string, lookup func(context.Context, string) ([]netip.Addr, error)) (*url.URL, string) {
	u, err := url.Parse(strings.TrimSpace(raw))
	if err != nil || u.Scheme == "" {
		return nil, "it is not a web address"
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return u, "only http and https pages can be opened"
	}
	if u.Host == "" {
		return u, "it is not a web address"
	}
	if u.User != nil {
		return u, "it has a user name or password in it"
	}
	host := strings.TrimSuffix(strings.ToLower(u.Hostname()), ".")
	if a, err := netip.ParseAddr(host); err == nil {
		if privateAddr(a) {
			return u, "it points at a private or local address (" + host + ")"
		}
	} else {
		if numericHostRE.MatchString(host) {
			return u, "its host is a number (" + host + ")"
		}
		if host == "localhost" {
			return u, "it points at this computer (localhost)"
		}
		for _, suf := range privateSuffixes {
			if strings.HasSuffix(host, suf) {
				return u, "it points at a local or tailnet name (" + host + ")"
			}
		}
	}
	if tok := opaqueToken(u); tok != "" {
		return u, "it carries a long opaque string (" + clipToken(tok) + "), which could be data sent out"
	}
	if _, err := netip.ParseAddr(host); err != nil && lookup != nil {
		addrs, err := lookup(ctx, host)
		if err == nil {
			for _, a := range addrs {
				if privateAddr(a) {
					return u, "its host " + host + " resolves to a private or local address (" + a.String() + ")"
				}
			}
		}
		// A name that does not resolve fails in the CLI; nothing to block.
	}
	return u, ""
}

func clipToken(t string) string {
	if len(t) > 16 {
		return t[:12] + "…"
	}
	return t
}

// minTokenChars is the shortest run that counts as an opaque token.
const minTokenChars = 24

// tokenRunRE finds runs of base64, base64url and hex characters.
var tokenRunRE = regexp.MustCompile(`[A-Za-z0-9+/=_-]{24,}`)

// gitHashRE is a whole path segment that is a git commit hash (SHA-1 or
// SHA-256): common in links to code, so not treated as a token.
var gitHashRE = regexp.MustCompile(`^([0-9a-f]{40}|[0-9a-f]{64})$`)

// opaqueToken returns the first long opaque string in the URL's host
// labels, path segments or query (keys and values), or "".
func opaqueToken(u *url.URL) string {
	var parts []string
	parts = append(parts, strings.Split(u.Hostname(), ".")...)
	for _, seg := range strings.Split(u.EscapedPath(), "/") {
		if dec, err := url.PathUnescape(seg); err == nil {
			seg = dec
		}
		if gitHashRE.MatchString(seg) {
			continue
		}
		parts = append(parts, seg)
	}
	if u.RawQuery != "" {
		q, err := url.ParseQuery(u.RawQuery)
		if err != nil {
			parts = append(parts, u.RawQuery)
		}
		for k, vs := range q {
			parts = append(parts, k)
			parts = append(parts, vs...)
		}
	}
	for _, p := range parts {
		for _, run := range tokenRunRE.FindAllString(p, -1) {
			if looksOpaque(run) {
				return run
			}
		}
	}
	return ""
}

// looksOpaque tells encoded data from words: a run of hex digits (with or
// without dashes, as in a UUID), or a run whose characters switch between
// letters and digits or between cases often, as random base64 does. Slugs
// ("how-to-configure-nginx") and camelCase names switch rarely.
func looksOpaque(s string) bool {
	if len(s) < minTokenChars {
		return false
	}
	hex := strings.Trim(s, "-")
	if isHexDashed(hex) && strings.ContainsAny(hex, "0123456789") {
		return true
	}
	switches, n := 0, 0
	prev := byte(0)
	for i := 0; i < len(s); i++ {
		c := class(s[i])
		if c == 0 {
			prev = 0
			continue
		}
		n++
		if prev != 0 && c != prev {
			switches++
		}
		prev = c
	}
	return n >= minTokenChars && switches*10 >= n*3
}

func isHexDashed(s string) bool {
	digits := 0
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= '0' && c <= '9', c >= 'a' && c <= 'f', c >= 'A' && c <= 'F':
			digits++
		case c == '-':
		default:
			return false
		}
	}
	return digits >= minTokenChars
}

// class is a character's kind for looksOpaque: 1 digit, 2 lower, 3 upper,
// 0 a separator.
func class(c byte) byte {
	switch {
	case c >= '0' && c <= '9':
		return 1
	case c >= 'a' && c <= 'z':
		return 2
	case c >= 'A' && c <= 'Z':
		return 3
	}
	return 0
}

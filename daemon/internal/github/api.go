package github

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

const defaultAPIURL = "https://api.github.com"

// APIError is a GitHub API failure: HTTP status plus GitHub's message.
type APIError struct {
	Status  int
	Message string
}

func (e *APIError) Error() string {
	if e.Status == 0 {
		return "GitHub API: " + e.Message
	}
	return fmt.Sprintf("GitHub API: %d %s: %s", e.Status, http.StatusText(e.Status), e.Message)
}

// rateLimitError means GitHub refused for rate limiting; retry after until.
type rateLimitError struct {
	until time.Time
}

func (e *rateLimitError) Error() string {
	return "GitHub rate limit reached; retrying at " + e.until.Local().Format("15:04:05")
}

// client talks to the GitHub REST and GraphQL APIs. It remembers when
// GitHub asked it to back off and refuses requests until then. The backoff
// is shared by every account: simpler, and a limit hit is rare.
type client struct {
	base string
	http *http.Client
	now  func() time.Time

	mu           sync.Mutex
	blockedUntil time.Time
}

func newClient(base string, now func() time.Time) *client {
	if base == "" {
		base = defaultAPIURL
	}
	return &client{base: strings.TrimRight(base, "/"), http: &http.Client{Timeout: 60 * time.Second}, now: now}
}

// backoff returns the time until which requests are refused (zero if none).
func (c *client) backoff() time.Time {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.now().Before(c.blockedUntil) {
		return c.blockedUntil
	}
	return time.Time{}
}

func (c *client) block(until time.Time) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if until.After(c.blockedUntil) {
		c.blockedUntil = until
	}
}

// do sends a request and returns the response for a 2xx status. Other
// statuses become *APIError or *rateLimitError, and the body is closed.
func (c *client) do(ctx context.Context, token, method, path string, body any) (*http.Response, error) {
	if until := c.backoff(); !until.IsZero() {
		return nil, &rateLimitError{until: until}
	}
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return nil, err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, rd)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 300 {
		// Out of quota after this request: wait for the window to reset.
		if resp.Header.Get("X-Ratelimit-Remaining") == "0" {
			c.block(c.resetTime(resp.Header))
		}
		return resp, nil
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	msg := errorMessage(data)
	if c.isRateLimit(resp, msg) {
		until := c.resetTime(resp.Header)
		c.block(until)
		return nil, &rateLimitError{until: until}
	}
	return nil, &APIError{Status: resp.StatusCode, Message: msg}
}

// isRateLimit recognises primary and secondary rate limit responses.
func (c *client) isRateLimit(resp *http.Response, msg string) bool {
	if resp.StatusCode == http.StatusTooManyRequests {
		return true
	}
	if resp.StatusCode != http.StatusForbidden {
		return false
	}
	return resp.Header.Get("X-Ratelimit-Remaining") == "0" ||
		resp.Header.Get("Retry-After") != "" ||
		strings.Contains(strings.ToLower(msg), "rate limit")
}

// resetTime reads when to retry: Retry-After, else X-RateLimit-Reset, else
// one minute (GitHub's advice for secondary limits without headers).
func (c *client) resetTime(h http.Header) time.Time {
	now := c.now()
	if s, err := strconv.Atoi(h.Get("Retry-After")); err == nil && s >= 0 {
		return now.Add(time.Duration(s) * time.Second)
	}
	if s, err := strconv.ParseInt(h.Get("X-Ratelimit-Reset"), 10, 64); err == nil {
		if t := time.Unix(s, 0); t.After(now) {
			return t
		}
	}
	return now.Add(time.Minute)
}

var xmlMessage = regexp.MustCompile(`<Message>([^<\n]*)`)

func errorMessage(body []byte) string {
	var e struct {
		Message string `json:"message"`
		Errors  []struct {
			Message string `json:"message"`
			Code    string `json:"code"`
			Field   string `json:"field"`
		} `json:"errors"`
	}
	if json.Unmarshal(body, &e) != nil || e.Message == "" {
		// Log downloads redirect to blob storage, which answers in XML.
		if m := xmlMessage.FindSubmatch(body); m != nil {
			return strings.TrimSpace(string(m[1]))
		}
		s := strings.TrimSpace(string(body))
		if len(s) > 200 {
			s = s[:200]
		}
		return s
	}
	var details []string
	for _, d := range e.Errors {
		switch {
		case d.Message != "":
			details = append(details, d.Message)
		case d.Code != "":
			details = append(details, strings.TrimSpace(d.Field+" "+d.Code))
		}
	}
	if len(details) > 0 {
		return e.Message + " (" + strings.Join(details, "; ") + ")"
	}
	return e.Message
}

// rest sends a JSON request and decodes the response into out (if non-nil).
func (c *client) rest(ctx context.Context, token, method, path string, body, out any) error {
	resp, err := c.do(ctx, token, method, path, body)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if out == nil {
		return nil
	}
	if err := json.NewDecoder(resp.Body).Decode(out); err != nil {
		return fmt.Errorf("GitHub API: decoding %s %s: %w", method, path, err)
	}
	return nil
}

// graphql runs query and decodes its data into out. Any GraphQL error
// fails the call; RATE_LIMITED becomes a *rateLimitError.
func (c *client) graphql(ctx context.Context, token, query string, vars map[string]any, out any) error {
	resp, err := c.do(ctx, token, http.MethodPost, "/graphql", map[string]any{"query": query, "variables": vars})
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	var r struct {
		Data   json.RawMessage `json:"data"`
		Errors []struct {
			Type    string `json:"type"`
			Message string `json:"message"`
		} `json:"errors"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&r); err != nil {
		return fmt.Errorf("GitHub API: decoding GraphQL response: %w", err)
	}
	if len(r.Errors) > 0 {
		var msgs []string
		for _, e := range r.Errors {
			if e.Type == "RATE_LIMITED" {
				until := c.resetTime(resp.Header)
				c.block(until)
				return &rateLimitError{until: until}
			}
			msgs = append(msgs, e.Message)
		}
		return &APIError{Status: resp.StatusCode, Message: strings.Join(msgs, "; ")}
	}
	if len(r.Data) == 0 || string(r.Data) == "null" {
		return &APIError{Status: resp.StatusCode, Message: "empty GraphQL response"}
	}
	return json.Unmarshal(r.Data, out)
}

func isRateLimit(err error) bool {
	var rl *rateLimitError
	return errors.As(err, &rl)
}

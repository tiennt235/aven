// Package coder talks to a Coder deployment for the M4 Coder provider:
// its public REST API over net/http for the user, workspaces and builds,
// and the user's own `coder` CLI as an SSH transport
// (`coder ssh --stdio`). It deliberately does not import Coder's Go
// module, which is AGPL-3.0; Aven is Apache-2.0.
//
// Credentials are the coder CLI's (`coder login`) or CODER_URL and
// CODER_SESSION_TOKEN. The token comes from the env, the CLI's `session`
// file, or, when the CLI keeps it in the OS keyring (the default on macOS
// and Windows since v2.29), `coder login token`. They are read when needed
// and never stored or logged.
package coder

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// ErrNotLoggedIn means no deployment URL or session token was found.
var ErrNotLoggedIn = errors.New("not logged in to Coder; run `coder login <deployment url>` (or set CODER_URL and CODER_SESSION_TOKEN)")

// Credentials for one deployment.
type Credentials struct {
	URL   *url.URL
	token string
}

// ConfigDir is the coder CLI's config directory: CODER_CONFIG_DIR, else
// <user config dir>/coderv2 (~/.config/coderv2 on Linux,
// ~/Library/Application Support/coderv2 on macOS).
func ConfigDir() (string, error) {
	if d := os.Getenv("CODER_CONFIG_DIR"); d != "" {
		return d, nil
	}
	d, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(d, "coderv2"), nil
}

// cliTokenTimeout bounds `coder login token`.
const cliTokenTimeout = 5 * time.Second

// runCLIToken prints the coder CLI's session token for deploymentURL. The
// keyring entry is keyed by deployment URL, and with only a url file the
// CLI does not know it ("nil server URL"), so it gets CODER_URL in its env
// (works whether or not --url is a global flag). A package var so tests
// can fake it. Its output may hold the token: callers must never log it or
// put it in an error.
var runCLIToken = func(ctx context.Context, deploymentURL string) ([]byte, error) {
	bin, err := exec.LookPath("coder")
	if err != nil {
		return nil, ErrNoCLI
	}
	cmd := exec.CommandContext(ctx, bin, "login", "token")
	cmd.Env = append(os.Environ(), "CODER_URL="+deploymentURL)
	return cmd.Output()
}

// cliToken asks the coder CLI for its token for deploymentURL, "" on any
// failure.
func cliToken(deploymentURL string) string {
	ctx, cancel := context.WithTimeout(context.Background(), cliTokenTimeout)
	defer cancel()
	out, err := runCLIToken(ctx, deploymentURL)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

// LoadCredentials reads CODER_URL / CODER_SESSION_TOKEN, falling back to
// the files `url` and `session` in ConfigDir for whichever is unset, then
// for the token to `coder login token` (keyring storage).
func LoadCredentials() (*Credentials, error) {
	rawURL, token := os.Getenv("CODER_URL"), os.Getenv("CODER_SESSION_TOKEN")
	if rawURL == "" || token == "" {
		dir, err := ConfigDir()
		if err != nil {
			return nil, err
		}
		if rawURL == "" {
			rawURL = readTrim(filepath.Join(dir, "url"))
		}
		if token == "" {
			token = readTrim(filepath.Join(dir, "session"))
		}
	}
	if rawURL == "" {
		return nil, ErrNotLoggedIn
	}
	if token == "" {
		token = cliToken(rawURL)
	}
	if rawURL == "" || token == "" {
		return nil, ErrNotLoggedIn
	}
	u, err := url.Parse(rawURL)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("bad Coder deployment URL %q", rawURL)
	}
	return &Credentials{URL: u, token: token}, nil
}

func readTrim(path string) string {
	b, err := os.ReadFile(path)
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(b))
}

// SameDeployment reports whether raw names the credentials' deployment.
// Empty matches.
func (c *Credentials) SameDeployment(raw string) bool {
	if raw == "" {
		return true
	}
	u, err := url.Parse(raw)
	return err == nil && strings.EqualFold(u.Scheme, c.URL.Scheme) && strings.EqualFold(u.Host, c.URL.Host)
}

// Client calls the REST API.
type Client struct {
	creds *Credentials
	http  *http.Client
}

func NewClient(creds *Credentials) *Client {
	return &Client{creds: creds, http: &http.Client{Timeout: 30 * time.Second}}
}

// SameDeployment: see Credentials.SameDeployment.
func (c *Client) SameDeployment(raw string) bool { return c.creds.SameDeployment(raw) }

// URL is the deployment URL.
func (c *Client) URL() string { return c.creds.URL.String() }

// APIError is a non-2xx answer.
type APIError struct {
	Status  int
	Message string
}

func (e *APIError) Error() string {
	return fmt.Sprintf("coder API: %s (HTTP %d)", e.Message, e.Status)
}

func (c *Client) do(ctx context.Context, method, path string, query url.Values, body, out any) error {
	u := c.creds.URL.JoinPath(path)
	u.RawQuery = query.Encode()
	var rd io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			return err
		}
		rd = bytes.NewReader(b)
	}
	req, err := http.NewRequestWithContext(ctx, method, u.String(), rd)
	if err != nil {
		return err
	}
	req.Header.Set("Coder-Session-Token", c.creds.token)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		// net/http errors name the URL, never headers, so the token
		// stays out of messages.
		return err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if err != nil {
		return err
	}
	if resp.StatusCode/100 != 2 {
		var e struct{ Message, Detail string }
		_ = json.Unmarshal(data, &e)
		msg := e.Message
		if msg == "" {
			msg = http.StatusText(resp.StatusCode)
		}
		if e.Detail != "" {
			msg += ": " + e.Detail
		}
		return &APIError{Status: resp.StatusCode, Message: msg}
	}
	if out == nil {
		return nil
	}
	return json.Unmarshal(data, out)
}

// User is the logged-in user.
type User struct {
	ID       string `json:"id"`
	Username string `json:"username"`
}

func (c *Client) Me(ctx context.Context) (*User, error) {
	u := &User{}
	return u, c.do(ctx, http.MethodGet, "/api/v2/users/me", nil, nil, u)
}

// Workspace is the part of Coder's workspace JSON Aven uses.
type Workspace struct {
	ID           string `json:"id"`
	OwnerName    string `json:"owner_name"`
	Name         string `json:"name"`
	TemplateName string `json:"template_name"`
	LatestBuild  struct {
		Status     string `json:"status"`
		Transition string `json:"transition"`
		Resources  []struct {
			Agents []struct {
				Name string `json:"name"`
			} `json:"agents"`
		} `json:"resources"`
	} `json:"latest_build"`
}

// Status maps the latest build's status.
func (w *Workspace) Status() avenv1.CoderWorkspaceStatus {
	switch w.LatestBuild.Status {
	case "starting":
		return avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_STARTING
	case "running":
		return avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_RUNNING
	case "stopping":
		return avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_STOPPING
	case "stopped":
		return avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_STOPPED
	case "failed":
		return avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_FAILED
	default:
		return avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_OTHER
	}
}

// Agents lists the workspace's agent names.
func (w *Workspace) Agents() []string {
	var out []string
	for _, r := range w.LatestBuild.Resources {
		for _, a := range r.Agents {
			out = append(out, a.Name)
		}
	}
	return out
}

// Proto converts w (machineID left empty).
func (w *Workspace) Proto() *avenv1.CoderWorkspace {
	return &avenv1.CoderWorkspace{Id: w.ID, Owner: w.OwnerName, Name: w.Name, Template: w.TemplateName, Status: w.Status(), Agents: w.Agents()}
}

// Workspaces lists the caller's own workspaces.
func (c *Client) Workspaces(ctx context.Context) ([]*Workspace, error) {
	var out struct {
		Workspaces []*Workspace `json:"workspaces"`
	}
	err := c.do(ctx, http.MethodGet, "/api/v2/workspaces", url.Values{"q": {"owner:me"}}, nil, &out)
	return out.Workspaces, err
}

// Workspace looks one up by "owner/name" or "name" (the caller's own).
func (c *Client) Workspace(ctx context.Context, ref string) (*Workspace, error) {
	owner, name := SplitRef(ref)
	if name == "" {
		return nil, fmt.Errorf("workspace name is empty")
	}
	w := &Workspace{}
	err := c.do(ctx, http.MethodGet, "/api/v2/users/"+url.PathEscape(owner)+"/workspace/"+url.PathEscape(name), nil, nil, w)
	return w, err
}

// SplitRef splits "owner/name"; a bare name belongs to "me".
func SplitRef(ref string) (owner, name string) {
	ref = strings.TrimSpace(ref)
	if i := strings.Index(ref, "/"); i >= 0 {
		return ref[:i], ref[i+1:]
	}
	return "me", ref
}

// Build starts a "start" or "stop" transition.
func (c *Client) Build(ctx context.Context, workspaceID, transition string) error {
	return c.do(ctx, http.MethodPost, "/api/v2/workspaces/"+url.PathEscape(workspaceID)+"/builds", nil,
		map[string]string{"transition": transition}, nil)
}

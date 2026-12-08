package coder

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// fakeCLIToken replaces runCLIToken for one test.
func fakeCLIToken(t *testing.T, f func(context.Context, string) ([]byte, error)) {
	old := runCLIToken
	runCLIToken = f
	t.Cleanup(func() { runCLIToken = old })
}

func TestLoadCredentials(t *testing.T) {
	fakeCLIToken(t, func(context.Context, string) ([]byte, error) { return nil, ErrNoCLI })
	dir := t.TempDir()
	t.Setenv("CODER_CONFIG_DIR", dir)
	t.Setenv("CODER_URL", "")
	t.Setenv("CODER_SESSION_TOKEN", "")
	if _, err := LoadCredentials(); !errors.Is(err, ErrNotLoggedIn) {
		t.Fatalf("no login: %v", err)
	}

	os.WriteFile(filepath.Join(dir, "url"), []byte("https://coder.example.com\n"), 0o600)
	os.WriteFile(filepath.Join(dir, "session"), []byte("file-token\n"), 0o600)
	c, err := LoadCredentials()
	if err != nil || c.URL.String() != "https://coder.example.com" || c.token != "file-token" {
		t.Fatalf("from config dir: %+v %v", c, err)
	}

	// The environment wins, per value.
	t.Setenv("CODER_SESSION_TOKEN", "env-token")
	c, _ = LoadCredentials()
	if c.token != "env-token" || c.URL.Host != "coder.example.com" {
		t.Fatalf("env token: %+v", c)
	}
	if !c.SameDeployment("") || !c.SameDeployment("https://CODER.example.com/") || c.SameDeployment("https://other.example.com") {
		t.Fatal("SameDeployment")
	}

	t.Setenv("CODER_URL", "not a url")
	if _, err := LoadCredentials(); err == nil {
		t.Fatal("bad URL accepted")
	}
}

// keyringLogin is a `coder login` that kept the token in the OS keyring:
// the url file exists, the session file does not.
func keyringLogin(t *testing.T) string {
	dir := t.TempDir()
	t.Setenv("CODER_CONFIG_DIR", dir)
	t.Setenv("CODER_URL", "")
	t.Setenv("CODER_SESSION_TOKEN", "")
	os.WriteFile(filepath.Join(dir, "url"), []byte("https://coder.example.com\n"), 0o600)
	return dir
}

func TestLoadCredentialsFileWinsOverCLI(t *testing.T) {
	dir := keyringLogin(t)
	os.WriteFile(filepath.Join(dir, "session"), []byte("file-token\n"), 0o600)
	fakeCLIToken(t, func(context.Context, string) ([]byte, error) {
		t.Error("CLI asked although the session file has a token")
		return []byte("cli-token"), nil
	})
	c, err := LoadCredentials()
	if err != nil || c.token != "file-token" {
		t.Fatalf("%+v %v", c, err)
	}
}

func TestLoadCredentialsKeyringViaCLI(t *testing.T) {
	keyringLogin(t)
	fakeCLIToken(t, func(ctx context.Context, deploymentURL string) ([]byte, error) {
		if _, ok := ctx.Deadline(); !ok {
			t.Error("no timeout on coder login token")
		}
		if deploymentURL != "https://coder.example.com" {
			t.Errorf("deployment URL = %q", deploymentURL)
		}
		return []byte("cli-token\n"), nil
	})
	c, err := LoadCredentials()
	if err != nil || c.token != "cli-token" || c.URL.Host != "coder.example.com" {
		t.Fatalf("%+v %v", c, err)
	}
}

func TestLoadCredentialsCLIFails(t *testing.T) {
	keyringLogin(t)
	fakeCLIToken(t, func(context.Context, string) ([]byte, error) {
		return []byte("secret-token"), errors.New("exit status 1")
	})
	_, err := LoadCredentials()
	if !errors.Is(err, ErrNotLoggedIn) {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), "secret-token") {
		t.Fatal("CLI output in error message")
	}

	// A token without a deployment URL is still not a login.
	t.Setenv("CODER_CONFIG_DIR", t.TempDir())
	fakeCLIToken(t, func(context.Context, string) ([]byte, error) { return []byte("cli-token"), nil })
	if _, err := LoadCredentials(); !errors.Is(err, ErrNotLoggedIn) {
		t.Fatalf("no url: %v", err)
	}
}

func TestLoadCredentialsNoCLIOnPath(t *testing.T) {
	keyringLogin(t)
	t.Setenv("PATH", t.TempDir())
	if _, err := LoadCredentials(); !errors.Is(err, ErrNotLoggedIn) {
		t.Fatalf("err = %v", err)
	}
}

func TestLoadCredentialsRealCLI(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("shell script CLI")
	}
	keyringLogin(t)
	bin := t.TempDir()
	// The keyring entry is keyed by deployment URL: the CLI needs CODER_URL.
	script := "#!/bin/sh\n[ \"$1 $2\" = \"login token\" ] || exit 2\n" +
		"[ \"$CODER_URL\" = https://coder.example.com ] || { echo 'nil server URL' >&2; exit 3; }\n" +
		"echo script-token\n"
	if err := os.WriteFile(filepath.Join(bin, "coder"), []byte(script), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", bin)
	c, err := LoadCredentials()
	if err != nil || c.token != "script-token" {
		t.Fatalf("%+v %v", c, err)
	}
}

func TestConfigDirDefault(t *testing.T) {
	t.Setenv("CODER_CONFIG_DIR", "")
	base, err := os.UserConfigDir()
	if err != nil {
		t.Skip(err)
	}
	if d, _ := ConfigDir(); d != filepath.Join(base, "coderv2") {
		t.Fatalf("ConfigDir = %s", d)
	}
}

func TestRefs(t *testing.T) {
	if o, n := SplitRef("alice/dev"); o != "alice" || n != "dev" {
		t.Fatal(o, n)
	}
	if o, n := SplitRef("dev"); o != "me" || n != "dev" {
		t.Fatal(o, n)
	}
	for _, c := range []struct{ owner, ws, agent, want string }{
		{"alice", "dev", "main", "alice/dev.main"},
		{"me", "dev", "", "dev"},
		{"", "dev", "gpu", "dev.gpu"},
	} {
		if got := SSHTarget(c.owner, c.ws, c.agent); got != c.want {
			t.Errorf("SSHTarget(%q, %q, %q) = %q", c.owner, c.ws, c.agent, got)
		}
	}
	w := &Workspace{}
	for status, want := range map[string]avenv1.CoderWorkspaceStatus{
		"running": avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_RUNNING,
		"stopped": avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_STOPPED,
		"pending": avenv1.CoderWorkspaceStatus_CODER_WORKSPACE_STATUS_OTHER,
	} {
		w.LatestBuild.Status = status
		if w.Status() != want {
			t.Errorf("Status(%s) = %v", status, w.Status())
		}
	}
}

func TestAPIErrorsKeepTokenOut(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Coder-Session-Token") != "secret-token" {
			t.Errorf("token header = %q", r.Header.Get("Coder-Session-Token"))
		}
		w.WriteHeader(http.StatusForbidden)
		w.Write([]byte(`{"message":"Forbidden.","detail":"no access to workspace"}`))
	}))
	defer srv.Close()
	t.Setenv("CODER_URL", srv.URL)
	t.Setenv("CODER_SESSION_TOKEN", "secret-token")
	creds, err := LoadCredentials()
	if err != nil {
		t.Fatal(err)
	}
	_, err = NewClient(creds).Workspace(context.Background(), "bob/dev")
	var ae *APIError
	if !errors.As(err, &ae) || ae.Status != 403 || ae.Message != "Forbidden.: no access to workspace" {
		t.Fatalf("err = %v", err)
	}
	if strings.Contains(err.Error(), "secret-token") {
		t.Fatal("token in error message")
	}
}

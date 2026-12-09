package ghauth

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
)

func fakeGh(t *testing.T, body string) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("fake gh is a shell script")
	}
	dir := t.TempDir()
	if err := os.WriteFile(filepath.Join(dir, "gh"), []byte(body), 0o755); err != nil {
		t.Fatal(err)
	}
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
}

const twoAccounts = `#!/bin/sh
case "$*" in
"auth status --json hosts --hostname github.com") echo '{"hosts":{"github.com":[{"state":"success","active":true,"login":"work"},{"state":"success","active":false,"login":"me"}]}}' ;;
*) exit 1 ;;
esac
`

func TestCredentialArgs(t *testing.T) {
	ctx := context.Background()
	if a := CredentialArgs(ctx, "git@github.com:me/brain.git", true); a != nil {
		t.Fatalf("ssh: %v", a)
	}
	if a := CredentialArgs(ctx, "https://gitlab.com/me/brain.git", true); a != nil {
		t.Fatalf("gitlab: %v", a)
	}
	t.Setenv("GITHUB_TOKEN", "secret-token")
	a := strings.Join(CredentialArgs(ctx, "https://github.com/me/brain.git", false), " ")
	if !strings.Contains(a, `$GITHUB_TOKEN`) || strings.Contains(a, "secret-token") {
		t.Fatalf("env helper: %s", a)
	}
	// gh account matching the owner.
	t.Setenv("GITHUB_TOKEN", "")
	fakeGh(t, twoAccounts)
	a = strings.Join(CredentialArgs(ctx, "https://github.com/Me/brain.git", false), " ")
	if !strings.Contains(a, "gh auth token --hostname github.com --user me") {
		t.Fatalf("gh helper: %s", a)
	}
	if a := CredentialArgs(ctx, "https://github.com/stranger/brain.git", false); a != nil {
		t.Fatalf("unknown owner should use git's own helpers: %v", a)
	}
	// anyAccount: gh's active account.
	a = strings.Join(CredentialArgs(ctx, "https://github.com/stranger/brain.git", true), " ")
	if !strings.Contains(a, "gh auth token --hostname github.com)") || strings.Contains(a, "--user") {
		t.Fatalf("active helper: %s", a)
	}
}

func TestCredentialArgsWithoutGh(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "")
	fakeGh(t, "#!/bin/sh\necho 'not logged in' >&2\nexit 1\n")
	if a := CredentialArgs(context.Background(), "https://github.com/octocat/Hello-World", true); a != nil {
		t.Fatalf("no gh login should use git's own helpers: %v", a)
	}
}

func TestHTTPSOwner(t *testing.T) {
	for in, want := range map[string]string{
		"https://github.com/octocat/Hello-World.git": "octocat",
		"https://GitHub.com/a-b/c":                   "a-b",
		"http://github.com/a/b":                      "",
		"https://example.com/a/b":                    "",
		"https://github.com/a;b/c":                   "",
	} {
		if got := HTTPSOwner(in); got != want {
			t.Errorf("HTTPSOwner(%q) = %q, want %q", in, got, want)
		}
	}
}

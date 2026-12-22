package chat

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const testOrg = "11111111-2222-3333-4444-555555555555"

// catalog is a model catalog as Claude Code 2.1.354 keeps it, cut to the
// fields read: two of each family in the menu's order, opus on version v.
func catalog(fetched time.Time, v string) string {
	return fmt.Sprintf(`{"version":2,"fetchedAt":%d,"staleAt":0,"catalog":{"surface":"cc","config":{"id":"cc","models":[
{"id":"claude-opus-%[2]s","name":"Opus %[3]s","description":"For complex work and everyday tasks","section":"main"},
{"id":"claude-opus-4-8","name":"Opus 4.8","section":"main"},
{"id":"claude-sonnet-5-6","name":"Sonnet 5.6","description":"Most efficient for simpler tasks","section":"main"},
{"id":"claude-fable-5-2","name":"Fable 5.2","section":"main","badge":{"message":"Requires usage credits","variant":"neutral"}},
{"id":"claude-fable-5-1","name":"Fable 5.1","section":"overflow"}],
"provider_alias_targets":{"fable":{"default":"claude-fable-5-2"},"haiku":{"default":"claude-haiku-5-5"},"opus":{"default":"claude-opus-%[2]s","per_provider":{"foundry":"claude-opus-4-8"}},"sonnet":{"default":"claude-sonnet-5-6"}}}}}`,
		fetched.UnixMilli(), strings.ReplaceAll(v, ".", "-"), v)
}

func TestClaudeModels(t *testing.T) {
	now := time.Now()
	const want = "opus=Opus 5.6 sonnet=Sonnet 5.6 fable=Fable 5.2(Requires usage credits)"
	account := `{"oauthAccount":{"organizationUuid":"` + testOrg + `"}}`
	for _, tc := range []struct {
		name    string
		files   map[string]string
		account string
		env     string
		want    string
	}{
		{"the menu's models by alias", map[string]string{testOrg + "-a-cc.json": catalog(now, "5.6")}, account, "", want},
		{"the newest catalog", map[string]string{testOrg + "-a-cc.json": catalog(now.Add(-time.Hour), "5.5"), testOrg + "-b-cc.json": catalog(now, "5.6")}, account, "", want},
		{"another organization's", map[string]string{"9999-a-cc.json": catalog(now, "5.6")}, account, "", ""},
		{"logged out", map[string]string{testOrg + "-a-cc.json": catalog(now, "5.6")}, `{}`, "", ""},
		{"not refreshed for days", map[string]string{testOrg + "-a-cc.json": catalog(now.Add(-8*24*time.Hour), "5.6")}, account, "", ""},
		{"no catalog", nil, account, "", ""},
		{"another shape", map[string]string{testOrg + "-a-cc.json": `{"version":3,"fetchedAt":"today","models":["x"]}`}, account, "", ""},
		{"another provider", map[string]string{testOrg + "-a-cc.json": catalog(now, "5.6")}, account, "CLAUDE_CODE_USE_BEDROCK", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			cache := filepath.Join(dir, "cache", "model-catalog")
			if err := os.MkdirAll(cache, 0o755); err != nil {
				t.Fatal(err)
			}
			for name, body := range tc.files {
				if err := os.WriteFile(filepath.Join(cache, name), []byte(body), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			acct := filepath.Join(dir, ".claude.json")
			if err := os.WriteFile(acct, []byte(tc.account), 0o600); err != nil {
				t.Fatal(err)
			}
			got := func(getenv func(string) string) string {
				var out []string
				for _, m := range claudeModels(dir, acct, getenv, now) {
					s := m.Alias + "=" + m.Name
					if m.Badge != "" {
						s += "(" + m.Badge + ")"
					}
					out = append(out, s)
				}
				return strings.Join(out, " ")
			}
			if g := got(func(k string) string {
				if k == tc.env {
					return "1"
				}
				return ""
			}); g != tc.want {
				t.Errorf("models %q, want %q", g, tc.want)
			}
			// The same setting in Claude Code's settings.json.
			if tc.env != "" {
				if err := os.WriteFile(filepath.Join(dir, "settings.json"), []byte(`{"env":{"`+tc.env+`":"1"}}`), 0o600); err != nil {
					t.Fatal(err)
				}
				if g := got(func(string) string { return "" }); g != tc.want {
					t.Errorf("models with settings.json env %q, want %q", g, tc.want)
				}
			}
		})
	}
}

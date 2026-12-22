package chat

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// The models Claude Code's /model menu offers, for the chat's picker.
// Claude Code (seen on 2.1.354) draws that menu from a catalog it fetches
// for the logged-in account, refreshes about hourly while it is used and
// keeps in <config dir>/cache/model-catalog/<organization>-<hash>-cc.json.
// Aven reads that file: nothing is typed into a terminal, no request is
// made, and a new model shows once the CLI itself knows it.

const (
	// modelsEvery bounds how often the catalog is looked at (watches poll
	// several times a second).
	modelsEvery = 5 * time.Second
	// catalogMaxAge: a catalog the CLI has not refreshed for this long no
	// longer says what its aliases pick now.
	catalogMaxAge = 7 * 24 * time.Hour
	// maxCatalog and maxAccount bound the files read.
	maxCatalog = 4 << 20
	maxAccount = 64 << 20
)

// otherModels are the settings that make Claude Code's aliases pick
// something else than the account's catalog says: another provider or
// gateway, an API key, a pinned model.
var otherModels = []string{
	"CLAUDE_CODE_USE_BEDROCK", "CLAUDE_CODE_USE_VERTEX", "CLAUDE_CODE_USE_FOUNDRY",
	"ANTHROPIC_BASE_URL", "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN",
	"ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL",
	"ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL",
}

// modelCache is the last answer of claudeModels.
type modelCache struct {
	mu     sync.Mutex
	at     time.Time
	models []*avenv1.ChatModel
}

// models are the models kind's picker offers, nil when not known.
func (s *Service) models(kind string) []*avenv1.ChatModel {
	if kind != kindClaude {
		return nil
	}
	c := &s.modelCache
	c.mu.Lock()
	defer c.mu.Unlock()
	if now := time.Now(); c.at.IsZero() || now.Sub(c.at) >= modelsEvery {
		dir, account := s.claudeFiles()
		c.at, c.models = now, claudeModels(dir, account, os.Getenv, now)
	}
	return c.models
}

// claudeFiles are Claude Code's config dir and its global config file:
// under Options.Home when set, else $CLAUDE_CONFIG_DIR, else the home
// folder.
func (s *Service) claudeFiles() (dir, account string) {
	home := s.opts.Home
	if home == "" {
		if d := os.Getenv("CLAUDE_CONFIG_DIR"); d != "" {
			return d, filepath.Join(d, ".claude.json")
		}
		home, _ = os.UserHomeDir()
	}
	return filepath.Join(home, ".claude"), filepath.Join(home, ".claude.json")
}

type modelCatalog struct {
	FetchedAt int64 `json:"fetchedAt"`
	Catalog   struct {
		Config struct {
			Models []struct {
				ID          string `json:"id"`
				Name        string `json:"name"`
				Description string `json:"description"`
				Badge       struct {
					Message string `json:"message"`
				} `json:"badge"`
			} `json:"models"`
			// What each alias of /model picks: "opus" → "claude-opus-5-6".
			Aliases map[string]struct {
				Default string `json:"default"`
			} `json:"provider_alias_targets"`
		} `json:"config"`
	} `json:"catalog"`
}

// claudeModels reads the catalog Claude Code keeps in dir for the account
// logged in now: one model per alias, in the menu's order. Nil when there
// is none, it is old, or the settings make the aliases pick other models.
func claudeModels(dir, account string, getenv func(string) string, now time.Time) []*avenv1.ChatModel {
	var settings struct {
		Env map[string]string `json:"env"`
	}
	_ = readJSON(filepath.Join(dir, "settings.json"), maxCatalog, &settings)
	for _, k := range otherModels {
		if getenv(k) != "" || settings.Env[k] != "" {
			return nil
		}
	}
	files, _ := filepath.Glob(filepath.Join(dir, "cache", "model-catalog", "*-cc.json"))
	if len(files) == 0 {
		return nil
	}
	var acct struct {
		OAuthAccount struct {
			OrganizationUUID string `json:"organizationUuid"`
		} `json:"oauthAccount"`
	}
	if !readJSON(account, maxAccount, &acct) || acct.OAuthAccount.OrganizationUUID == "" {
		return nil
	}
	var newest modelCatalog
	for _, f := range files {
		if !strings.HasPrefix(filepath.Base(f), acct.OAuthAccount.OrganizationUUID+"-") {
			continue
		}
		var c modelCatalog
		if readJSON(f, maxCatalog, &c) && c.FetchedAt > newest.FetchedAt {
			newest = c
		}
	}
	if now.Sub(time.UnixMilli(newest.FetchedAt)) > catalogMaxAge {
		return nil
	}
	cfg := newest.Catalog.Config
	aliasOf := map[string]string{}
	for alias, t := range cfg.Aliases {
		if modelRE.MatchString(alias) {
			aliasOf[t.Default] = alias
		}
	}
	var out []*avenv1.ChatModel
	for _, m := range cfg.Models {
		if alias := aliasOf[m.ID]; alias != "" && m.Name != "" {
			out = append(out, &avenv1.ChatModel{Alias: alias, Id: m.ID, Name: m.Name, Description: m.Description, Badge: m.Badge.Message})
			delete(aliasOf, m.ID)
		}
	}
	return out
}

// readJSON decodes the file at path into v; false when it cannot be read,
// is over max bytes or is not JSON of that shape.
func readJSON(path string, max int64, v any) bool {
	fi, err := os.Stat(path)
	if err != nil || fi.Size() > max {
		return false
	}
	b, err := os.ReadFile(path)
	return err == nil && json.Unmarshal(b, v) == nil
}

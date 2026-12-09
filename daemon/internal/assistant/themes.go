package assistant

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Themes live in the UI, per device (packages/ui/src/theme): the daemon
// keeps no theme state. The client sends its current theme with each
// message (AssistantContext.theme_json); get_theme returns it with the
// token list, and apply_theme / create_theme only carry the proposed
// change through a card. Run marks the action done and the client that
// clicked saves and applies it; nothing here touches a theme.

// themeTokens are the semantic tokens of packages/ui/src/theme/tokens.ts,
// in order (themes_test.go checks them against theme.schema.json).
var themeTokens = []struct{ name, role string }{
	{"background", "page behind panels"},
	{"surface", "shelves: sidebar, tab strips, bars"},
	{"surface-elevated", "panels, menus, inputs, the active row"},
	{"surface-hover", "hover fill of rows and icon buttons"},
	{"foreground", "primary text (4.5:1 on the three layers)"},
	{"muted-foreground", "secondary text (4.5:1)"},
	{"subtle-foreground", "placeholders, tertiary text (4.5:1)"},
	{"border", "dividers and panel edges"},
	{"border-strong", "hovered panels, scrollbars"},
	{"control-border", "edges of inputs and selects (3:1)"},
	{"aven-accent", "primary buttons, selection, focus, links (4.5:1 as text)"},
	{"aven-accent-hover", "hover of primary buttons"},
	{"on-accent", "text on the accent (4.5:1)"},
	{"success", "running agents, connected machines, passing checks"},
	{"warning", "waiting agents (needs you), pending checks"},
	{"danger", "errors, failed checks, destructive buttons"},
	{"on-danger", "text on danger"},
	{"info", "completed agents"},
	{"on-attention", "text on the warning fill"},
	{"attention-bg", "tint of rows that need the user"},
	{"merged", "merged pull requests"},
	{"term-bg", "terminal background"},
	{"term-fg", "terminal text"},
	{"term-cursor", "terminal cursor"},
	{"term-selection", "terminal selection (may be translucent: #rrggbbaa or rgba())"},
}

var themeAnsi = []string{"black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
	"brightBlack", "brightRed", "brightGreen", "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite"}

const themeFormat = `A theme is JSON: {"name": "Dusk", "mode": "light" | "dark" | "both", "extends": "<optional theme name>", "description": "<optional>", "light": {<tokens>}, "dark": {<tokens>}}. Each scheme the mode names is an object of tokens (#rrggbb; term-selection may be #rrggbbaa or rgba()) plus "ansi": {<the 16 terminal colors>}. Without extends every token is required; with extends, missing tokens come from that theme's matching scheme. Text tokens need 4.5:1 contrast on background, surface and surface-elevated, control-border 3:1; the UI warns below that. Users can also drop such a file into the app's themes folder.`

var (
	hexColor   = regexp.MustCompile(`^#[0-9a-fA-F]{6}$`)
	hexAlpha   = regexp.MustCompile(`^#[0-9a-fA-F]{8}$`)
	rgbaColor  = regexp.MustCompile(`^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(,\s*(0|1|0?\.\d+)\s*)?\)$`)
	tokenNames = func() map[string]bool {
		m := map[string]bool{}
		for _, t := range themeTokens {
			m[t.name] = true
		}
		return m
	}()
	ansiNames = func() map[string]bool {
		m := map[string]bool{}
		for _, a := range themeAnsi {
			m[a] = true
		}
		return m
	}()
)

// clientTheme is what the UI sends in AssistantContext.theme_json.
type clientTheme struct {
	Current json.RawMessage `json:"current"`
	Choice  json.RawMessage `json:"choice"`
	Themes  []struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Mode    string `json:"mode"`
		Builtin bool   `json:"builtin"`
	} `json:"themes"`
}

func (e *toolEnv) clientTheme() (*clientTheme, error) {
	raw := ""
	if e.run != nil {
		raw = e.run.ctxInfo.GetThemeJson()
	}
	if strings.TrimSpace(raw) == "" {
		return nil, nil
	}
	var c clientTheme
	if err := json.Unmarshal([]byte(raw), &c); err != nil {
		return nil, fmt.Errorf("the client's theme is not readable: %w", err)
	}
	return &c, nil
}

// findTheme matches an id or a name, case ignored.
func (c *clientTheme) find(ref string) (id, name string, ok bool) {
	r := strings.ToLower(strings.TrimSpace(ref))
	for _, t := range c.Themes {
		if strings.ToLower(t.ID) == r || strings.ToLower(t.Name) == r {
			return t.ID, t.Name, true
		}
	}
	return "", "", false
}

func (c *clientTheme) names() string {
	n := make([]string, 0, len(c.Themes))
	for _, t := range c.Themes {
		n = append(n, t.Name)
	}
	return strings.Join(n, ", ")
}

func themeTools() []*tool {
	return []*tool{
		{name: "get_theme", description: "The user's current Aven theme on the device they are using (every token of it), the theme choice (mode, accent override), the themes they can pick, the token list with what each token is for, and the theme file format. Read it before apply_theme or create_theme.",
			props: map[string]any{}, run: getTheme},
		{name: "apply_theme", description: "Propose switching the user's theme on this device to an existing theme (get_theme lists them), optionally with a mode and an accent color. Does not act: the user sees a card with a preview and runs or dismisses it.",
			props: map[string]any{
				"theme":  str("Theme name or id from get_theme."),
				"mode":   map[string]any{"type": "string", "enum": []string{"system", "light", "dark"}, "description": "Light or dark, or follow the OS; optional."},
				"accent": str("Accent color override as #rrggbb, or \"none\" to clear it; optional."),
			}, required: []string{"theme"}, run: propose("apply_theme", proposeApplyTheme)},
		{name: "create_theme", description: "Propose a new theme (e.g. \"like Solarized\", \"warmer and lower contrast\"): a full theme file, see get_theme for the format and tokens. Prefer extends with only the tokens you change. Does not act: the user sees a card with a preview and the JSON; Run saves it on this device and applies it.",
			props: map[string]any{
				"theme": map[string]any{"type": "object", "description": "The theme file: name, mode, optional extends and description, and light and/or dark token objects (with ansi)."},
				"apply": map[string]any{"type": "boolean", "description": "Apply it after saving (default true)."},
			}, required: []string{"theme"}, run: propose("create_theme", proposeCreateTheme)},
	}
}

type tokenOut struct {
	Name string `json:"name"`
	Role string `json:"role"`
}

func getTheme(_ context.Context, e *toolEnv, args json.RawMessage) (any, string, error) {
	var none struct{}
	if err := decode(args, &none); err != nil {
		return nil, "", err
	}
	c, err := e.clientTheme()
	if err != nil {
		return nil, "", err
	}
	tokens := make([]tokenOut, len(themeTokens))
	for i, t := range themeTokens {
		tokens[i] = tokenOut{t.name, t.role}
	}
	out := map[string]any{"format": themeFormat, "tokens": tokens, "ansi": themeAnsi}
	if c == nil {
		out["note"] = "This client did not send its theme (an older app). The built-in themes are Aven Green, Graphite, Clay, Harbor, High contrast and Paper."
		return out, "Read the theme format", nil
	}
	out["current"] = c.Current
	out["choice"] = c.Choice
	out["themes"] = c.Themes
	return out, "Read the current theme", nil
}

type applyThemeParams struct {
	ThemeID string `json:"theme_id"`
	Theme   string `json:"theme"`
	Mode    string `json:"mode,omitempty"`
	// Accent is #rrggbb, "none" to clear the override, or empty to keep it.
	Accent string `json:"accent,omitempty"`
}

func proposeApplyTheme(_ context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a struct{ Theme, Mode, Accent string }
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	ref, err := required("theme", a.Theme)
	if err != nil {
		return nil, err
	}
	if a.Mode != "" && a.Mode != "system" && a.Mode != "light" && a.Mode != "dark" {
		return nil, rpc.InvalidArgument("mode is system, light or dark, not %q", a.Mode)
	}
	accent := strings.ToLower(strings.TrimSpace(a.Accent))
	if accent != "" && accent != "none" && !hexColor.MatchString(accent) {
		return nil, rpc.InvalidArgument("accent is a #rrggbb color or \"none\", not %q", a.Accent)
	}
	c, err := e.clientTheme()
	if err != nil {
		return nil, err
	}
	p := applyThemeParams{ThemeID: ref, Theme: ref, Mode: a.Mode, Accent: accent}
	if c != nil {
		id, name, ok := c.find(ref)
		if !ok {
			return nil, rpc.NotFound("no theme %q on this device; it has %s. To make a new one, use create_theme", ref, c.names())
		}
		p.ThemeID, p.Theme = id, name
	}
	title := "Apply theme " + p.Theme
	if p.Mode != "" && p.Mode != "system" {
		title += " (" + p.Mode + ")"
	}
	return &proposal{machine: e.host(), title: title, params: p}, nil
}

type createThemeParams struct {
	Theme map[string]any `json:"theme"`
	Apply bool           `json:"apply"`
}

func proposeCreateTheme(_ context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a struct {
		Theme map[string]any `json:"theme"`
		Apply *bool          `json:"apply"`
	}
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	if a.Theme == nil {
		return nil, rpc.InvalidArgument("theme is required: a theme file object (get_theme has the format)")
	}
	c, err := e.clientTheme()
	if err != nil {
		return nil, err
	}
	if errs := checkThemeFile(a.Theme, c); len(errs) > 0 {
		return nil, rpc.InvalidArgument("the theme is not valid: %s", strings.Join(errs, "; "))
	}
	apply := a.Apply == nil || *a.Apply
	name := strings.TrimSpace(a.Theme["name"].(string))
	a.Theme["name"] = name
	title := "Create theme " + name
	if apply {
		title += " and apply it"
	}
	return &proposal{machine: e.host(), title: title, params: createThemeParams{Theme: a.Theme, Apply: apply}}, nil
}

// checkThemeFile mirrors parseThemeFile and resolveThemeFile of
// packages/ui/src/theme/validate.ts closely enough that a proposal the
// model gets past here also loads in the UI; the UI checks again on Run.
func checkThemeFile(t map[string]any, c *clientTheme) []string {
	var errs []string
	allowed := map[string]bool{"$schema": true, "name": true, "description": true, "mode": true, "extends": true, "light": true, "dark": true}
	keys := make([]string, 0, len(t))
	for k := range t {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if !allowed[k] {
			errs = append(errs, fmt.Sprintf("unknown key %q", k))
		}
	}
	name, _ := t["name"].(string)
	if strings.TrimSpace(name) == "" {
		errs = append(errs, "name is required")
	} else if len([]rune(strings.TrimSpace(name))) > 60 {
		errs = append(errs, "name is at most 60 characters")
	}
	if d, ok := t["description"]; ok {
		if s, ok := d.(string); !ok || len([]rune(s)) > 200 {
			errs = append(errs, "description is text of at most 200 characters")
		}
	}
	mode, _ := t["mode"].(string)
	var schemes []string
	switch mode {
	case "light", "dark":
		schemes = []string{mode}
	case "both":
		schemes = []string{"light", "dark"}
	default:
		errs = append(errs, fmt.Sprintf("mode is light, dark or both, not %v", t["mode"]))
	}
	ext, hasExt := t["extends"].(string)
	if _, set := t["extends"]; set && (!hasExt || strings.TrimSpace(ext) == "") {
		errs = append(errs, "extends is the name or id of another theme")
	}
	if hasExt && c != nil {
		if _, _, ok := c.find(ext); !ok {
			errs = append(errs, fmt.Sprintf("extends: no theme %q; known: %s", ext, c.names()))
		}
	}
	for _, s := range []string{"light", "dark"} {
		v, given := t[s]
		need := false
		for _, x := range schemes {
			need = need || x == s
		}
		if !given {
			if need {
				errs = append(errs, fmt.Sprintf("%s is required for mode %q", s, mode))
			}
			continue
		}
		if !need && len(schemes) > 0 {
			errs = append(errs, fmt.Sprintf("%s is given but mode is %q", s, mode))
		}
		obj, ok := v.(map[string]any)
		if !ok {
			errs = append(errs, s+" is an object of tokens")
			continue
		}
		var missing []string
		for _, tok := range themeTokens {
			if _, ok := obj[tok.name]; !ok {
				missing = append(missing, tok.name)
			}
		}
		if len(missing) > 0 && !hasExt {
			errs = append(errs, fmt.Sprintf("%s is missing %s (or set extends)", s, strings.Join(missing, ", ")))
		}
		tks := make([]string, 0, len(obj))
		for k := range obj {
			tks = append(tks, k)
		}
		sort.Strings(tks)
		for _, k := range tks {
			val := obj[k]
			if k == "ansi" {
				am, ok := val.(map[string]any)
				if !ok {
					errs = append(errs, s+".ansi is an object of the 16 terminal colors")
					continue
				}
				for an, av := range am {
					sv, _ := av.(string)
					switch {
					case !ansiNames[an]:
						errs = append(errs, fmt.Sprintf("%s.ansi.%s is not a terminal color (%s)", s, an, strings.Join(themeAnsi, ", ")))
					case !hexColor.MatchString(sv):
						errs = append(errs, fmt.Sprintf("%s.ansi.%s: %v is not #rrggbb", s, an, av))
					}
				}
				continue
			}
			if !tokenNames[k] {
				errs = append(errs, fmt.Sprintf("%s.%s is not a token", s, k))
				continue
			}
			sv, _ := val.(string)
			ok = hexColor.MatchString(sv) || (k == "term-selection" && (hexAlpha.MatchString(sv) || rgbaColor.MatchString(sv)))
			if !ok {
				errs = append(errs, fmt.Sprintf("%s.%s: %v is not a #rrggbb color", s, k, val))
			}
		}
	}
	sort.Strings(errs)
	return errs
}

// themeResult is a theme action's done result. The client that clicked
// Run applies it (theme state lives in the UI); there is no daemon call.
func themeResult(a *avenv1.AssistantAction) (string, bool, error) {
	var summary string
	switch a.Tool {
	case "apply_theme":
		var p applyThemeParams
		if err := unmarshalParams(a, &p); err != nil {
			return "", true, err
		}
		summary = "Applied theme " + p.Theme
	case "create_theme":
		var p createThemeParams
		if err := unmarshalParams(a, &p); err != nil {
			return "", true, err
		}
		name, _ := p.Theme["name"].(string)
		summary = "Saved theme " + name
		if p.Apply {
			summary += " and applied it"
		}
	default:
		return "", false, nil
	}
	b, err := json.Marshal(map[string]any{"summary": summary, "applied_by": "client", "link": appLink("page", "settings", "")})
	return string(b), true, err
}

package assistant

import (
	"encoding/json"
	"os"
	"reflect"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// The UI's theme.schema.json is the token list's source of truth.
func TestThemeTokensMatchTheUISchema(t *testing.T) {
	b, err := os.ReadFile("../../../packages/ui/src/theme/theme.schema.json")
	if err != nil {
		t.Fatal(err)
	}
	var schema struct {
		Defs struct {
			Variant struct {
				Properties json.RawMessage `json:"properties"`
			} `json:"variant"`
		} `json:"$defs"`
	}
	if err := json.Unmarshal(b, &schema); err != nil {
		t.Fatal(err)
	}
	// Key order matters (the UI and the docs list tokens in it): decode as an ordered list.
	dec := json.NewDecoder(strings.NewReader(string(schema.Defs.Variant.Properties)))
	dec.Token()
	var keys []string
	var ansi []string
	for dec.More() {
		k, _ := dec.Token()
		var v struct {
			Properties json.RawMessage `json:"properties"`
		}
		dec.Decode(&v)
		if k == "ansi" {
			ad := json.NewDecoder(strings.NewReader(string(v.Properties)))
			ad.Token()
			for ad.More() {
				n, _ := ad.Token()
				var skip json.RawMessage
				ad.Decode(&skip)
				ansi = append(ansi, n.(string))
			}
			continue
		}
		keys = append(keys, k.(string))
	}
	var want []string
	for _, tok := range themeTokens {
		want = append(want, tok.name)
	}
	if !reflect.DeepEqual(keys, want) {
		t.Errorf("schema tokens %v\nGo tokens     %v", keys, want)
	}
	if !reflect.DeepEqual(ansi, themeAnsi) {
		t.Errorf("schema ansi %v\nGo ansi     %v", ansi, themeAnsi)
	}
}

const clientThemeJSON = `{"current":{"id":"aven-green","scheme":"dark","name":"Aven Green","mode":"both","dark":{"background":"#111513"}},
"choice":{"themeId":"aven-green","mode":"system","accent":null},
"themes":[{"id":"aven-green","name":"Aven Green","mode":"both","builtin":true},{"id":"clay","name":"Clay","mode":"both","builtin":true},{"id":"user:dusk","name":"Dusk","mode":"dark","builtin":false}]}`

func themeRun(t *testing.T, h *harness, withTheme bool) *run {
	r, _ := h.liveRun(t)
	if withTheme {
		r.ctxInfo = &avenv1.AssistantContext{Page: "settings", ThemeJson: clientThemeJSON}
	}
	return r
}

func TestGetThemeReturnsTheClientsThemeAndTheTokens(t *testing.T) {
	h, _ := newActionHarness(t, t.TempDir(), "")
	text, isErr := h.tool(t, themeRun(t, h, true), "get_theme", `{}`)
	if isErr {
		t.Fatal(text)
	}
	var out struct {
		Format  string            `json:"format"`
		Tokens  []tokenOut        `json:"tokens"`
		Ansi    []string          `json:"ansi"`
		Current map[string]any    `json:"current"`
		Themes  []json.RawMessage `json:"themes"`
	}
	if err := json.Unmarshal([]byte(text), &out); err != nil {
		t.Fatal(err)
	}
	if out.Current["name"] != "Aven Green" || len(out.Themes) != 3 || len(out.Tokens) != len(themeTokens) || len(out.Ansi) != 16 || !strings.Contains(out.Format, `"extends"`) {
		t.Errorf("get_theme: %s", text)
	}
	if out.Tokens[10] != (tokenOut{"aven-accent", "primary buttons, selection, focus, links (4.5:1 as text)"}) {
		t.Errorf("token 10: %+v", out.Tokens[10])
	}

	// An older client sends no theme: the format and tokens still come back.
	text, _ = h.tool(t, themeRun(t, h, false), "get_theme", `{}`)
	if !strings.Contains(text, "did not send its theme") || !strings.Contains(text, `"term-bg"`) {
		t.Errorf("no theme: %s", text)
	}
}

func TestThemeActionsProposeAndRunWithoutADaemonCall(t *testing.T) {
	h, rec := newActionHarness(t, t.TempDir(), "")
	r := themeRun(t, h, true)

	apply := h.propose(t, r, "apply_theme", `{"theme":"clay","mode":"light","accent":"#C0FFEE"}`)
	if apply.Title != "Apply theme Clay (light)" {
		t.Errorf("apply title %q", apply.Title)
	}
	a, _ := h.s.action(t.Context(), apply.ActionID)
	if a.ParamsJson != `{"theme_id":"clay","theme":"Clay","mode":"light","accent":"#c0ffee"}` || a.MachineId != "" {
		t.Errorf("apply stored %s on %q", a.ParamsJson, a.MachineId)
	}

	create := h.propose(t, r, "create_theme", `{"theme":{"name":" Solarized ","mode":"dark","extends":"Dusk","dark":{"background":"#002b36","term-selection":"rgba(7, 54, 66, 0.6)","ansi":{"red":"#dc322f"}}}}`)
	if create.Title != "Create theme Solarized and apply it" {
		t.Errorf("create title %q", create.Title)
	}
	c, _ := h.s.action(t.Context(), create.ActionID)
	if !strings.Contains(c.ParamsJson, `"name":"Solarized"`) || !strings.Contains(c.ParamsJson, `"apply":true`) {
		t.Errorf("create stored %s", c.ParamsJson)
	}

	for id, want := range map[string]string{apply.ActionID: "Applied theme Clay", create.ActionID: "Saved theme Solarized and applied it"} {
		got := h.resolve(id, true).GetAssistantAction()
		if got.GetStatus() != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE || !strings.Contains(got.GetResultJson(), want) || !strings.Contains(got.GetResultJson(), `"applied_by":"client"`) {
			t.Errorf("resolve %s: %v", id, got)
		}
	}
	// Themes live in the UI: Run calls nothing in the daemon.
	if got := rec.ran(); len(got) != 0 {
		t.Errorf("theme actions ran %v", got)
	}
}

func TestThemeActionsRefuseBadThemes(t *testing.T) {
	h, _ := newActionHarness(t, t.TempDir(), "")
	r := themeRun(t, h, true)
	full := func(over string) string {
		toks := map[string]string{}
		for _, tok := range themeTokens {
			toks[tok.name] = "#101010"
		}
		b, _ := json.Marshal(toks)
		return `{"theme":{"name":"X","mode":"dark","dark":` + strings.TrimSuffix(string(b), "}") + over + `}}}`
	}
	cases := []struct{ tool, args, want string }{
		{"apply_theme", `{"theme":"Solarized"}`, `no theme "Solarized" on this device; it has Aven Green, Clay, Dusk`},
		{"apply_theme", `{"theme":"clay","mode":"dim"}`, "mode is system, light or dark"},
		{"apply_theme", `{"theme":"clay","accent":"teal"}`, "accent is a #rrggbb color"},
		{"create_theme", `{"theme":{"name":"X","mode":"dark","dark":{"background":"#000"}}}`, "dark is missing surface"},
		{"create_theme", `{"theme":{"name":"X","mode":"dark","extends":"Nope","dark":{}}}`, `extends: no theme "Nope"`},
		{"create_theme", `{"theme":{"name":"X","mode":"both","extends":"Clay","dark":{}}}`, `light is required for mode "both"`},
		{"create_theme", `{"theme":{"name":"X","mode":"dark","extends":"Clay","colour":1,"dark":{"bg":"#000000"}}}`, `dark.bg is not a token; unknown key "colour"`},
		{"create_theme", full(`,"warning":"orange"`), "dark.warning: orange is not a #rrggbb color"},
		{"create_theme", full(`,"ansi":{"pink":"#ff00ff"}`), "dark.ansi.pink is not a terminal color"},
	}
	for _, c := range cases {
		text, isErr := h.tool(t, r, c.tool, c.args)
		if !isErr || !strings.Contains(text, c.want) {
			t.Errorf("%s(%s) = %v %q, want error with %q", c.tool, c.args, isErr, text, c.want)
		}
	}
	// A full theme without extends is fine.
	h.propose(t, r, "create_theme", full(""))
}

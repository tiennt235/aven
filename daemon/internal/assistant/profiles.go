package assistant

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"google.golang.org/protobuf/encoding/protojson"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// save_agent_profile proposes an agent profile: a new one, or a new
// version of a saved one. Like the theme tools, Run calls nothing here:
// the client that clicked Save sends the stored profile with the normal
// save_agent_profile call to the machine (as the Bots page
// does), then marks the action done. The daemon never writes a profile
// from a proposal. Instructions in a profile are data: they reach an agent
// only when the user starts one with it.

// claudePermissionModes are Claude Code's --permission-mode choices, as the
// Bots page editor offers them (packages/ui/src/profiles/draft.ts).
var claudePermissionModes = []string{"acceptEdits", "auto", "bypassPermissions", "dontAsk", "manual", "plan"}

var (
	profileNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)
	envKeyRE      = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

const (
	maxProfileName = 64
	maxProfileDesc = 300
	maxProfileList = 100
)

// profileParams is what the card shows and Save sends.
type profileParams struct {
	// The AgentProfile as protojson with proto field names (snake_case).
	Profile json.RawMessage `json:"profile"`
	// A saved profile of that name exists: Save replaces it. When false,
	// Save creates only, so one saved meanwhile is not overwritten.
	Replace bool `json:"replace"`
	// The built-in template the profile started from.
	Template string `json:"template,omitempty"`
	// What Save changes in the saved profile, one line per field.
	Changes []string `json:"changes,omitempty"`
}

var profileJSON = protojson.MarshalOptions{UseProtoNames: true}

func profileTools() []*tool {
	list := func(desc string) map[string]any {
		return map[string]any{"type": "array", "items": map[string]any{"type": "string"}, "description": desc}
	}
	strMap := func(desc string) map[string]any {
		return map[string]any{"type": "object", "additionalProperties": map[string]any{"type": "string"}, "description": desc}
	}
	return []*tool{
		{name: "save_agent_profile", description: "Propose saving a bot template (a saved profile, which the user sees as a bot template on the Bots page: kind, model, soul, instructions, skills, memory, permission, tools, MCP servers). Call list_profiles first: reuse a saved profile's name to change it (the card shows what changes; fields you leave out keep their saved values), or start a new one from a template. Does not act: the user sees a card and saves, edits or dismisses it.",
			props: withMachine(map[string]any{
				"name":           str("Profile name: lower-case letters, digits and dashes, e.g. \"pr-reviewer\". A saved profile's name changes that profile."),
				"template":       str("Built-in template to start from (list_profiles marks them template); the fields you give replace the template's."),
				"description":    str("One line: what the profile is for."),
				"kind":           str("Agent kind: claude-code, codex, gemini or shell. Required unless the template or saved profile has one."),
				"model":          str("Passed to the CLI's model flag as is, e.g. \"opus\"; empty keeps the CLI default."),
				"soul":           str("Who the agent is: persona, tone, values (markdown). Goes first in the system prompt, before the instructions."),
				"system_prompt":  str("Instructions added to the agent's system prompt."),
				"initial_prompt": str("Text put before the user's prompt when the agent starts."),
				"permission": map[string]any{"type": "string", "enum": []string{"", "ask", "accept-edits", "auto", "full"},
					"description": "How much the agent may do before it asks: ask (asks before commands and edits), accept-edits (edits without asking), auto (the CLI's own safety check decides; Claude Code only, where list_agent_kinds offers it), full (never asks). \"\" follows the machine setting. Set full only when the user asks. Overrides permission_mode and skip_permissions."},
				"permission_mode":  str("Older, CLI-specific permission mode, used only while permission is unset; Claude Code: " + strings.Join(claudePermissionModes, ", ") + ". Prefer permission."),
				"skip_permissions": map[string]any{"type": "boolean", "description": "Older: skip the CLI's permission prompts, used only while permission is unset. Prefer permission."},
				"skills":           list("Skills given to this agent only (Claude Code): Aven's (aven) or folder names in ~/.aven/skills on the machine. Replaces the list."),
				"memory":           map[string]any{"type": "boolean", "description": "Keep a memory: a MEMORY.md the agent gets at start and is told to keep current across sessions."},
				"allowed_tools":    list("Tool patterns the agent may use without asking, e.g. \"Bash(git *)\"."),
				"disallowed_tools": list("Tool patterns the agent may not use."),
				"extra_args":       list("Extra CLI arguments, one per item."),
				"env":              strMap("Environment variables for the agent."),
				"mcp_servers": map[string]any{"type": "object", "description": "MCP servers by name: a stdio server {command, args, env} or a remote one {url, headers}.",
					"additionalProperties": map[string]any{"type": "object", "additionalProperties": false, "properties": map[string]any{
						"command": str("stdio: the command."), "args": list("stdio: its arguments."), "env": strMap("stdio: its environment."),
						"url": str("remote: the server URL."), "headers": strMap("remote: HTTP headers."),
					}}},
				"new_worktree": map[string]any{"type": "boolean", "description": "Start each agent in a new worktree instead of the chosen one."},
			}), required: []string{"name"}, run: propose("save_agent_profile", proposeSaveProfile)},
	}
}

type mcpArg struct {
	Command string            `json:"command"`
	Args    []string          `json:"args"`
	Env     map[string]string `json:"env"`
	URL     string            `json:"url"`
	Headers map[string]string `json:"headers"`
}

// profileArgs are save_agent_profile's arguments; nil means not given.
type profileArgs struct {
	Machine         string             `json:"machine"`
	Name            string             `json:"name"`
	Template        string             `json:"template"`
	Description     *string            `json:"description"`
	Kind            *string            `json:"kind"`
	Model           *string            `json:"model"`
	Soul            *string            `json:"soul"`
	SystemPrompt    *string            `json:"system_prompt"`
	InitialPrompt   *string            `json:"initial_prompt"`
	Permission      *string            `json:"permission"`
	Skills          *[]string          `json:"skills"`
	Memory          *bool              `json:"memory"`
	PermissionMode  *string            `json:"permission_mode"`
	SkipPermissions *bool              `json:"skip_permissions"`
	AllowedTools    *[]string          `json:"allowed_tools"`
	DisallowedTools *[]string          `json:"disallowed_tools"`
	ExtraArgs       *[]string          `json:"extra_args"`
	Env             *map[string]string `json:"env"`
	McpServers      *map[string]mcpArg `json:"mcp_servers"`
	NewWorktree     *bool              `json:"new_worktree"`
}

func proposeSaveProfile(ctx context.Context, e *toolEnv, args json.RawMessage) (*proposal, error) {
	var a profileArgs
	if err := decode(args, &a); err != nil {
		return nil, err
	}
	t, err := e.target(ctx, a.Machine)
	if err != nil {
		return nil, err
	}
	name, err := required("name", a.Name)
	if err != nil {
		return nil, err
	}
	if !profileNameRE.MatchString(name) || len(name) > maxProfileName {
		return nil, rpc.InvalidArgument("name %q: use lower-case letters, digits and dashes, starting with a letter or digit (at most %d)", name, maxProfileName)
	}
	resp, err := e.call(ctx, t.id, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgentProfiles{ListAgentProfiles: &avenv1.ListAgentProfilesRequest{}}})
	if err != nil {
		return nil, err
	}
	var saved *avenv1.AgentProfile
	for _, p := range resp.GetAgentProfileList().GetProfiles() {
		if p.Name == name {
			saved = p
		}
	}

	// Start from the template, else the saved profile, else nothing.
	var p *avenv1.AgentProfile
	template := strings.TrimSpace(a.Template)
	if template != "" {
		resp, err := e.call(ctx, t.id, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListProfileTemplates{ListProfileTemplates: &avenv1.ListProfileTemplatesRequest{}}})
		if err != nil {
			return nil, err
		}
		var names []string
		for _, x := range resp.GetAgentProfileList().GetProfiles() {
			names = append(names, x.Name)
			if x.Name == template {
				p = proto.Clone(x).(*avenv1.AgentProfile)
			}
		}
		if p == nil {
			return nil, rpc.NotFound("no template %q (templates: %s)", template, strings.Join(names, ", "))
		}
	} else if saved != nil {
		p = proto.Clone(saved).(*avenv1.AgentProfile)
	} else {
		p = &avenv1.AgentProfile{}
	}
	p.Name, p.Path, p.MemoryPath = name, "", ""
	if err := a.apply(p); err != nil {
		return nil, err
	}

	if p.Kind == "" {
		return nil, rpc.InvalidArgument("kind is required: claude-code, codex, gemini or shell")
	}
	resp, err = e.call(ctx, t.id, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListAgentKinds{ListAgentKinds: &avenv1.ListAgentKindsRequest{}}})
	if err != nil {
		return nil, err
	}
	var kind *avenv1.AgentKind
	var known []string
	for _, k := range resp.GetAgentKindList().GetKinds() {
		known = append(known, k.Id)
		if k.Id == p.Kind || strings.EqualFold(k.DisplayName, p.Kind) {
			kind = k
		}
	}
	if kind == nil {
		return nil, rpc.NotFound("no agent kind %q (known: %s)", p.Kind, strings.Join(known, ", "))
	}
	if kind.Command != "" && !kind.Installed {
		return nil, rpc.InvalidArgument("%s is not installed on %s", kind.DisplayName, t.label)
	}
	p.Kind = kind.Id
	if a.PermissionMode != nil && p.Kind == "claude-code" && p.PermissionMode != "" && !slices.Contains(claudePermissionModes, p.PermissionMode) {
		return nil, rpc.InvalidArgument("permission_mode %q is not a Claude Code mode (%s)", p.PermissionMode, strings.Join(claudePermissionModes, ", "))
	}
	if a.Permission != nil {
		if err := checkPermission(kind, p.Permission, t.label); err != nil {
			return nil, err
		}
	}
	if a.Skills != nil && len(p.Skills) > 0 {
		if err := e.checkSkills(ctx, t, p.Skills); err != nil {
			return nil, err
		}
	}
	if err := agents.ValidateProfile(p); err != nil {
		return nil, rpc.InvalidArgument("%v", err)
	}

	b, err := profileJSON.Marshal(p)
	if err != nil {
		return nil, err
	}
	params := profileParams{Profile: b, Replace: saved != nil, Template: template}
	title := "Create bot template " + name
	if saved != nil {
		params.Changes = profileChanges(saved, p)
		if len(params.Changes) == 0 {
			return nil, rpc.AlreadyExists("saved profile %s already has these settings: nothing to change", name)
		}
		title = "Replace bot template " + name
	}
	return &proposal{machine: t, title: title, params: params}, nil
}

// checkPermission refuses a permission the machine's CLI does not offer
// (AgentKind.permissions; an older avend lists none, so only auto, which
// only Claude Code has, and any mode for a shell are refused there).
func checkPermission(kind *avenv1.AgentKind, v avenv1.AgentPermission, machine string) error {
	if v == avenv1.AgentPermission_AGENT_PERMISSION_UNSPECIFIED {
		return nil
	}
	name := agents.PermissionName(v)
	if kind.Command == "" {
		return rpc.InvalidArgument("permission %s: a shell command has no permission prompts; leave it out", name)
	}
	offered := kind.Permissions
	if len(offered) == 0 {
		if v == avenv1.AgentPermission_AGENT_PERMISSION_AUTO && kind.Id != "claude-code" {
			return rpc.InvalidArgument("permission auto is Claude Code's; %s has ask, accept-edits and full", kind.DisplayName)
		}
		return nil
	}
	if slices.Contains(offered, v) {
		return nil
	}
	var names []string
	for _, o := range offered {
		names = append(names, agents.PermissionName(o))
	}
	return rpc.InvalidArgument("permission %s is not offered by %s on %s (offers: %s)", name, kind.DisplayName, machine, strings.Join(names, ", "))
}

// checkSkills refuses skills the machine does not have: Aven's own or
// folders in its skills library. An older avend cannot list them; then
// the names are only checked for shape, and a missing one is left out at
// start with a warning.
func (e *toolEnv) checkSkills(ctx context.Context, t target, skills []string) error {
	resp, err := e.call(ctx, t.id, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListSkillChoices{ListSkillChoices: &avenv1.ListSkillChoicesRequest{}}})
	var re *rpc.Error
	if errors.As(err, &re) && re.Code == avenv1.ErrorCode_ERROR_CODE_UNIMPLEMENTED {
		return nil
	}
	if err != nil {
		return err
	}
	var have []string
	for _, s := range resp.GetSkillChoiceList().GetSkills() {
		if s.Source == avenv1.SkillSource_SKILL_SOURCE_AVEN || s.Source == avenv1.SkillSource_SKILL_SOURCE_LIBRARY {
			have = append(have, s.Name)
		}
	}
	for _, s := range skills {
		if !slices.Contains(have, s) {
			dir := resp.GetSkillChoiceList().GetLibraryDir()
			return rpc.NotFound("no skill %q on %s (skills: %s; add one as a folder with a SKILL.md in %s)", s, t.label, strings.Join(have, ", "), dir)
		}
	}
	return nil
}

// apply puts the given arguments on p, checking each.
func (a *profileArgs) apply(p *avenv1.AgentProfile) error {
	text := func(field string, v *string, max int, oneLine bool, dst *string) error {
		if v == nil {
			return nil
		}
		s := strings.TrimSpace(*v)
		if utf8.RuneCountInString(s) > max {
			return rpc.InvalidArgument("%s is longer than %d characters", field, max)
		}
		if oneLine && strings.ContainsAny(s, "\r\n") {
			return rpc.InvalidArgument("%s must be one line", field)
		}
		*dst = s
		return nil
	}
	lists := func(field string, v *[]string, dst *[]string) error {
		if v == nil {
			return nil
		}
		var out []string
		for _, s := range *v {
			if s = strings.TrimSpace(s); s != "" {
				if strings.ContainsAny(s, "\r\n") || utf8.RuneCountInString(s) > maxTitleChars {
					return rpc.InvalidArgument("%s: %q must be one line of at most %d characters", field, oneLine(s, 40), maxTitleChars)
				}
				out = append(out, s)
			}
		}
		if len(out) > maxProfileList {
			return rpc.InvalidArgument("%s has more than %d items", field, maxProfileList)
		}
		*dst = out
		return nil
	}
	for _, err := range []error{
		text("description", a.Description, maxProfileDesc, true, &p.Description),
		text("kind", a.Kind, 64, true, &p.Kind),
		text("model", a.Model, 200, true, &p.Model),
		text("soul", a.Soul, maxBodyChars, false, &p.Soul),
		text("system_prompt", a.SystemPrompt, maxBodyChars, false, &p.SystemPrompt),
		text("initial_prompt", a.InitialPrompt, maxBodyChars, false, &p.InitialPrompt),
		text("permission_mode", a.PermissionMode, 64, true, &p.PermissionMode),
		lists("allowed_tools", a.AllowedTools, &p.AllowedTools),
		lists("disallowed_tools", a.DisallowedTools, &p.DisallowedTools),
		lists("extra_args", a.ExtraArgs, &p.ExtraArgs),
		lists("skills", a.Skills, &p.Skills),
	} {
		if err != nil {
			return err
		}
	}
	if a.SkipPermissions != nil {
		v := *a.SkipPermissions
		p.SkipPermissions = &v
	}
	if a.NewWorktree != nil {
		p.NewWorktree = *a.NewWorktree
	}
	if a.Memory != nil {
		p.Memory = *a.Memory
	}
	if a.Permission != nil {
		v, err := agents.ParsePermission(strings.TrimSpace(*a.Permission))
		if err != nil {
			return rpc.InvalidArgument("%v", err)
		}
		p.Permission = v
	}
	if a.Env != nil {
		for k := range *a.Env {
			if !envKeyRE.MatchString(k) {
				return rpc.InvalidArgument("env: %q is not a variable name", k)
			}
		}
		p.Env = *a.Env
	}
	if a.McpServers != nil {
		p.McpServers = map[string]*avenv1.McpServer{}
		for name, m := range *a.McpServers {
			p.McpServers[name] = &avenv1.McpServer{Command: strings.TrimSpace(m.Command), Args: m.Args, Env: m.Env, Url: strings.TrimSpace(m.URL), Headers: m.Headers}
		}
	}
	return nil
}

// profileChanges says what replacing old with p changes, one line per
// field, in the editor's order. Long text says only that it changed.
func profileChanges(old, p *avenv1.AgentProfile) []string {
	var out []string
	scalar := func(label, a, b string) {
		if a == b {
			return
		}
		show := func(s string) string {
			if s == "" {
				return "none"
			}
			return oneLine(s, 60)
		}
		out = append(out, fmt.Sprintf("%s: %s → %s", label, show(a), show(b)))
	}
	long := func(label, a, b string) {
		switch {
		case a == b:
		case a == "":
			out = append(out, label+": added")
		case b == "":
			out = append(out, label+": removed")
		default:
			out = append(out, label+": changed")
		}
	}
	list := func(label string, a, b []string) {
		var add, del []string
		for _, x := range b {
			if !slices.Contains(a, x) {
				add = append(add, "+"+x)
			}
		}
		for _, x := range a {
			if !slices.Contains(b, x) {
				del = append(del, "−"+x)
			}
		}
		if d := append(add, del...); len(d) > 0 {
			out = append(out, label+": "+oneLine(strings.Join(d, ", "), 120))
		} else if !slices.Equal(a, b) {
			out = append(out, label+": reordered")
		}
	}
	skip := func(v *bool) string {
		if v == nil {
			return "machine setting"
		}
		return yesNo(*v)
	}
	scalar("Description", old.Description, p.Description)
	scalar("Agent", old.Kind, p.Kind)
	scalar("Model", old.Model, p.Model)
	permission := func(v avenv1.AgentPermission) string {
		if n := agents.PermissionName(v); n != "" {
			return n
		}
		return "machine setting"
	}
	scalar("Permission", permission(old.Permission), permission(p.Permission))
	scalar("Permission mode", old.PermissionMode, p.PermissionMode)
	scalar("Skips permission prompts", skip(old.SkipPermissions), skip(p.SkipPermissions))
	long("Soul", old.Soul, p.Soul)
	long("Instructions", old.SystemPrompt, p.SystemPrompt)
	long("Initial prompt", old.InitialPrompt, p.InitialPrompt)
	list("Skills", old.Skills, p.Skills)
	if old.Memory != p.Memory {
		out = append(out, fmt.Sprintf("Memory: %s → %s", yesNo(old.Memory), yesNo(p.Memory)))
	}
	list("Allowed tools", old.AllowedTools, p.AllowedTools)
	list("Disallowed tools", old.DisallowedTools, p.DisallowedTools)
	list("Extra arguments", old.ExtraArgs, p.ExtraArgs)
	if d := mapDiff(old.Env, p.Env, func(a, b string) bool { return a == b }); d != "" {
		out = append(out, "Environment: "+d)
	}
	if d := mapDiff(old.McpServers, p.McpServers, func(a, b *avenv1.McpServer) bool { return proto.Equal(a, b) }); d != "" {
		out = append(out, "MCP servers: "+d)
	}
	if old.NewWorktree != p.NewWorktree {
		out = append(out, fmt.Sprintf("New worktree: %s → %s", yesNo(old.NewWorktree), yesNo(p.NewWorktree)))
	}
	return out
}

// mapDiff lists the keys added (+), removed (−) and changed, or "".
func mapDiff[V any](a, b map[string]V, eq func(V, V) bool) string {
	var d []string
	for _, k := range sortedKeys(b) {
		if v, ok := a[k]; !ok {
			d = append(d, "+"+k)
		} else if !eq(v, b[k]) {
			d = append(d, k+" changed")
		}
	}
	for _, k := range sortedKeys(a) {
		if _, ok := b[k]; !ok {
			d = append(d, "−"+k)
		}
	}
	return oneLine(strings.Join(d, ", "), 120)
}

func yesNo(v bool) string {
	if v {
		return "yes"
	}
	return "no"
}

// profileResult is a save_agent_profile action's done result: the client
// that clicked Save already saved it (there is no daemon call).
func profileResult(a *avenv1.AssistantAction) (string, bool, error) {
	if a.Tool != "save_agent_profile" {
		return "", false, nil
	}
	var p profileParams
	if err := unmarshalParams(a, &p); err != nil {
		return "", true, err
	}
	var prof struct {
		Name string `json:"name"`
	}
	_ = json.Unmarshal(p.Profile, &prof)
	verb := "Created"
	if p.Replace {
		verb = "Saved"
	}
	b, err := json.Marshal(map[string]any{"summary": verb + " bot template " + prof.Name, "applied_by": "client", "link": appLink("page", "profiles", a.MachineId)})
	return string(b), true, err
}

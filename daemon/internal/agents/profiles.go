package agents

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"google.golang.org/protobuf/proto"
	"gopkg.in/yaml.v3"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/skills"
)

var (
	profileNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9-]*$`)
	// MCP server names and env/header keys become TOML bare keys in Codex
	// -c overrides.
	bareKeyRE = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
	// A skill is a folder name: no separators, no leading dot.
	skillNameRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]*$`)
)

// profileFile is the YAML form of an AgentProfile: the proto fields in
// snake_case, without the read-only path.
type profileFile struct {
	Name            string                   `yaml:"name"`
	Description     string                   `yaml:"description,omitempty"`
	Kind            string                   `yaml:"kind"`
	Model           string                   `yaml:"model,omitempty"`
	SystemPrompt    string                   `yaml:"system_prompt,omitempty"`
	InitialPrompt   string                   `yaml:"initial_prompt,omitempty"`
	McpServers      map[string]mcpServerFile `yaml:"mcp_servers,omitempty"`
	AllowedTools    []string                 `yaml:"allowed_tools,omitempty"`
	DisallowedTools []string                 `yaml:"disallowed_tools,omitempty"`
	PermissionMode  string                   `yaml:"permission_mode,omitempty"`
	ExtraArgs       []string                 `yaml:"extra_args,omitempty"`
	Env             map[string]string        `yaml:"env,omitempty"`
	NewWorktree     bool                     `yaml:"new_worktree,omitempty"`
	// Pointer: an explicit false turns skipping off for this profile.
	SkipPermissions *bool    `yaml:"skip_permissions,omitempty"`
	Soul            string   `yaml:"soul,omitempty"`
	Permission      string   `yaml:"permission,omitempty"`
	Skills          []string `yaml:"skills,omitempty"`
	Memory          bool     `yaml:"memory,omitempty"`
}

type mcpServerFile struct {
	Command  string            `yaml:"command,omitempty"`
	Args     []string          `yaml:"args,omitempty"`
	Env      map[string]string `yaml:"env,omitempty"`
	URL      string            `yaml:"url,omitempty"`
	Headers  map[string]string `yaml:"headers,omitempty"`
	Disabled bool              `yaml:"disabled,omitempty"`
}

// permissionNames are AgentPermission values as profile files spell them.
var permissionNames = map[avenv1.AgentPermission]string{
	avenv1.AgentPermission_AGENT_PERMISSION_ASK:          "ask",
	avenv1.AgentPermission_AGENT_PERMISSION_ACCEPT_EDITS: "accept-edits",
	avenv1.AgentPermission_AGENT_PERMISSION_AUTO:         "auto",
	avenv1.AgentPermission_AGENT_PERMISSION_FULL:         "full",
}

// parsePermission reads a profile file's permission; "" is unset.
func parsePermission(s string) (avenv1.AgentPermission, error) {
	if s == "" {
		return avenv1.AgentPermission_AGENT_PERMISSION_UNSPECIFIED, nil
	}
	for v, name := range permissionNames {
		if name == s {
			return v, nil
		}
	}
	return 0, fmt.Errorf("permission %q must be one of ask, accept-edits, auto, full", s)
}

// PermissionName is v as profile files spell it ("ask", "accept-edits",
// "auto", "full"); "" when unset.
func PermissionName(v avenv1.AgentPermission) string { return permissionNames[v] }

// ParsePermission reads a permission as profile files spell it; "" is unset.
func ParsePermission(s string) (avenv1.AgentPermission, error) { return parsePermission(s) }

func (f *profileFile) proto(path string) *avenv1.AgentProfile {
	p := &avenv1.AgentProfile{
		Name: f.Name, Description: f.Description, Kind: f.Kind, Model: f.Model,
		SystemPrompt: f.SystemPrompt, InitialPrompt: f.InitialPrompt,
		AllowedTools: f.AllowedTools, DisallowedTools: f.DisallowedTools,
		PermissionMode: f.PermissionMode, ExtraArgs: f.ExtraArgs, Env: f.Env,
		NewWorktree: f.NewWorktree, Path: path, SkipPermissions: f.SkipPermissions,
		Soul: f.Soul, Skills: skills.CurrentNames(f.Skills), Memory: f.Memory,
	}
	if len(f.McpServers) > 0 {
		p.McpServers = map[string]*avenv1.McpServer{}
		for name, m := range f.McpServers {
			p.McpServers[name] = &avenv1.McpServer{Command: m.Command, Args: m.Args, Env: m.Env, Url: m.URL, Headers: m.Headers, Disabled: m.Disabled}
		}
	}
	return p
}

func fileOf(p *avenv1.AgentProfile) *profileFile {
	f := &profileFile{
		Name: p.GetName(), Description: p.GetDescription(), Kind: p.GetKind(), Model: p.GetModel(),
		SystemPrompt: p.GetSystemPrompt(), InitialPrompt: p.GetInitialPrompt(),
		AllowedTools: p.GetAllowedTools(), DisallowedTools: p.GetDisallowedTools(),
		PermissionMode: p.GetPermissionMode(), ExtraArgs: p.GetExtraArgs(), Env: p.GetEnv(),
		NewWorktree: p.GetNewWorktree(), SkipPermissions: p.SkipPermissions,
		Soul: p.GetSoul(), Permission: permissionNames[p.GetPermission()], Skills: skills.CurrentNames(p.GetSkills()), Memory: p.GetMemory(),
	}
	if len(p.GetMcpServers()) > 0 {
		f.McpServers = map[string]mcpServerFile{}
		for name, m := range p.GetMcpServers() {
			f.McpServers[name] = mcpServerFile{Command: m.GetCommand(), Args: m.GetArgs(), Env: m.GetEnv(), URL: m.GetUrl(), Headers: m.GetHeaders(), Disabled: m.GetDisabled()}
		}
	}
	return f
}

// ValidateProfile is validateProfile for other packages: the assistant
// checks a proposed profile before showing its card.
func ValidateProfile(p *avenv1.AgentProfile) error { return validateProfile(p) }

// validateProfile checks what a profile needs to compile.
func validateProfile(p *avenv1.AgentProfile) error {
	if !profileNameRE.MatchString(p.GetName()) {
		return fmt.Errorf("profile name %q must match %s", p.GetName(), profileNameRE)
	}
	if _, ok := findKind(p.GetKind()); !ok {
		return fmt.Errorf("unknown kind %q", p.GetKind())
	}
	if _, ok := permissionNames[p.GetPermission()]; !ok && p.GetPermission() != avenv1.AgentPermission_AGENT_PERMISSION_UNSPECIFIED {
		return fmt.Errorf("unknown permission %v", p.GetPermission())
	}
	for _, sk := range p.GetSkills() {
		if !skillNameRE.MatchString(sk) {
			return fmt.Errorf("skill name %q must match %s", sk, skillNameRE)
		}
	}
	for name, m := range p.GetMcpServers() {
		if !bareKeyRE.MatchString(name) {
			return fmt.Errorf("mcp server name %q must match %s", name, bareKeyRE)
		}
		if (m.GetCommand() == "") == (m.GetUrl() == "") {
			return fmt.Errorf("mcp server %q needs either command or url", name)
		}
		for k := range m.GetEnv() {
			if !bareKeyRE.MatchString(k) {
				return fmt.Errorf("mcp server %q: env key %q must match %s", name, k, bareKeyRE)
			}
		}
		for k := range m.GetHeaders() {
			if !bareKeyRE.MatchString(k) {
				return fmt.Errorf("mcp server %q: header %q must match %s", name, k, bareKeyRE)
			}
		}
	}
	return nil
}

// parseProfile reads one profile file; its name is the file name.
func parseProfile(path string, data []byte) (*avenv1.AgentProfile, error) {
	var f profileFile
	if err := yaml.Unmarshal(data, &f); err != nil {
		return nil, err
	}
	f.Name = strings.TrimSuffix(filepath.Base(path), ".yaml")
	perm, err := parsePermission(f.Permission)
	if err != nil {
		return nil, err
	}
	p := f.proto(path)
	p.Permission = perm
	p.MemoryPath = filepath.Join(filepath.Dir(path), memoryDirName, f.Name, memoryFile)
	if err := validateProfile(p); err != nil {
		return nil, err
	}
	return p, nil
}

const profileHeader = "# Aven agent profile. Edit here or in Aven; Aven rewrites this file on save.\n" +
	"# Fields: see proto/aven/v1/profiles.proto in the Aven repository.\n"

func marshalProfile(p *avenv1.AgentProfile) ([]byte, error) {
	var b bytes.Buffer
	b.WriteString(profileHeader)
	enc := yaml.NewEncoder(&b)
	enc.SetIndent(2)
	if err := enc.Encode(fileOf(p)); err != nil {
		return nil, err
	}
	return b.Bytes(), enc.Close()
}

// ListProfiles loads every <name>.yaml in the profiles dir. Files that do
// not parse are reported in errors; the others still load.
func (s *Service) ListProfiles() (*avenv1.AgentProfileList, error) {
	list := &avenv1.AgentProfileList{Profiles: []*avenv1.AgentProfile{}}
	paths, err := filepath.Glob(filepath.Join(s.opts.ProfilesDir, "*.yaml"))
	if err != nil {
		return nil, err
	}
	sort.Strings(paths)
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err == nil {
			var p *avenv1.AgentProfile
			if p, err = parseProfile(path, data); err == nil {
				list.Profiles = append(list.Profiles, p)
				continue
			}
		}
		list.Errors = append(list.Errors, fmt.Sprintf("%s: %v", filepath.Base(path), err))
	}
	return list, nil
}

// Profile loads one profile, or NOT_FOUND.
func (s *Service) Profile(name string) (*avenv1.AgentProfile, error) {
	if !profileNameRE.MatchString(name) {
		return nil, rpc.InvalidArgument("invalid profile name %q", name)
	}
	path := s.profilePath(name)
	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, rpc.NotFound("profile %q not found", name)
	}
	if err != nil {
		return nil, err
	}
	p, err := parseProfile(path, data)
	if err != nil {
		return nil, rpc.InvalidArgument("profile %s: %v", name, err)
	}
	return p, nil
}

// SaveProfile creates or replaces <name>.yaml atomically and returns the
// profile as stored. With create, an existing file is ALREADY_EXISTS and
// stays as it is.
func (s *Service) SaveProfile(p *avenv1.AgentProfile, create bool) (*avenv1.AgentProfile, error) {
	if err := validateProfile(p); err != nil {
		return nil, rpc.InvalidArgument("%v", err)
	}
	data, err := marshalProfile(p)
	if err != nil {
		return nil, err
	}
	if err := os.MkdirAll(s.opts.ProfilesDir, 0o700); err != nil {
		return nil, err
	}
	path := s.profilePath(p.GetName())
	if err := writeFileAtomic(path, data, create); err != nil {
		if create && errors.Is(err, fs.ErrExist) {
			return nil, rpc.AlreadyExists("a profile named %s already exists", p.GetName())
		}
		return nil, err
	}
	return parseProfile(path, data)
}

// DeleteProfile removes <name>.yaml and the agent's memory, or returns
// NOT_FOUND.
func (s *Service) DeleteProfile(name string) error {
	if !profileNameRE.MatchString(name) {
		return rpc.InvalidArgument("invalid profile name %q", name)
	}
	err := os.Remove(s.profilePath(name))
	if errors.Is(err, fs.ErrNotExist) {
		return rpc.NotFound("profile %q not found", name)
	}
	if err != nil {
		return err
	}
	// A new agent of the same name starts with no memory.
	return os.RemoveAll(filepath.Dir(s.memoryPath(name)))
}

// Agent memory: one markdown file per profile, next to the profiles.
const (
	memoryDirName = "memory"
	memoryFile    = "MEMORY.md"
	// MemoryLimit is the most a memory file may hold; that much goes into
	// the system prompt (and must fit one argv string, 128 KiB on Linux).
	MemoryLimit = 16 << 10
)

func (s *Service) memoryPath(name string) string {
	return filepath.Join(s.opts.ProfilesDir, memoryDirName, name, memoryFile)
}

// readMemory returns the agent's memory, "" when it has none.
func (s *Service) readMemory(name string) (string, error) {
	b, err := os.ReadFile(s.memoryPath(name))
	if errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	return string(b), err
}

// Memory returns an agent's memory file. The profile need not exist yet.
func (s *Service) Memory(name string) (*avenv1.AgentMemory, error) {
	if !profileNameRE.MatchString(name) {
		return nil, rpc.InvalidArgument("invalid profile name %q", name)
	}
	content, err := s.readMemory(name)
	if err != nil {
		return nil, err
	}
	return &avenv1.AgentMemory{Name: name, Path: s.memoryPath(name), Content: content, LimitBytes: MemoryLimit}, nil
}

// SetMemory replaces an agent's memory file; empty content removes it.
func (s *Service) SetMemory(name, content string) (*avenv1.AgentMemory, error) {
	if !profileNameRE.MatchString(name) {
		return nil, rpc.InvalidArgument("invalid profile name %q", name)
	}
	if len(content) > MemoryLimit {
		return nil, rpc.InvalidArgument("memory is %d bytes; the limit is %d", len(content), MemoryLimit)
	}
	path := s.memoryPath(name)
	if content == "" {
		if err := os.Remove(path); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return nil, err
		}
	} else {
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			return nil, err
		}
		if err := writeFileAtomic(path, []byte(content), false); err != nil {
			return nil, err
		}
	}
	return s.Memory(name)
}

// PreviewProfile compiles a profile without writing or starting anything.
func (s *Service) PreviewProfile(ctx context.Context, name, prompt string) (*avenv1.AgentProfilePreview, error) {
	p, err := s.Profile(name)
	if err != nil {
		return nil, err
	}
	k, _ := findKind(p.GetKind())
	req := &avenv1.StartAgentRequest{Prompt: prompt}
	skip, err := s.wantSkip(ctx, k, p, req)
	if err != nil {
		return nil, err
	}
	// A placeholder id; the real one is chosen at start.
	l, err := s.compile(k, p, "agt_preview", req, skip)
	if err != nil {
		return nil, rpc.InvalidArgument("%v", err)
	}
	files := maps.Clone(l.files)
	for path, target := range l.links {
		files[path] = "(link to " + target + ")"
	}
	return &avenv1.AgentProfilePreview{Argv: l.argv, Env: l.env, Files: files, Warnings: l.warnings}, nil
}

func (s *Service) profilePath(name string) string {
	return filepath.Join(s.opts.ProfilesDir, name+".yaml")
}

// writeFileAtomic writes data to a temp file in path's dir, then moves it
// into place. With noReplace it links instead of renaming, so an existing
// path fails with fs.ErrExist and is left untouched, even under a race.
func writeFileAtomic(path string, data []byte, noReplace bool) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), "."+filepath.Base(path)+".*")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name()) // no-op after a successful rename
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if noReplace {
		return os.Link(tmp.Name(), path) // the deferred Remove drops the temp name
	}
	return os.Rename(tmp.Name(), path)
}

// profileTemplates are starting points the UI offers under New. The
// daemon never writes them: a profile exists only once the user saves it.
var profileTemplates = []*avenv1.AgentProfile{
	{
		Name:           "reviewer",
		Description:    "Reviews the current branch's changes without editing files",
		Kind:           KindClaudeCode,
		PermissionMode: "plan",
		SystemPrompt: "You are a code reviewer. Review the diff of the current branch against its base branch " +
			"(find it with git merge-base). Report bugs, risky changes and missing tests, most severe first, " +
			"with file:line references. Do not edit files.",
		InitialPrompt: "Review the changes on this branch.",
	},
	{
		Name:        "ci-fixer",
		Description: "Fixes a failing CI job from its log",
		Kind:        KindClaudeCode,
		SystemPrompt: "You fix failing CI jobs. Read the CI log you are given, find the root cause, " +
			"fix it in this worktree and run the failing check locally to confirm. Keep the change minimal.",
	},
}

// ProfileTemplates returns copies of the built-in templates.
func ProfileTemplates() *avenv1.AgentProfileList {
	list := &avenv1.AgentProfileList{Profiles: make([]*avenv1.AgentProfile, 0, len(profileTemplates))}
	for _, p := range profileTemplates {
		list.Profiles = append(list.Profiles, proto.Clone(p).(*avenv1.AgentProfile))
	}
	return list
}

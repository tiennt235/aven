package agents

import (
	"context"
	"database/sql"
	"errors"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// defaultSkipPermissions is the machine setting when none is stored.
const defaultSkipPermissions = true

// Settings returns this machine's agent settings.
func (s *Service) Settings(ctx context.Context) (*avenv1.AgentSettings, error) {
	var v int
	err := s.db.QueryRowContext(ctx, `SELECT value FROM agent_settings WHERE key = 'skip_permissions'`).Scan(&v)
	switch {
	case errors.Is(err, sql.ErrNoRows):
		return &avenv1.AgentSettings{SkipPermissions: defaultSkipPermissions}, nil
	case err != nil:
		return nil, err
	}
	return &avenv1.AgentSettings{SkipPermissions: v != 0}, nil
}

// SetSettings stores the fields set in req, publishes agent_settings_changed
// when any was set, and returns the result.
func (s *Service) SetSettings(ctx context.Context, req *avenv1.SetAgentSettingsRequest) (*avenv1.AgentSettings, error) {
	if req.SkipPermissions != nil {
		_, err := s.db.ExecContext(ctx, `INSERT INTO agent_settings(key, value) VALUES('skip_permissions', ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value`, req.GetSkipPermissions())
		if err != nil {
			return nil, err
		}
	}
	st, err := s.Settings(ctx)
	if err == nil && req.SkipPermissions != nil {
		s.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_AgentSettingsChanged{AgentSettingsChanged: proto.Clone(st).(*avenv1.AgentSettings)}})
	}
	return st, err
}

// wantSkip decides whether an agent of kind k skips permission prompts
// (see DecideSkip).
func (s *Service) wantSkip(ctx context.Context, k kindDef, p *avenv1.AgentProfile, req *avenv1.StartAgentRequest) (bool, error) {
	return DecideSkip(k.skipFlag, p, req.SkipPermissions, func() (bool, error) {
		st, err := s.Settings(ctx)
		return st.GetSkipPermissions(), err
	})
}

// DecideSkip decides whether an agent skips permission prompts: the
// request's override, else the profile's permission (full skips, any other
// value asks), else the profile's skip_permissions, else the
// machine setting (asked only when needed). A profile with a
// permission_mode and no skip_permissions keeps its mode (e.g. the
// reviewer template's "plan"), and skips only when that mode is Claude's
// bypassPermissions. A kind without a flag never skips. The
// assistant uses it to show what a proposed start will do.
func DecideSkip(flag string, p *avenv1.AgentProfile, override *bool, machine func() (bool, error)) (bool, error) {
	switch {
	case flag == "":
		return false, nil
	case override != nil:
		return *override, nil
	case p.GetPermission() != avenv1.AgentPermission_AGENT_PERMISSION_UNSPECIFIED:
		return p.GetPermission() == avenv1.AgentPermission_AGENT_PERMISSION_FULL, nil
	case p != nil && p.SkipPermissions != nil:
		return p.GetSkipPermissions(), nil
	case p.GetPermissionMode() != "":
		// Claude's bypassPermissions mode skips the prompts like the flag.
		return flag == ClaudeSkipPermissionsFlag && p.GetPermissionMode() == ClaudeBypassPermissionMode, nil
	}
	return machine()
}

// SkipsPermissions reports whether argv (the profile's extra_args, the
// request's argv, or a whole command line) already makes the CLI whose
// skip flag is flag skip its permission prompts, under any spelling the
// CLI accepts:
//
//   - Claude Code: --dangerously-skip-permissions, or --permission-mode
//     bypassPermissions (also --permission-mode=bypassPermissions). Checked
//     against `claude --help`. --allow-dangerously-skip-permissions only
//     makes bypassing available, so it does not count.
//   - Codex: --dangerously-bypass-approvals-and-sandbox, or --yolo.
//     UNVERIFIED: from Codex's documentation, not an installed codex.
func SkipsPermissions(flag string, argv []string) bool {
	if flag == "" {
		return false
	}
	for i, a := range argv {
		switch {
		case a == flag:
			return true
		case flag == ClaudeSkipPermissionsFlag:
			if a == "--permission-mode="+ClaudeBypassPermissionMode || (a == "--permission-mode" && i+1 < len(argv) && argv[i+1] == ClaudeBypassPermissionMode) {
				return true
			}
		case flag == CodexSkipPermissionsFlag:
			if a == codexYoloFlag {
				return true
			}
		}
	}
	return false
}

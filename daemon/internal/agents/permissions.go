package agents

import (
	"context"
	"time"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// defaultSkipPermissions is the machine setting when none is stored.
const defaultSkipPermissions = true

// Minutes a reply's open point waits for the user before it goes on the
// board: the default and the longest.
const (
	defaultBoardAfter = 15
	maxBoardAfter     = 24 * 60
)

// PointsAfter is how long a reply's open point waits for the user before
// the board gets it (board.Options.PointsAfter); false: never.
func (s *Service) PointsAfter(ctx context.Context) (time.Duration, bool) {
	st, err := s.Settings(ctx)
	return time.Duration(st.GetBoardAfterMinutes()) * time.Minute, err == nil && st.GetBoardPoints()
}

// Settings returns this machine's agent settings.
func (s *Service) Settings(ctx context.Context) (*avenv1.AgentSettings, error) {
	st := &avenv1.AgentSettings{SkipPermissions: defaultSkipPermissions, BoardPoints: proto.Bool(true), BoardAfterMinutes: proto.Uint32(defaultBoardAfter)}
	rows, err := s.db.QueryContext(ctx, `SELECT key, value FROM agent_settings`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var k string
		var v int
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		switch k {
		case "skip_permissions":
			st.SkipPermissions = v != 0
		case "board_points":
			st.BoardPoints = proto.Bool(v != 0)
		case "board_after_minutes":
			st.BoardAfterMinutes = proto.Uint32(uint32(v))
		}
	}
	return st, rows.Err()
}

// SetSettings stores the fields set in req, publishes agent_settings_changed
// when any was set, and returns the result.
func (s *Service) SetSettings(ctx context.Context, req *avenv1.SetAgentSettingsRequest) (*avenv1.AgentSettings, error) {
	set := map[string]int{}
	for k, v := range map[string]*bool{"skip_permissions": req.SkipPermissions, "board_points": req.BoardPoints} {
		if v != nil {
			set[k] = 0
			if *v {
				set[k] = 1
			}
		}
	}
	if m := req.BoardAfterMinutes; m != nil {
		if *m < 1 || *m > maxBoardAfter {
			return nil, rpc.InvalidArgument("minutes before a point goes on the board: 1 to %d", maxBoardAfter)
		}
		set["board_after_minutes"] = int(*m)
	}
	for k, v := range set {
		if _, err := s.db.ExecContext(ctx, `INSERT INTO agent_settings(key, value) VALUES(?, ?)
			ON CONFLICT(key) DO UPDATE SET value = excluded.value`, k, v); err != nil {
			return nil, err
		}
	}
	st, err := s.Settings(ctx)
	if err == nil && len(set) > 0 {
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

package agents

import (
	"context"
	"database/sql"
	"errors"
	"slices"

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
// request's override, else the profile's skip_permissions, else the
// machine setting (asked only when needed). A profile with a
// permission_mode and no skip_permissions keeps its mode (e.g. the
// reviewer template's "plan"). A kind without a flag never skips. The
// assistant uses it to show what a proposed start will do.
func DecideSkip(flag string, p *avenv1.AgentProfile, override *bool, machine func() (bool, error)) (bool, error) {
	switch {
	case flag == "":
		return false, nil
	case override != nil:
		return *override, nil
	case p != nil && p.SkipPermissions != nil:
		return p.GetSkipPermissions(), nil
	case p.GetPermissionMode() != "":
		return false, nil
	}
	return machine()
}

// hasFlag reports whether argv already holds flag (from the profile's
// extra_args or the request's argv).
func hasFlag(argv []string, flag string) bool {
	return flag != "" && slices.Contains(argv, flag)
}

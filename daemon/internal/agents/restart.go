package agents

import (
	"context"
	"errors"
	"os"
	"slices"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// continueDetail is the status detail of a Claude Code resume without a
// known session id.
const continueDetail = "Resuming the latest conversation in this folder: Aven has no session id for it"

// canResume reports whether agents of kind can continue a conversation.
func canResume(kind string) bool { return kind == KindClaudeCode || kind == KindCodex }

// Restart starts an ended agent again as a new terminal session of the same
// agent id: same kind, worktree (or cwd for an instant agent), profile,
// argv and skip-permissions mode, and no prompt. With resume it continues
// the CLI's conversation (see resumeArgs). The ended session is dropped, so
// clients show the new one in its place. A running agent is refused.
func (s *Service) Restart(ctx context.Context, req *avenv1.RestartAgentRequest) (*avenv1.Agent, error) {
	id := req.GetAgentId()
	old, err := s.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	// live: also an ERROR a StopFailure hook set while the CLI still runs.
	if s.live(old) {
		return nil, rpc.InvalidArgument("agent %s is still running; stop it before restarting it", id)
	}
	k, ok := findKind(old.Kind)
	if !ok {
		return nil, rpc.InvalidArgument("unknown agent kind %q", old.Kind)
	}
	if req.GetResume() && !canResume(k.id) {
		return nil, rpc.InvalidArgument("%s cannot resume a conversation; restart it instead", k.name)
	}
	if !s.kinds.installed(ctx, k.id) {
		return nil, rpc.InvalidArgument("%s is not installed (%q not found on PATH)", k.name, k.command)
	}
	var prof *avenv1.AgentProfile
	if old.Profile != "" {
		if prof, err = s.Profile(old.Profile); err != nil {
			return nil, rpc.InvalidArgument("profile %s, which agent %s was started from, cannot be read: %v", old.Profile, id, err)
		}
		// No prompt is sent again; the worktree is the agent's own.
		prof = proto.Clone(prof).(*avenv1.AgentProfile)
		prof.InitialPrompt, prof.NewWorktree = "", false
		if req.GetResume() && k.id != KindClaudeCode {
			// Codex and Gemini get the system prompt as the first message,
			// which the resumed conversation already holds.
			prof.SystemPrompt, prof.Soul, prof.Memory = "", "", false
		}
	}
	if req.GetResume() && k.id == KindClaudeCode && old.CliSessionId != "" && old.TranscriptPath != "" {
		if _, err := os.Stat(old.TranscriptPath); errors.Is(err, os.ErrNotExist) {
			return nil, rpc.InvalidArgument("agent %s has no conversation to resume (Claude Code saved none); restart it instead", id)
		}
	}

	// The argv the agent was started with, and the skip mode it had.
	skip := old.SkipPermissions
	start := &avenv1.StartAgentRequest{WorktreeId: old.WorktreeId, Kind: k.id, Argv: old.Argv, Cwd: old.Cwd, Instant: old.Instant, SkipPermissions: &skip}
	l, err := s.compile(k, prof, id, start, skip)
	if err != nil {
		return nil, rpc.InvalidArgument("%v", err)
	}
	detail := ""
	if req.GetResume() {
		l.argv, detail = resumeArgs(k.id, l.argv, old.CliSessionId)
	}
	cwd := ""
	if old.Instant {
		cwd = old.Cwd
	}

	// A bot (a profile run machine-wide) comes back only while no other
	// bot of its profile runs.
	if old.Instant && old.Profile != "" {
		s.botMu.Lock()
		defer s.botMu.Unlock()
		if err := s.botFree(ctx, old.Profile, id); err != nil {
			return nil, err
		}
	}

	// Claim the agent: of two restarts at once, one starts it.
	claimed := false
	a, err := s.update(ctx, id, func(a *avenv1.Agent) {
		if s.live(a) {
			return
		}
		claimed = true
		a.Status, a.StatusDetail = avenv1.AgentStatus_AGENT_STATUS_STARTING, detail
		a.StartedAtUnixMs = s.now().UnixMilli()
		a.EndedByRestart, a.EndedOnPurpose = false, false
		s.setStoppedBy(a, "")
		a.SetupWait = avenv1.AgentSetupWait_AGENT_SETUP_WAIT_UNSPECIFIED
		a.SkipPermissions = l.skip
		if !req.GetResume() {
			// A new conversation: the old id, transcript and reply are not its own.
			a.CliSessionId, a.TranscriptPath, a.LastMessage = "", "", ""
			if a.Name == "" {
				a.Title = ""
			}
		}
	})
	if err != nil {
		return nil, err
	}
	if !claimed {
		return nil, rpc.InvalidArgument("agent %s is already running", id)
	}
	if err := writeLaunch(l); err != nil {
		s.finish(context.WithoutCancel(ctx), id, old.SessionId, "failed to restart: "+err.Error(), avenv1.AgentStatus_AGENT_STATUS_ERROR, false)
		return nil, err
	}
	a, err = s.run(ctx, a, k, l, cwd, req.GetCols(), req.GetRows(), nil)
	if err != nil {
		return nil, err
	}
	// The ended session goes; the new one takes its place in clients.
	if old.SessionId != "" && old.SessionId != a.SessionId {
		if err := s.terms.Forget(old.SessionId); err != nil && !errors.Is(err, sessions.ErrNotFound) {
			return nil, err
		}
	}
	return a, nil
}

// resumeArgs turns a kind's launch argv into one that continues the CLI's
// conversation, and returns the status detail to show while it starts.
//
// Claude Code (checked against claude 2.1.335): `--resume <session id>`,
// which keeps the same session id; without a known id, `--continue`, the
// latest conversation in the cwd. Both go before --settings, which stays
// last (see compile).
//
// Codex: UNVERIFIED, from Codex's documentation; no codex binary was at
// hand. `codex resume [options] <id>`, or `--last` for the latest session.
// Aven does not learn Codex session ids yet, so it is always --last.
func resumeArgs(kind string, argv []string, sessionID string) ([]string, string) {
	argv = slices.Clone(argv)
	switch kind {
	case KindClaudeCode:
		add, detail := []string{"--resume", sessionID}, ""
		if sessionID == "" {
			add, detail = []string{"--continue"}, continueDetail
		}
		at := slices.Index(argv, "--settings")
		if at < 0 {
			at = len(argv)
		}
		return slices.Insert(argv, at, add...), detail
	case KindCodex:
		argv = slices.Insert(argv, 1, "resume")
		if sessionID != "" {
			return append(argv, sessionID), ""
		}
		return append(argv, "--last"), "Resuming the latest Codex session"
	}
	return argv, ""
}

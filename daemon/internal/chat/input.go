package chat

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/agents"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// The chat's input beyond text (write_session submit stays the plain path):
// images pasted into the agent's terminal as file paths, and the model,
// effort and permission mode set by driving the CLI.

const (
	// maxAttach bounds one attached image. Clients downscale to a 2000px
	// long edge first, which keeps a screenshot well under it.
	maxAttach = 8 << 20
	// maxAttachments bounds the images of one message.
	maxAttachments = 8
	// maxImageFrame bounds an image read_chat_image sends (frames are at
	// most 16 MB).
	maxImageFrame = 12 << 20
	// AttachMaxAge: attachments older than this are deleted.
	AttachMaxAge = 7 * 24 * time.Hour
)

var imageExt = map[string]string{"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp"}

// ReadImage answers read_chat_image.
func (s *Service) ReadImage(ctx context.Context, agentID string, index, part int) (*avenv1.ChatImageData, error) {
	a, err := s.agent(ctx, agentID)
	if err != nil {
		return nil, err
	}
	path := s.transcript(a, "")
	if path == "" {
		return nil, rpc.NotFound("agent %s has no transcript", agentID)
	}
	r := s.acquire(a.GetKind(), path)
	defer s.release(path)
	if _, err := r.Update(); err != nil {
		return nil, rpc.NotFound("transcript of agent %s cannot be read: %v", agentID, err)
	}
	data, mt, err := r.Image(index, part)
	if errors.Is(err, errNoImage) {
		return nil, rpc.NotFound("message %d has no image %d", index, part)
	}
	if err != nil {
		return nil, fmt.Errorf("reading image %d of message %d: %v", part, index, err)
	}
	if len(data) > maxImageFrame {
		return nil, rpc.FailedPrecondition("the image is %d MB, over the %d MB a client can fetch", len(data)>>20, maxImageFrame>>20)
	}
	return &avenv1.ChatImageData{MediaType: mt, Data: data}, nil
}

// live is the agent's terminal session, refused when it has none.
func live(a *avenv1.Agent) (string, error) {
	st := a.GetStatus()
	if a.GetSessionId() == "" || st == avenv1.AgentStatus_AGENT_STATUS_DONE || st == avenv1.AgentStatus_AGENT_STATUS_ERROR {
		return "", rpc.FailedPrecondition("agent %s has no running terminal", a.GetId())
	}
	return a.GetSessionId(), nil
}

// attachDir is where the session's attachments go.
func (s *Service) attachDir(sessionID string) string {
	return filepath.Join(s.opts.AttachDir, filepath.Base(sessionID))
}

// Attach answers attach_chat_image: it writes data to the session's
// attachments folder after checking it is an image.
func (s *Service) Attach(ctx context.Context, agentID string, data []byte) (*avenv1.ChatAttachment, error) {
	a, err := s.agent(ctx, agentID)
	if err != nil {
		return nil, err
	}
	sid, err := live(a)
	if err != nil {
		return nil, err
	}
	if len(data) == 0 {
		return nil, rpc.InvalidArgument("the image is empty")
	}
	if len(data) > maxAttach {
		return nil, rpc.InvalidArgument("the image is %.1f MB; at most %d MB", float64(len(data))/(1<<20), maxAttach>>20)
	}
	mt := imageType(data)
	if mt == "" {
		return nil, rpc.InvalidArgument("not a PNG, JPEG, GIF or WebP image")
	}
	dir := s.attachDir(sid)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, fmt.Errorf("creating %s: %v", dir, err)
	}
	var rnd [12]byte
	if _, err := rand.Read(rnd[:]); err != nil {
		return nil, fmt.Errorf("naming the image: %v", err)
	}
	path := filepath.Join(dir, hex.EncodeToString(rnd[:])+imageExt[mt])
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return nil, fmt.Errorf("saving the image: %v", err)
	}
	if _, err := f.Write(data); err != nil {
		f.Close()
		os.Remove(path)
		return nil, fmt.Errorf("saving the image: %v", err)
	}
	if err := f.Close(); err != nil {
		os.Remove(path)
		return nil, fmt.Errorf("saving the image: %v", err)
	}
	return &avenv1.ChatAttachment{Path: path, MediaType: mt}, nil
}

// Send answers send_agent_chat: the attachments' paths pasted into the
// agent's terminal, then the text and Enter.
func (s *Service) Send(ctx context.Context, agentID, text string, attachments []string) error {
	a, err := s.agent(ctx, agentID)
	if err != nil {
		return err
	}
	sid, err := live(a)
	if err != nil {
		return err
	}
	if strings.TrimSpace(text) == "" && len(attachments) == 0 {
		return rpc.InvalidArgument("nothing to send")
	}
	if len(attachments) > maxAttachments {
		return rpc.InvalidArgument("at most %d images per message", maxAttachments)
	}
	dir := s.attachDir(sid)
	for _, p := range attachments {
		clean := filepath.Clean(p)
		if !filepath.IsAbs(clean) || filepath.Dir(clean) != dir {
			return rpc.InvalidArgument("%s is not an attachment of this session", p)
		}
		if fi, err := os.Lstat(clean); err != nil || !fi.Mode().IsRegular() {
			return rpc.NotFound("attachment %s is gone", p)
		}
	}
	text = strings.TrimRight(text, "\r\n")
	// Text typed while a panel is open goes to the panel and is lost.
	if err := s.closePanel(ctx, a, sid); err != nil {
		return err
	}
	if err := s.terms.SubmitPastes(sid, attachments, []byte(text)); err != nil {
		return rpc.FailedPrecondition("typing into the terminal: %v", err)
	}
	return nil
}

var (
	modelRE = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._\-\[\]]{0,63}$`)
	efforts = map[string]bool{"low": true, "medium": true, "high": true, "xhigh": true, "max": true}
	perms   = map[string]bool{"default": true, "acceptEdits": true, "auto": true, "plan": true, "bypassPermissions": true}
	// Claude Code's answer to /model: "Set model to Sonnet 5.5 and saved…".
	setModelRE = regexp.MustCompile(`Set model to (.+?)(?: and | \(|$)`)
)

// override is a mode set from the chat that the transcript has not
// recorded yet (it does with the next request): shown until the
// transcript's own values change from base.
type override struct {
	model, effort, perm string
	base                [3]string
}

// SetMode answers set_agent_chat_mode for Claude Code: /model and /effort
// typed into its terminal, Shift+Tab pressed until its status line shows
// the permission mode.
func (s *Service) SetMode(ctx context.Context, agentID, model, effort, perm string) error {
	a, err := s.agent(ctx, agentID)
	if err != nil {
		return err
	}
	if a.GetKind() != kindClaude {
		return rpc.FailedPrecondition("%s's model is shown, not set, from the chat; change it in its terminal", a.GetKind())
	}
	sid, err := live(a)
	if err != nil {
		return err
	}
	switch a.GetStatus() {
	case avenv1.AgentStatus_AGENT_STATUS_WORKING, avenv1.AgentStatus_AGENT_STATUS_STARTING:
		return rpc.FailedPrecondition("agent %s is working; change it once it stops", agentID)
	case avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT:
		return rpc.FailedPrecondition("agent %s is waiting for an answer; answer it first", agentID)
	}
	if model != "" && !modelRE.MatchString(model) {
		return rpc.InvalidArgument("model %q is not a model name", model)
	}
	if effort != "" && !efforts[effort] {
		return rpc.InvalidArgument("effort %q is not low, medium, high, xhigh or max", effort)
	}
	if perm != "" && !perms[perm] {
		return rpc.InvalidArgument("permission mode %q is not default, acceptEdits, auto, plan or bypassPermissions", perm)
	}
	if _, draft, err := s.terms.UserInput(sid); err == nil && draft {
		return rpc.FailedPrecondition("the terminal holds unsent text; send or clear it first")
	}
	if err := s.closePanel(ctx, a, sid); err != nil {
		return err
	}
	var base [3]string
	if path := s.transcript(a, ""); path != "" {
		r := s.acquire(a.GetKind(), path)
		_, _ = r.Update()
		base[0], base[1], base[2] = r.Mode()
		s.release(path)
	}
	o := override{base: base}
	if model != "" {
		if err := s.terms.SubmitUser(sid, []byte("/model "+model)); err != nil {
			return rpc.FailedPrecondition("typing into the terminal: %v", err)
		}
		o.model = model
		// Its answer names the model as people say it ("Sonnet 5.5").
		if name := s.waitScreen(ctx, sid, func(text string) string {
			if m := setModelRE.FindStringSubmatch(lastLines(text, 12)); m != nil {
				return strings.TrimSpace(m[1])
			}
			return ""
		}); name != "" {
			o.model = name
		}
	}
	if effort != "" {
		if err := s.terms.SubmitUser(sid, []byte("/effort "+effort)); err != nil {
			return rpc.FailedPrecondition("typing into the terminal: %v", err)
		}
		o.effort = effort
		s.sleep(ctx, s.opts.ModeStep)
	}
	if perm != "" {
		if err := s.cyclePermission(ctx, sid, perm); err != nil {
			s.setOverride(agentID, o)
			return err
		}
		o.perm = perm
	}
	s.setOverride(agentID, o)
	return nil
}

func (s *Service) setOverride(agentID string, o override) {
	if o.model == "" && o.effort == "" && o.perm == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if old, ok := s.overrides[agentID]; ok && old.base == o.base {
		// Two changes before a request: keep the earlier fields not set again.
		o.model, o.effort, o.perm = or(o.model, old.model), or(o.effort, old.effort), or(o.perm, old.perm)
	}
	s.overrides[agentID] = o
}

func or(a, b string) string {
	if a != "" {
		return a
	}
	return b
}

// mode is what the chat shows for the agent: the transcript's values, with
// a change made from the chat until the transcript records its own.
func (s *Service) mode(agentID string, model, effort, perm string) (string, string, string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	o, ok := s.overrides[agentID]
	if !ok {
		return model, effort, perm
	}
	if [3]string{model, effort, perm} != o.base {
		delete(s.overrides, agentID)
		return model, effort, perm
	}
	return or(o.model, model), or(o.effort, effort), or(o.perm, perm)
}

// waitScreen reads the terminal's screen every ModeStep until find
// returns something, at most 8 times.
func (s *Service) waitScreen(ctx context.Context, sid string, find func(string) string) string {
	for range 8 {
		s.sleep(ctx, s.opts.ModeStep)
		if ctx.Err() != nil {
			return ""
		}
		if sc, err := s.terms.Screen(sid, 0); err == nil {
			if v := find(sc.Text); v != "" {
				return v
			}
		}
	}
	return ""
}

func (s *Service) sleep(ctx context.Context, d time.Duration) {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
	case <-t.C:
	}
}

// shiftTab is the key Claude Code cycles its permission mode with.
const shiftTab = "\x1b[Z"

// cyclePermission presses Shift+Tab until the status line shows want,
// reading the screen after each press; it stops after a full cycle.
func (s *Service) cyclePermission(ctx context.Context, sid, want string) error {
	read := func() string {
		sc, err := s.terms.Screen(sid, 0)
		if err != nil {
			return ""
		}
		return ScreenMode(sc.Text)
	}
	start := read()
	if start == want {
		return nil
	}
	for i := 0; i < 6; i++ {
		if err := s.terms.WriteUser(sid, []byte(shiftTab)); err != nil {
			return rpc.FailedPrecondition("typing into the terminal: %v", err)
		}
		s.sleep(ctx, s.opts.ModeStep)
		if ctx.Err() != nil {
			return ctx.Err()
		}
		now := read()
		if now == want {
			return nil
		}
		if i > 0 && now == start {
			break
		}
	}
	return rpc.FailedPrecondition("%s is not in this Claude Code's Shift+Tab cycle; it stays in %s", modeName(want), modeName(start))
}

// allowSkipFlag makes bypassPermissions available in Claude Code's
// Shift+Tab cycle without starting in it.
const allowSkipFlag = "--allow-dangerously-skip-permissions"

// skipAvailable reports whether Claude Code agent a has bypassPermissions
// in its Shift+Tab cycle: it was started with the skip flag (or
// --permission-mode bypassPermissions) or the allow flag, or it is in
// that mode now. A profile's extra_args are not in a.Argv; they are not
// checked.
func skipAvailable(a *avenv1.Agent, perm string) bool {
	return a.GetSkipPermissions() || perm == "bypassPermissions" ||
		agents.SkipsPermissions(agents.ClaudeSkipPermissionsFlag, a.GetArgv()) || slices.Contains(a.GetArgv(), allowSkipFlag)
}

// ScreenMode reads Claude Code's permission mode from its status line
// ("⏵⏵ accept edits on (shift+tab to cycle)", "⏸ manual mode on",
// "⏸ plan mode on"); none of them is the default mode.
func ScreenMode(text string) string {
	tail := strings.ToLower(lastLines(text, 6))
	switch {
	case strings.Contains(tail, "accept edits on"):
		return "acceptEdits"
	case strings.Contains(tail, "auto mode on"):
		return "auto"
	case strings.Contains(tail, "plan mode on"):
		return "plan"
	case strings.Contains(tail, "bypass permissions on"):
		return "bypassPermissions"
	}
	return "default"
}

func modeName(m string) string {
	switch m {
	case "default":
		return "Ask (manual)"
	case "acceptEdits":
		return "Edits"
	case "auto":
		return "Auto"
	case "plan":
		return "Plan"
	case "bypassPermissions":
		return "Skip permissions"
	}
	return fmt.Sprintf("%q", m)
}

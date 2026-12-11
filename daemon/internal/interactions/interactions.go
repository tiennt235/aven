// Package interactions keeps who acted on which terminal, agent or
// dispatch, for the project graph (proto: Interaction). Agent-CLI
// commands, the Telegram bridge and Ask Aven record here; each record is
// published on the event bus and kept in a bounded in-memory ring per
// project, which list_interactions returns when a graph opens. Nothing is
// stored on disk, and no typed text or message body is kept: a record
// holds ids, a verb, a time and at most a short one-line preview.
package interactions

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// PerProject is how many interactions each project keeps.
const PerProject = 500

// MaxPreview is the longest preview, in characters.
const MaxPreview = 80

// Lookup resolves the worktrees and project of a record's parties. Any
// func may be nil; an unknown id resolves to "".
type Lookup struct {
	SessionWorktree func(id string) string
	AgentWorktree   func(ctx context.Context, id string) string
	WorktreeProject func(ctx context.Context, id string) string
}

// Recorder is safe for concurrent use. A nil *Recorder records nothing,
// so services can hold one optionally.
type Recorder struct {
	bus    *events.Bus
	lookup Lookup
	now    func() time.Time

	mu    sync.Mutex
	seq   uint64
	rings map[string][]*avenv1.Interaction
}

// New returns a recorder publishing on bus (nil: no events).
func New(bus *events.Bus, lookup Lookup) *Recorder {
	return &Recorder{bus: bus, lookup: lookup, now: time.Now, rings: map[string][]*avenv1.Interaction{}}
}

// SetNow replaces the clock (tests).
func (r *Recorder) SetNow(now func() time.Time) { r.now = now }

// Record fills in the id, time, worktrees and project of in, keeps it in
// the ring of the target's project (and of the caller's when that is
// another), and publishes it. A record whose project cannot be resolved
// is published but not kept. It returns the recorded copy, or nil.
func (r *Recorder) Record(ctx context.Context, in *avenv1.Interaction) *avenv1.Interaction {
	if r == nil || in == nil || in.GetVerb() == avenv1.InteractionVerb_INTERACTION_VERB_UNSPECIFIED {
		return nil
	}
	it := &avenv1.Interaction{
		Source: in.GetSource(), Verb: in.GetVerb(),
		CallerSessionId: in.GetCallerSessionId(), CallerAgentId: in.GetCallerAgentId(), CallerWorktreeId: in.GetCallerWorktreeId(),
		TargetSessionId: in.GetTargetSessionId(), TargetAgentId: in.GetTargetAgentId(), TargetDispatchId: in.GetTargetDispatchId(),
		TargetWorktreeId: in.GetTargetWorktreeId(),
		MessageType:      in.GetMessageType(), MessageId: in.GetMessageId(),
		Preview: Preview(in.GetPreview()),
	}
	if it.CallerWorktreeId == "" {
		it.CallerWorktreeId = r.worktreeOf(ctx, it.GetCallerSessionId(), it.GetCallerAgentId())
	}
	if it.TargetWorktreeId == "" {
		it.TargetWorktreeId = r.worktreeOf(ctx, it.GetTargetSessionId(), it.GetTargetAgentId())
	}
	targetProject := r.projectOf(ctx, it.GetTargetWorktreeId())
	callerProject := r.projectOf(ctx, it.GetCallerWorktreeId())
	it.ProjectId = targetProject
	if it.ProjectId == "" {
		it.ProjectId = callerProject
	}

	r.mu.Lock()
	r.seq++
	it.Id = fmt.Sprintf("int_%d", r.seq)
	it.AtUnixMs = r.now().UnixMilli()
	for _, p := range distinct(targetProject, callerProject) {
		ring := append(r.rings[p], it)
		if len(ring) > PerProject {
			// Copy down so the dropped records are not kept alive by the
			// backing array.
			ring = append([]*avenv1.Interaction(nil), ring[len(ring)-PerProject:]...)
		}
		r.rings[p] = ring
	}
	r.mu.Unlock()

	if r.bus != nil {
		r.bus.Publish(&avenv1.Event{Kind: &avenv1.Event_Interaction{Interaction: it}})
	}
	return it
}

// List returns a project's interactions, oldest first; projectID empty
// lists every project's, each once. limit > 0 keeps the newest limit.
func (r *Recorder) List(projectID string, limit int) []*avenv1.Interaction {
	if r == nil {
		return nil
	}
	r.mu.Lock()
	var out []*avenv1.Interaction
	if projectID != "" {
		out = append(out, r.rings[projectID]...)
	} else {
		seen := map[string]bool{}
		for _, ring := range r.rings {
			for _, it := range ring {
				if !seen[it.GetId()] {
					seen[it.GetId()] = true
					out = append(out, it)
				}
			}
		}
		sort.Slice(out, func(i, j int) bool { return seqOf(out[i]) < seqOf(out[j]) })
	}
	r.mu.Unlock()
	if limit > 0 && len(out) > limit {
		out = out[len(out)-limit:]
	}
	return out
}

// Forget drops a project's ring (the project was removed).
func (r *Recorder) Forget(projectID string) {
	if r == nil {
		return
	}
	r.mu.Lock()
	delete(r.rings, projectID)
	r.mu.Unlock()
}

// Register serves list_interactions.
func (r *Recorder) Register(s *rpc.Server) {
	s.Unary("list_interactions", func(_ context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetListInteractions()
		list := r.List(req.GetProjectId(), int(req.GetLimit()))
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_InteractionList{InteractionList: &avenv1.InteractionList{Interactions: list}}}, nil
	})
}

func (r *Recorder) worktreeOf(ctx context.Context, sessionID, agentID string) string {
	if sessionID != "" && r.lookup.SessionWorktree != nil {
		if wt := r.lookup.SessionWorktree(sessionID); wt != "" {
			return wt
		}
	}
	if agentID != "" && r.lookup.AgentWorktree != nil {
		return r.lookup.AgentWorktree(ctx, agentID)
	}
	return ""
}

func (r *Recorder) projectOf(ctx context.Context, worktreeID string) string {
	if worktreeID == "" || r.lookup.WorktreeProject == nil {
		return ""
	}
	return r.lookup.WorktreeProject(ctx, worktreeID)
}

func distinct(a, b string) []string {
	switch {
	case a == "" && b == "":
		return nil
	case a == "" || a == b:
		return []string{b}
	case b == "":
		return []string{a}
	}
	return []string{a, b}
}

func seqOf(it *avenv1.Interaction) uint64 {
	var n uint64
	_, _ = fmt.Sscanf(it.GetId(), "int_%d", &n)
	return n
}

// Preview makes s one line of at most MaxPreview characters: control
// characters and escape sequences dropped, runs of white space made one
// space, an ellipsis when cut.
func Preview(s string) string {
	var b strings.Builder
	space := false
	for i := 0; i < len(s); {
		c, size := utf8.DecodeRuneInString(s[i:])
		i += size
		switch {
		case c == 0x1b:
			// ESC [ ... final byte, or ESC and one more character.
			if i < len(s) && s[i] == '[' {
				i++
				for i < len(s) && (s[i] < 0x40 || s[i] > 0x7e) {
					i++
				}
			}
			if i < len(s) {
				i++
			}
			continue
		case c == utf8.RuneError && size <= 1:
			continue
		case unicode.IsSpace(c):
			space = b.Len() > 0
			continue
		case unicode.IsControl(c) || unicode.Is(unicode.Cf, c):
			continue
		}
		if space {
			b.WriteByte(' ')
			space = false
		}
		b.WriteRune(c)
	}
	out := b.String()
	if utf8.RuneCountInString(out) <= MaxPreview {
		return out
	}
	runes := []rune(out)
	return strings.TrimRight(string(runes[:MaxPreview-1]), " ") + "…"
}

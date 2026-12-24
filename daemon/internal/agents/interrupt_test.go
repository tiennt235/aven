package agents

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// screenTerms adds what reads a message Claude Code put back.
type screenTerms struct {
	*fakeTerms
	screen string
	drafts []string
}

func (f *screenTerms) Screen(string, int) (sessions.Screen, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return sessions.Screen{Text: f.screen}, nil
}

func (f *screenTerms) MarkDraft(id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.drafts = append(f.drafts, id)
}

// claudeHome is a Claude Code config folder with one session.
type claudeHome struct {
	t          *testing.T
	dir        string
	transcript string
}

func newClaudeHome(t *testing.T) *claudeHome {
	h := &claudeHome{t: t, dir: t.TempDir()}
	h.transcript = filepath.Join(h.dir, "projects", "-wt", "s-1.jsonl")
	for _, d := range []string{filepath.Dir(h.transcript), filepath.Join(h.dir, "sessions")} {
		if err := os.MkdirAll(d, 0o700); err != nil {
			t.Fatal(err)
		}
	}
	h.record(`{"type":"mode"}`)
	return h
}

// status writes the session file as Claude Code 2.1.355 does.
func (h *claudeHome) status(st string, at time.Time) {
	h.t.Helper()
	b := fmt.Sprintf(`{"pid":7,"sessionId":"s-1","kind":"interactive","status":%q,"updatedAt":%d,"statusUpdatedAt":%[2]d}`, st, at.UnixMilli())
	if err := os.WriteFile(filepath.Join(h.dir, "sessions", "7.json"), []byte(b), 0o600); err != nil {
		h.t.Fatal(err)
	}
}

func (h *claudeHome) record(line string) {
	h.t.Helper()
	f, err := os.OpenFile(h.transcript, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		h.t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString(line + "\n"); err != nil {
		h.t.Fatal(err)
	}
}

func (h *claudeHome) marker(at time.Time) {
	h.record(fmt.Sprintf(`{"type":"user","uuid":"m","timestamp":%q,"message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user for tool use]"}]}}`, at.UTC().Format(time.RFC3339Nano)))
	h.record(`{"type":"last-prompt","lastPrompt":"go","leafUuid":"m"}`)
}

func TestInterrupt(t *testing.T) {
	fakeCLIs(t, "claude")
	W, N, I := avenv1.AgentStatus_AGENT_STATUS_WORKING, avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT, avenv1.AgentStatus_AGENT_STATUS_IDLE
	later := func() time.Time { return time.Now().Add(5 * time.Millisecond) }
	const ask = `{"tool_name":"Bash","tool_input":{"command":"ls"}}`
	for _, c := range []struct {
		name string
		do   func(h *claudeHome, hook func(ev, payload string))
		want avenv1.AgentStatus
	}{
		{"a tool call", func(h *claudeHome, hook func(string, string)) {
			hook("PreToolUse", `{}`)
			h.marker(later())
			h.status("idle", later())
		}, I},
		{"taken back: nothing in the transcript", func(h *claudeHome, _ func(string, string)) { h.status("idle", later()) }, I},
		{"background commands run on", func(h *claudeHome, _ func(string, string)) { h.status("shell", later()) }, I},
		{"a permission prompt", func(h *claudeHome, hook func(string, string)) {
			hook("PermissionRequest", ask)
			h.status("idle", later())
		}, I},
		{"no session file (another CLI version)", func(h *claudeHome, _ func(string, string)) { h.marker(later()) }, I},
		{"a background sub-agent runs on", func(h *claudeHome, _ func(string, string)) {
			h.status("busy", later())
			h.marker(later())
		}, I},

		{"working", func(h *claudeHome, _ func(string, string)) { h.status("busy", later()) }, W},
		{"no session file, no marker", func(*claudeHome, func(string, string)) {}, W},
		{"idle from before the turn", func(h *claudeHome, _ func(string, string)) { h.status("idle", time.Now().Add(-time.Minute)) }, W},
		{"a marker from before the turn", func(h *claudeHome, _ func(string, string)) { h.marker(time.Now().Add(-time.Minute)) }, W},
		{"a queued message follows", func(h *claudeHome, _ func(string, string)) {
			h.status("busy", later())
			h.marker(later())
			h.record(`{"type":"user","uuid":"q","timestamp":"2026-12-22T08:39:11Z","promptSource":"queued","message":{"role":"user","content":"BANANA"}}`)
		}, W},
		{"another session's file", func(h *claudeHome, _ func(string, string)) {
			b := fmt.Sprintf(`{"sessionId":"s-2","status":"idle","statusUpdatedAt":%d}`, later().UnixMilli())
			_ = os.WriteFile(filepath.Join(h.dir, "sessions", "8.json"), []byte(b), 0o600)
		}, W},
		{"a permission prompt waits", func(h *claudeHome, hook func(string, string)) {
			h.marker(later())
			hook("PermissionRequest", ask)
			h.status("waiting", later())
		}, N},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			f.svc.interruptEvery = 40 * time.Millisecond
			h := newClaudeHome(t)
			ctx := context.Background()
			a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
			hook := func(ev, payload string) {
				t.Helper()
				if err := f.svc.ReportHook(ctx, a.Id, ev, []byte(payload)); err != nil {
					t.Fatal(err)
				}
			}
			hook("SessionStart", fmt.Sprintf(`{"session_id":"s-1","transcript_path":%q}`, h.transcript))
			hook("UserPromptSubmit", `{"prompt":"go"}`)
			c.do(h, hook)
			if c.want == I {
				if got := f.waitStatus(t, a.Id, I); got.StatusDetail != InterruptedDetail {
					t.Fatalf("detail %q", got.StatusDetail)
				}
				// The next prompt works again, whatever the old turn left.
				hook("UserPromptSubmit", `{"prompt":"on"}`)
				h.status("busy", later())
			}
			time.Sleep(250 * time.Millisecond)
			want := c.want
			if want == I {
				want = W
			}
			if got, _ := f.svc.Get(ctx, a.Id); got.Status != want {
				t.Fatalf("status %v (%s), want %v", got.Status, got.StatusDetail, want)
			}
		})
	}
}

// Claude Code puts a message taken back in its input line: the terminal
// then holds a draft. A suggestion shown there is none.
func TestInterruptTakenBackIsDraft(t *testing.T) {
	fakeCLIs(t, "claude")
	for _, c := range []struct {
		name, screen string
		marker, want bool
	}{
		{"taken back", "❯ hi\n● hello\n────\n❯ say QUICKSTOP\n────\n  ⏵⏵ auto mode on", false, true},
		{"a long paste, folded", "❯ hi\n● hello\n────\n❯ [Pasted text #2 +11 lines]\n────\n  ⏵⏵ auto mode on", false, true},
		{"several lines, more after", "❯ hi\n● hello\n────\n❯ say\n    QUICKSTOP\n  and more\n────", false, true},
		{"several lines, wrapped", "❯ hi\n● hello\n────\n❯ say\n    QUICKSTOP\n────", false, true},
		{"suggestion", "❯ say QUICKSTOP\n────\n❯ run the sleep command again\n────", false, false},
		{"empty line", "❯ say QUICKSTOP\n────\n❯ \n────", false, false},
		{"after part of the reply", "❯ say QUICKSTOP\n────", true, false},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			f.svc.interruptEvery = 10 * time.Millisecond
			terms := &screenTerms{fakeTerms: f.terms, screen: c.screen}
			f.svc.terms = terms
			h := newClaudeHome(t)
			ctx := context.Background()
			a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
			_ = f.svc.ReportHook(ctx, a.Id, "SessionStart", []byte(fmt.Sprintf(`{"session_id":"s-1","transcript_path":%q}`, h.transcript)))
			_ = f.svc.ReportHook(ctx, a.Id, "UserPromptSubmit", []byte(`{}`))
			if c.marker {
				h.marker(time.Now().Add(5 * time.Millisecond))
			}
			h.record(`{"type":"last-prompt","lastPrompt":"say QUICKSTOP","leafUuid":"x"}`)
			h.status("idle", time.Now().Add(5*time.Millisecond))
			f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_IDLE)
			time.Sleep(50 * time.Millisecond)
			terms.mu.Lock()
			defer terms.mu.Unlock()
			if got := slices.Contains(terms.drafts, a.SessionId); got != c.want {
				t.Fatalf("draft %v, want %v", got, c.want)
			}
		})
	}
}

// Claude Code may record the prompt it took back, or draw it, after the
// agent turned idle: until then the last prompt is the one before, here of
// a turn stopped earlier.
func TestInterruptTakenBackRecordedLate(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	f.svc.interruptEvery = 10 * time.Millisecond
	terms := &screenTerms{fakeTerms: f.terms, screen: "❯ Run: sleep 60\n────\n❯ say QUICKSTOP\n────"}
	f.svc.terms = terms
	h := newClaudeHome(t)
	ctx := context.Background()
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	_ = f.svc.ReportHook(ctx, a.Id, "SessionStart", []byte(fmt.Sprintf(`{"session_id":"s-1","transcript_path":%q}`, h.transcript)))
	h.record(`{"type":"last-prompt","lastPrompt":"Run: sleep 60","leafUuid":"x"}`)
	_ = f.svc.ReportHook(ctx, a.Id, "UserPromptSubmit", []byte(`{}`))
	h.status("idle", time.Now().Add(5*time.Millisecond))
	f.waitStatus(t, a.Id, avenv1.AgentStatus_AGENT_STATUS_IDLE)
	marked := func() bool {
		terms.mu.Lock()
		defer terms.mu.Unlock()
		return slices.Contains(terms.drafts, a.SessionId)
	}
	time.Sleep(50 * time.Millisecond)
	if marked() {
		t.Fatal("marked by the prompt before")
	}
	h.record(`{"type":"last-prompt","lastPrompt":"say QUICKSTOP","leafUuid":"y"}`)
	for i := 0; !marked(); i++ {
		if i > 200 {
			t.Fatal("never marked as a draft")
		}
		time.Sleep(10 * time.Millisecond)
	}
}

// The last prompt recorded is the one of a turn stopped before; the message
// sent since is what the input line holds.
func TestLastPrompts(t *testing.T) {
	recorded, sent := lastPrompts([]byte(`{"type":"last-prompt","lastPrompt":"Run: sleep 60"}
{"type":"user","promptSource":"typed","message":{"role":"user","content":"\n<pasted_content id=\"4a9e\">\nsay\n  QUICKSTOP\n</pasted_content id=\"4a9e\">"}}
{"type":"user","promptSource":"system","message":{"role":"user","content":"<task-notification>"}}
{"type":"user","message":{"role":"user","content":[{"type":"text","text":"[Request interrupted by user]"}]}}
`))
	if recorded != "Run: sleep 60" || !inputHolds("❯ say\n    QUICKSTOP\n────", sent) {
		t.Fatalf("recorded %q, sent %q", recorded, sent)
	}
}

// An agent interrupted while the daemon was replaced (or stuck WORKING
// since before the daemon knew of interrupts) turns idle after it.
func TestInterruptAcrossHandoff(t *testing.T) {
	fakeCLIs(t, "claude")
	f := newFixture(t)
	f.svc.interruptEvery = time.Hour
	h := newClaudeHome(t)
	ctx := context.Background()
	a := f.start(t, &avenv1.StartAgentRequest{WorktreeId: "wt", Kind: KindClaudeCode})
	_ = f.svc.ReportHook(ctx, a.Id, "SessionStart", []byte(fmt.Sprintf(`{"session_id":"s-1","transcript_path":%q}`, h.transcript)))
	_ = f.svc.ReportHook(ctx, a.Id, "UserPromptSubmit", []byte(`{}`))
	f.svc.Shutdown()
	st, err := f.svc.Handoff(ctx)
	if err != nil {
		t.Fatal(err)
	}
	h.status("idle", time.Now().Add(5*time.Millisecond))
	terms := newFakeTerms()
	terms.outs[a.SessionId] = make(chan sessions.Output, 16)
	svc, err := New(ctx, f.db, f.bus, terms, Options{DataDir: f.data, Resume: st})
	if err != nil {
		t.Fatal(err)
	}
	waitFor(t, svc, a.Id, avenv1.AgentStatus_AGENT_STATUS_IDLE)
	terms.exit(a.SessionId, 0)
	waitFor(t, svc, a.Id, avenv1.AgentStatus_AGENT_STATUS_DONE)
}

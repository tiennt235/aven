package interactions

import (
	"context"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/events"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Two projects: wt_a1, wt_a2 in prj_a; wt_b in prj_b.
func testLookup() Lookup {
	sess := map[string]string{"ses_a1": "wt_a1", "ses_a2": "wt_a2", "ses_b": "wt_b"}
	agents := map[string]string{"agt_a2": "wt_a2"}
	proj := map[string]string{"wt_a1": "prj_a", "wt_a2": "prj_a", "wt_b": "prj_b"}
	return Lookup{
		SessionWorktree: func(id string) string { return sess[id] },
		AgentWorktree:   func(_ context.Context, id string) string { return agents[id] },
		WorktreeProject: func(_ context.Context, id string) string { return proj[id] },
	}
}

func TestRecordFillsAndPublishes(t *testing.T) {
	bus := events.New()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	sub := bus.Subscribe(ctx)
	r := New(bus, testLookup())
	r.SetNow(func() time.Time { return time.UnixMilli(1700) })
	got := r.Record(ctx, &avenv1.Interaction{
		Source: avenv1.InteractionSource_INTERACTION_SOURCE_AGENT, Verb: avenv1.InteractionVerb_INTERACTION_VERB_TYPED,
		CallerSessionId: "ses_a1", TargetAgentId: "agt_a2",
	})
	if got.GetId() != "int_1" || got.GetAtUnixMs() != 1700 {
		t.Fatalf("id/time: %v", got)
	}
	if got.GetCallerWorktreeId() != "wt_a1" || got.GetTargetWorktreeId() != "wt_a2" || got.GetProjectId() != "prj_a" {
		t.Fatalf("resolved: %v", got)
	}
	select {
	case e := <-sub:
		if e.GetInteraction().GetId() != "int_1" {
			t.Fatalf("event: %v", e)
		}
	case <-time.After(time.Second):
		t.Fatal("no event")
	}
	if list := r.List("prj_a", 0); len(list) != 1 || list[0].GetId() != "int_1" {
		t.Fatalf("list: %v", list)
	}
}

func TestRecordAcrossProjectsKeepsBoth(t *testing.T) {
	r := New(nil, testLookup())
	ctx := context.Background()
	r.Record(ctx, &avenv1.Interaction{Verb: avenv1.InteractionVerb_INTERACTION_VERB_OPENED, CallerSessionId: "ses_a1", TargetSessionId: "ses_b"})
	r.Record(ctx, &avenv1.Interaction{Verb: avenv1.InteractionVerb_INTERACTION_VERB_TYPED, CallerSessionId: "ses_a1", TargetSessionId: "ses_a2"})
	if got := r.List("prj_b", 0); len(got) != 1 || got[0].GetProjectId() != "prj_b" {
		t.Fatalf("prj_b: %v", got)
	}
	if got := r.List("prj_a", 0); len(got) != 2 {
		t.Fatalf("prj_a: %v", got)
	}
	// Every project's, each once, oldest first.
	all := r.List("", 0)
	if len(all) != 2 || all[0].GetId() != "int_1" || all[1].GetId() != "int_2" {
		t.Fatalf("all: %v", all)
	}
	if got := r.List("", 1); len(got) != 1 || got[0].GetId() != "int_2" {
		t.Fatalf("limit: %v", got)
	}
}

func TestRingIsBounded(t *testing.T) {
	r := New(nil, testLookup())
	ctx := context.Background()
	for i := 0; i < PerProject+25; i++ {
		r.Record(ctx, &avenv1.Interaction{Verb: avenv1.InteractionVerb_INTERACTION_VERB_TYPED, TargetSessionId: "ses_a1"})
	}
	list := r.List("prj_a", 0)
	if len(list) != PerProject {
		t.Fatalf("kept %d, want %d", len(list), PerProject)
	}
	if list[0].GetId() != "int_26" || list[len(list)-1].GetId() != "int_525" {
		t.Fatalf("kept the wrong ones: %s … %s", list[0].GetId(), list[len(list)-1].GetId())
	}
}

func TestUnknownProjectNotKept(t *testing.T) {
	r := New(nil, testLookup())
	if it := r.Record(context.Background(), &avenv1.Interaction{Verb: avenv1.InteractionVerb_INTERACTION_VERB_TYPED, TargetSessionId: "ses_gone"}); it == nil {
		t.Fatal("not recorded")
	}
	if got := r.List("", 0); len(got) != 0 {
		t.Fatalf("kept: %v", got)
	}
	// No verb: nothing.
	if it := r.Record(context.Background(), &avenv1.Interaction{TargetSessionId: "ses_a1"}); it != nil {
		t.Fatalf("recorded without a verb: %v", it)
	}
	var nilRec *Recorder
	if nilRec.Record(context.Background(), &avenv1.Interaction{Verb: avenv1.InteractionVerb_INTERACTION_VERB_TYPED}) != nil || nilRec.List("", 0) != nil {
		t.Fatal("nil recorder recorded")
	}
}

func TestPreview(t *testing.T) {
	cases := map[string]string{
		"Run the full auth suite?":        "Run the full auth suite?",
		"  two\n\tlines  ":                "two lines",
		"\x1b[31mred\x1b[0m and \x07bell": "red and bell",
		"zero​width":                      "zerowidth",
		strings.Repeat("a", 100):          strings.Repeat("a", 79) + "…",
		"Tiếng Việt có dấu":               "Tiếng Việt có dấu",
	}
	for in, want := range cases {
		if got := Preview(in); got != want {
			t.Errorf("Preview(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestListInteractionsHandler(t *testing.T) {
	r := New(nil, testLookup())
	r.Record(context.Background(), &avenv1.Interaction{Verb: avenv1.InteractionVerb_INTERACTION_VERB_READ_SCREEN, Source: avenv1.InteractionSource_INTERACTION_SOURCE_ASSISTANT, TargetSessionId: "ses_b"})
	r.Record(context.Background(), &avenv1.Interaction{Verb: avenv1.InteractionVerb_INTERACTION_VERB_TYPED, TargetSessionId: "ses_a1"})
	srv := rpc.NewTestServer(t)
	r.Register(srv)
	c := rpc.StartTest(t, srv)
	f := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListInteractions{ListInteractions: &avenv1.ListInteractionsRequest{ProjectId: "prj_b"}}})
	list := f.GetInteractionList().GetInteractions()
	if len(list) != 1 || list[0].GetVerb() != avenv1.InteractionVerb_INTERACTION_VERB_READ_SCREEN || list[0].GetSource() != avenv1.InteractionSource_INTERACTION_SOURCE_ASSISTANT {
		t.Fatalf("list: %v", f)
	}
	f = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListInteractions{ListInteractions: &avenv1.ListInteractionsRequest{}}})
	if n := len(f.GetInteractionList().GetInteractions()); n != 2 {
		t.Fatalf("all: %d", n)
	}
}

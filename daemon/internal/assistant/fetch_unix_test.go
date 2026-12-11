//go:build !windows

package assistant

import (
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// The run follows the settings: web off removes the web tools and the
// permission prompt tool, and the prompt says there is no web.
func TestWebOffRunArgs(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	off, mode := false, FetchOff
	if f := h.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAssistantSettings{SetAssistantSettings: &avenv1.SetAssistantSettingsRequest{WebSearch: &off, WebFetch: &mode}}}); f.GetError() != nil {
		t.Fatal(f.GetError())
	}
	_, _ = h.events(h.send("", "hi"))
	args := readArgs(t, h.dir)
	joined := strings.Join(args, " ")
	if v, _ := flagValue(args, "--tools"); v != "" || strings.Contains(joined, "--permission-prompt-tool") || strings.Contains(joined, "WebSearch") {
		t.Errorf("web off args %q", joined)
	}
	sys, _ := flagValue(args, "--system-prompt")
	if !strings.Contains(sys, "browse the web") {
		t.Errorf("web off prompt %q", sys)
	}
}

// The whole path: the CLI asks through `avend mcp`, the card arrives in
// the run's stream, Allow answers the CLI and the turn ends.
func TestFetchCardInStream(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	id := h.send("", `OBEY approve_web_fetch {"tool_name":"WebFetch","input":{"url":"https://example.com/docs","prompt":"the title"}}`)
	var card *avenv1.AssistantAction
	for card == nil {
		f := h.c.Next(id)
		if f.End {
			t.Fatalf("stream ended without a card: %v", f)
		}
		if a := f.GetAssistantEvent().GetAction(); a != nil {
			card = a
		}
	}
	if card.Tool != "web_fetch" || card.Status != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_PENDING || card.Title != "Open example.com/docs?" {
		t.Fatalf("card %v", card)
	}
	if f := h.resolveFetch(card.Id, true, false); f.GetError() != nil {
		t.Fatal(f.GetError())
	}
	evs, _ := h.events(id)
	_, _, _, done, errMsg := kinds(evs)
	if errMsg != "" || done == nil {
		t.Fatalf("events %v", evs)
	}
}

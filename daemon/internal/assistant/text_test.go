package assistant

import (
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestSessionText(t *testing.T) {
	// A daemon that renders: its text as it is.
	o := &avenv1.SessionOutput{Rendered: true, Text: "  Accessing workspace:\n\n  ❯ 1. Yes"}
	if got := SessionText(o); got != o.Text {
		t.Errorf("rendered: %q", got)
	}
	// One that predates rendering: the raw bytes, escapes stripped.
	o = &avenv1.SessionOutput{Data: []byte("\x1b[1mbold\x1b[0m\r\nnext\r\n")}
	if got := SessionText(o); got != "bold\nnext" {
		t.Errorf("raw: %q", got)
	}
}

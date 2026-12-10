package handoff

import (
	"io"
	"log/slog"
	"testing"
)

func testLog(*testing.T) *slog.Logger { return slog.New(slog.NewTextHandler(io.Discard, nil)) }

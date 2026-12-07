package knowledge

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// TestRealTranscriptTiming lists this machine's real transcripts and logs
// how long it takes, cold and with a warm summary cache. It only reads.
// Run: AVEN_REAL_TRANSCRIPTS=$HOME AVEN_REAL_CWD="<dir> ..." go test -run RealTranscript -v
func TestRealTranscriptTiming(t *testing.T) {
	home := os.Getenv("AVEN_REAL_TRANSCRIPTS")
	if home == "" {
		t.Skip("set AVEN_REAL_TRANSCRIPTS to a home directory to time real transcripts")
	}
	t.Setenv("CLAUDE_CONFIG_DIR", filepath.Join(home, ".claude"))
	t.Setenv("CODEX_HOME", filepath.Join(home, ".codex"))
	for _, cwd := range append([]string{""}, strings.Fields(os.Getenv("AVEN_REAL_CWD"))...) {
		s := &Service{}
		for _, pass := range []string{"cold", "warm", "after 10s"} {
			if pass == "after 10s" {
				time.Sleep(10 * time.Second) // background counts finish
			}
			start := time.Now()
			got, err := s.ListTranscripts(context.Background(), &avenv1.ListTranscriptsRequest{Cwd: cwd})
			if err != nil {
				t.Fatal(err)
			}
			elapsed := time.Since(start)
			msgs, uncounted := 0, 0
			for _, x := range got {
				msgs += int(x.MessageCount)
				if x.MessageCount == 0 {
					uncounted++
				}
			}
			t.Logf("cwd=%q %s: %v, %d transcripts (%d not counted yet), %d messages", cwd, pass, elapsed.Round(time.Millisecond), len(got), uncounted, msgs)
		}
	}
}

package knowledge

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// TestRealDistill runs a real distill with the user's own agent CLI on
// testdata/obsidian-sample (a two-note vault and a chat), saves the draft
// into a scratch copy of the vault and writes the draft, the notes and the
// lint results to $AVEN_REAL_DISTILL. It spends the user's subscription,
// so it only runs when asked:
//
//	AVEN_REAL_DISTILL=/tmp/out go test -run RealDistill -v -timeout 10m
//
// AVEN_REAL_KIND=codex runs Codex instead of Claude Code.
func TestRealDistill(t *testing.T) {
	out := os.Getenv("AVEN_REAL_DISTILL")
	if out == "" {
		t.Skip("set AVEN_REAL_DISTILL to an output folder to run a real distill")
	}
	kind := os.Getenv("AVEN_REAL_KIND")
	if kind == "" {
		kind = kindClaude
	}
	// TestMain points the CLIs at empty homes; use the user's own logins.
	for _, k := range []string{"CLAUDE_CONFIG_DIR", "CODEX_HOME"} {
		if v, ok := os.LookupEnv(k); ok {
			os.Unsetenv(k)
			t.Cleanup(func() { os.Setenv(k, v) })
		}
	}
	if err := os.MkdirAll(out, 0o755); err != nil {
		t.Fatal(err)
	}
	vault := filepath.Join(out, "vault")
	os.RemoveAll(vault)
	if err := exec.Command("cp", "-R", filepath.Join("testdata", "obsidian-sample", "vault"), vault).Run(); err != nil {
		t.Fatal(err)
	}
	chat := read(t, filepath.Join("testdata", "obsidian-sample", "chat.txt"))

	f := newFixture(t, "")
	f.svc.distillTimeout = 8 * time.Minute
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: vault}})
	// Straight to the service: the test RPC client waits only 10s a frame.
	start := time.Now()
	d, err := f.svc.Distill(context.Background(), &avenv1.DistillRequest{
		VaultId: v.Id, Kind: kind,
		Sources: []*avenv1.DistillSource{{Kind: &avenv1.DistillSource_Text{Text: &avenv1.TextSource{Label: "pasted chat", Text: chat}}}},
	})
	if err != nil {
		t.Fatalf("distill: %v", err)
	}
	t.Logf("%s distilled in %v", kind, time.Since(start).Round(time.Second))
	raw, _ := json.MarshalIndent(d, "", "  ")
	write(t, filepath.Join(out, "draft.json"), string(raw))

	var report strings.Builder
	for i, n := range d.Notes {
		write(t, filepath.Join(out, "notes", filepath.Base(n.Path)), n.Markdown)
		report.WriteString("## " + n.Path + "\n")
		if len(n.Lint) == 0 {
			report.WriteString("lint: clean\n")
		}
		for _, x := range n.Lint {
			report.WriteString("lint: L" + strconv.Itoa(int(x.Line)) + " " + x.Code + map[bool]string{true: " (fixable)", false: ""}[x.Fixable] + ": " + x.Message + "\n")
		}
		t.Logf("note %d: %s, %d lint findings", i+1, n.Path, len(n.Lint))
	}
	write(t, filepath.Join(out, "lint.txt"), report.String())
	t.Logf("remarks: %s", d.Remarks)
	t.Log("\n" + report.String())

	if len(d.Notes) > 0 {
		res := f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: d.Notes})
		t.Logf("saved in %s", res.CommitSha)
	}
}

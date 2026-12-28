//go:build !windows

package runcmd

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func same(s string) string { return s }

func TestRunCommandHandler(t *testing.T) {
	home, _ := filepath.EvalSymlinks(t.TempDir())
	t.Setenv("HOME", home)
	t.Setenv("AVEN_SESSION_ID", "ses_parent")
	os.WriteFile(filepath.Join(home, "a b.txt"), []byte("hello\n"), 0o644)
	srv := rpc.NewTestServer(t)
	Register(srv, same)
	c := rpc.StartTest(t, srv)
	run := func(r *avenv1.RunCommandRequest) (*avenv1.CommandResult, *avenv1.Error) {
		t.Helper()
		id := c.Send(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RunCommand{RunCommand: r}})
		var res *avenv1.CommandResult
		for {
			f := c.Next(id)
			if x := f.GetCommandResult(); x != nil {
				res = x
			}
			if f.End {
				return res, f.GetError()
			}
		}
	}
	r, e := run(&avenv1.RunCommandRequest{Command: "pwd; echo err >&2; echo [$AVEN_SESSION_ID]; exit 3"})
	if e != nil || r.Output != home+"\nerr\n[]\n" || r.ExitCode != 3 || r.Cwd != home || r.Truncated || r.TimedOut {
		t.Errorf("shell: %v %v", r, e)
	}
	// argv: no shell, so nothing is expanded but a leading ~/.
	if r, e = run(&avenv1.RunCommandRequest{Argv: []string{"cat", "~/a b.txt"}}); e != nil || r.Output != "hello\n" {
		t.Errorf("argv: %v %v", r, e)
	}
	if r, e = run(&avenv1.RunCommandRequest{Argv: []string{"echo", "$HOME;", "*"}}); e != nil || r.Output != "$HOME; *\n" {
		t.Errorf("argv is not a shell: %v %v", r, e)
	}
	r, e = run(&avenv1.RunCommandRequest{Command: "echo first; yes | head -c 200000; echo last"})
	if e != nil || !r.Truncated || len(r.Output) > headBytes+tailBytes+100 || !strings.HasPrefix(r.Output, "first\n") || !strings.HasSuffix(r.Output, "last\n") {
		t.Errorf("long output: %d bytes, %v", len(r.GetOutput()), e)
	}
	start := time.Now()
	if r, e = run(&avenv1.RunCommandRequest{Command: "echo hi; sleep 30", TimeoutSeconds: 1}); e != nil || !r.TimedOut || r.ExitCode != -1 || r.Output != "hi\n" || time.Since(start) > 10*time.Second {
		t.Errorf("timeout: %v %v", r, e)
	}
	for _, bad := range []*avenv1.RunCommandRequest{{}, {Command: "ls", Cwd: "rel"}, {Command: "ls", Cwd: "/no/such"}, {Argv: []string{"no-such-command-x"}}} {
		if _, e := run(bad); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
			t.Errorf("%v: %v", bad, e)
		}
	}
}

// Cancelling kills what the command started too.
func TestRunCancelled(t *testing.T) {
	mark := filepath.Join(t.TempDir(), "mark")
	ctx, cancel := context.WithTimeout(context.Background(), 300*time.Millisecond)
	defer cancel()
	if _, err := Run(ctx, &avenv1.RunCommandRequest{Command: "(sleep 1; touch " + mark + ") & wait"}, same); err != context.DeadlineExceeded {
		t.Fatalf("err %v", err)
	}
	time.Sleep(1200 * time.Millisecond)
	if _, err := os.Stat(mark); err == nil {
		t.Error("a child outlived the cancelled command")
	}
}

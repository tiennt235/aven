package assistant

import (
	"context"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func TestReadOnlyCommand(t *testing.T) {
	for _, c := range []string{
		"ls", "ls -la ~/src", "ls --color=never -- -odd", "cat README.md", `cat "a b.txt" 'c d'`, "head -n 20 x.log", "head -20 x.log", "tail -c 100 x",
		"pwd", "which -a go", "df -h /", "free -m", "ps", "ps aux", "ps -ef", "ps -p 12 -o pid,args", "ps -eo pid,comm --sort=-rss",
		"git status", "git status -sb", "git -C ~/src/app log --oneline -5", "git log -n 5 --format='%h %s' HEAD~2..HEAD", "git log --since='2 days ago' -- a.go",
		"git diff --stat main", "git diff --cached", "git show HEAD:README.md", "git branch", "git branch -avv", "git branch --show-current", "git branch --list feat",
		"aven agent list", "aven worktree list --project app --json", "aven agent status agt_1", "cat /proc/meminfo",
	} {
		if _, ok := readOnlyCommand(c); !ok {
			t.Errorf("%q needs a card", c)
		}
	}
	for _, c := range []string{
		"", "   ", "rm -rf x", "ls; rm x", "ls && rm x", "ls || rm x", "ls | sh", "ls & rm x", "ls > x", "ls >> x", "cat < x", "ls\nrm x", "ls\rrm x",
		"ls `rm x`", "ls $(rm x)", "ls $HOME", `ls "$(rm x)"`, "ls ${X}", "cat <(rm x)", "ls *.go", "ls a?", "ls [ab]", "ls {a,b}", `ls \; rm`, "ls 'a;b'",
		"FOO=1 ls", "LD_PRELOAD=x ls", "PATH=. ls", "env ls", "sudo ls", "/bin/ls", "./ls", "~/ls", "command ls", "ls 'unclosed", "ls\u202e x", "ls\u200b", "ls\u00a0x", "ls\x00", "! ls", "ls #x",
		"tail -f x", "tail -F x", "tail --follow x", "tail --pid=1 x", "ls --hyperlink", "cat --help", "free -s 1", "ps e", "ps auxe", "ps auxwwe", "ps -E", "ps -p 1 e", "ps -o environ", "ps -o pid e", "ps -o", "ps -ef e", "ps -op",
		"git", "git push", "git log --output=x", "git log --outp=x", "git diff --output x", "git diff --ext-diff", "git show --textconv x", "git diff -O x", "git -c core.pager=x log", "git --exec-path=x log", "git --git-dir=x log", "git -C", "git log -S --output=x",
		"git branch new", "git branch -D x", "git branch -d x", "git branch -m a b", "git branch -v new", "git branch -f a b", "git branch -- new", "git branch --edit-description", "git branch new --list", "git branch -u x", "git branch --sort=signature", "git status --output=x", "git stash list", "git config --list", "git remote -v", "git fetch",
		"aven", "aven list", "aven agent start x", "aven agent stop list", "aven orchestration check", "aven telegram status", "aven terminal read list", "aven agent list --socket=/x", "aven daemon upgrade",
		"cat ~/.ssh/id_ed25519", "cat .env", "cat app/.env.local", "cat prod.env", "cat ~/.aws/credentials", "cat /proc/self/environ", "cat /proc/1/root/etc/x", "cat /dev/sda", "cat proc/self/environ", "cat ../../../proc/1/environ", "cat ../../dev/sda", "cat a/../.ssh/config", "git show HEAD:.env", "cat ~root/x", "cat server.pem", "cat ~/.bash_history", "ls ~/.ssh", "cat ~/.netrc", "git log --format=x -- .env",
	} {
		if argv, ok := readOnlyCommand(c); ok {
			t.Errorf("%q runs without a card as %q", c, argv)
		}
	}
	argv, _ := readOnlyCommand("git diff main")
	if got := strings.Join(argv, " "); !strings.Contains(got, "core.fsmonitor=false") || !strings.HasSuffix(got, "diff --no-ext-diff --no-textconv main") {
		t.Errorf("git argv %s", got)
	}
}

// commandHarness records run_command calls and answers them.
func commandHarness(t *testing.T) (*harness, *recorder) {
	t.Helper()
	rec := &recorder{}
	base := actionWorkspace(t, t.TempDir(), "", rec)
	h := newHarness(t, harnessOpts{register: func(srv *rpc.Server) {
		base(srv)
		srv.Stream("run_command", func(ctx context.Context, f *avenv1.ClientFrame, send func(*avenv1.ServerFrame) error) error {
			if err := rec.record(f); err != nil {
				return err
			}
			code := int32(0)
			if strings.Contains(f.GetRunCommand().GetCommand(), "false") {
				code = 1
			}
			return send(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_CommandResult{CommandResult: &avenv1.CommandResult{Output: "out\n", ExitCode: code, Cwd: "/home/u"}}})
		})
	}})
	h.s.opts.Remote = remoteRecorder{rec}
	h.s.opts.Events = rec
	return h, rec
}

func (h *harness) setCommandMode(t *testing.T, mode string) *avenv1.ServerFrame {
	t.Helper()
	return h.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAssistantSettings{SetAssistantSettings: &avenv1.SetAssistantSettingsRequest{CommandMode: &mode}}})
}

func (h *harness) actions(t *testing.T, r *run) []*avenv1.AssistantAction {
	t.Helper()
	d, err := h.s.GetThread(context.Background(), r.threadID)
	if err != nil {
		t.Fatal(err)
	}
	return d.Actions
}

func TestRunCommandModes(t *testing.T) {
	h, rec := commandHarness(t)
	r, _ := h.liveRun(t)
	r.panel = true
	const write = `{"command":"make test && false","cwd":"~/src"}`

	// Default: a card with the exact command.
	out := h.propose(t, r, "run_command", write)
	a := h.actions(t, r)[0]
	if len(rec.ran()) != 0 || a.Tool != "run_command" || a.ParamsJson != `{"command":"make test \u0026\u0026 false","cwd":"~/src"}` {
		t.Fatalf("card %v, ran %v", a, rec.ran())
	}
	a = h.resolve(out.ActionID, true).GetAssistantAction()
	if a.Status != avenv1.AssistantActionStatus_ASSISTANT_ACTION_STATUS_DONE || !strings.Contains(a.ResultJson, `"summary":"Exit code 1"`) || !strings.Contains(a.ResultJson, `"output":"out\n"`) {
		t.Errorf("ran card: %v", a)
	}
	if c := rec.ran()[0].GetRunCommand(); c.Command != "make test && false" || len(c.Argv) != 0 || c.Cwd != "~/src" {
		t.Errorf("ran %v", c)
	}
	if o := actionOutcome(a); !strings.Contains(o, "make test") || !strings.Contains(o, `"out\n"`) {
		t.Errorf("history: %s", o)
	}

	// Read-only: at once, without a shell, with its output on the line.
	text, isErr := h.tool(t, r, "run_command", `{"command":"ls -la"}`)
	if isErr || !strings.Contains(text, `"status":"ran"`) || !strings.Contains(text, `"output":"out\n"`) || len(h.actions(t, r)) != 1 {
		t.Errorf("read only: %s", text)
	}
	if c := rec.ran()[1].GetRunCommand(); c.Command != "" || strings.Join(c.Argv, " ") != "ls -la" {
		t.Errorf("ran %v", c)
	}
	if c := r.tools[len(r.tools)-1].Command; c.GetReason() != "read_only" || c.GetCommand() != "ls -la" || c.GetResult().GetOutput() != "out\n" {
		t.Errorf("line %v", c)
	}
	if back := decodeTools(encodeTools(r.tools)); back[len(back)-1].GetCommand().GetResult().GetOutput() != "out\n" {
		t.Errorf("stored %v", back)
	}
	// Looking inside ~/.ssh is a card.
	h.propose(t, r, "run_command", `{"command":"cat config","cwd":"~/.ssh"}`)

	// Auto: at once; off again: the same run's next command is a card.
	if st := h.setCommandMode(t, CommandAuto).GetAssistantSettings(); st.GetCommandMode() != CommandAuto {
		t.Fatalf("settings %v", st)
	}
	text, isErr = h.tool(t, r, "run_command", write)
	if isErr || !strings.Contains(text, `"exit_code":1`) || r.tools[len(r.tools)-1].Command.GetReason() != "auto" {
		t.Errorf("auto: %s", text)
	}
	h.setCommandMode(t, CommandAsk)
	h.propose(t, r, "run_command", write)
	if n := len(rec.ran()); n != 3 {
		t.Errorf("ran %d commands", n)
	}
	changed := 0
	for _, e := range rec.events {
		if e.GetAssistantSettingsChanged() != nil {
			changed++
		}
	}
	if changed != 2 {
		t.Errorf("%d settings events", changed)
	}
	// Saving other settings keeps the mode; unknown modes are refused.
	h.setCommandMode(t, CommandAuto)
	if st := h.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_SetAssistantSettings{SetAssistantSettings: &avenv1.SetAssistantSettingsRequest{Model: "opus"}}}).GetAssistantSettings(); st.GetCommandMode() != CommandAuto {
		t.Errorf("mode lost: %v", st)
	}
	if e := h.setCommandMode(t, "yolo").GetError(); e == nil {
		t.Error("unknown mode accepted")
	}

	for _, c := range []struct{ args, want string }{
		{`{}`, "command is required"},
		{`{"command":"ls","cwd":"src"}`, "must be an absolute path"},
		{`{"command":"echo \u001b[2K"}`, "control or invisible"},
		{`{"command":"echo \u202e x"}`, "control or invisible"},
		{`{"command":"` + strings.Repeat("x", maxCommandChars+1) + `"}`, "longer than"},
		{`{"machine":"mars","command":"ls"}`, `no machine named "mars"`},
	} {
		if text, isErr := h.tool(t, r, "run_command", c.args); !isErr || !strings.Contains(text, c.want) {
			t.Errorf("run_command(%.60s) = %q, want %q", c.args, text, c.want)
		}
	}
}

// Telegram's messages (Send, not the panel's assistant_send) get a card for
// every command, whatever the switch says.
func TestRunCommandTelegramOnlyCards(t *testing.T) {
	h, rec := commandHarness(t)
	h.setCommandMode(t, CommandAuto)
	r, _ := h.liveRun(t)
	for _, c := range []string{`{"command":"ls"}`, `{"command":"make"}`} {
		h.propose(t, r, "run_command", c)
	}
	if len(rec.ran()) != 0 || len(h.actions(t, r)) != 2 {
		t.Errorf("ran %v", rec.ran())
	}

	ctx := context.Background()
	telegram := rpc.WithOrigin(ctx, rpc.Origin{Remote: true, DeviceID: "telegram"})
	mode := CommandAuto
	if _, err := h.s.SetSettings(telegram, &avenv1.SetAssistantSettingsRequest{CommandMode: &mode}); err == nil {
		t.Error("Telegram changed the switch")
	}
	if fromPanel(ctx) || fromPanel(context.WithValue(telegram, panelRun{}, true)) || !fromPanel(context.WithValue(ctx, panelRun{}, true)) {
		t.Error("fromPanel")
	}

	// The prompt of each says which mode it is in.
	sys := func() string {
		s, _ := flagValue(readArgs(t, h.dir), "--system-prompt")
		return s
	}
	if err := h.s.Send(ctx, &avenv1.AssistantSendRequest{Text: "hi"}, func(*avenv1.AssistantEvent) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if s := sys(); !strings.Contains(s, "writing from Telegram") || strings.Contains(s, "commands run at once, with no card") {
		t.Error("Send is not card-only in the prompt")
	}
	h.events(h.send("", "hi"))
	if s := sys(); !strings.Contains(s, "commands run at once, with no card") {
		t.Error("the panel's prompt does not say auto-run is on")
	}
}

func TestRunCommandOnRemote(t *testing.T) {
	h, _ := commandHarness(t)
	h.s.opts.Remote = commandRemote{}
	r, _ := h.liveRun(t)
	r.panel = true
	text, isErr := h.tool(t, r, "run_command", `{"machine":"buildbox","command":"pwd"}`)
	if isErr || !strings.Contains(text, `"machine":"buildbox"`) || !strings.Contains(text, "/remote") {
		t.Errorf("remote: %s", text)
	}
}

type commandRemote struct{ remoteRecorder }

func (commandRemote) Stream(_ context.Context, id string, f *avenv1.ClientFrame, each func(*avenv1.ServerFrame)) (*avenv1.ServerFrame, error) {
	if id != "mch_1" || f.GetRunCommand() == nil {
		return nil, rpc.InvalidArgument("unexpected %v", f)
	}
	each(&avenv1.ServerFrame{Body: &avenv1.ServerFrame_CommandResult{CommandResult: &avenv1.CommandResult{Output: "/remote\n"}}})
	return &avenv1.ServerFrame{End: true}, nil
}

package usage

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"time"

	"github.com/coder/websocket"
	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/paths"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Timeouts of `avend statusline`. Claude Code waits for the statusLine
// command before it redraws, so reporting must never hold it up.
var (
	stdinWait     = time.Second
	reportTimeout = 400 * time.Millisecond
	chainTimeout  = 10 * time.Second
)

// depthEnv guards against a user statusLine that runs `avend statusline`
// again.
const depthEnv = "AVEN_STATUSLINE_DEPTH"

// RunStatusline implements `avend statusline [--socket path]`, the
// statusLine command of Claude Code sessions Aven starts. It reads
// Claude Code's JSON on stdin, sends it to the daemon (report_usage) and,
// at the same time, runs the user's own statusLine command (see
// UserStatusLine) with the same stdin and prints its output unchanged.
// Without one it prints nothing, which leaves Claude Code's default line.
// Failures to report are ignored: the daemon may be down.
func RunStatusline(args []string, stdin io.Reader, stdout io.Writer) error {
	fs := flag.NewFlagSet("statusline", flag.ContinueOnError)
	fs.SetOutput(io.Discard)
	sock := fs.String("socket", os.Getenv("AVEN_SOCKET"), "daemon socket")
	_ = fs.Parse(args)
	if *sock == "" {
		*sock, _ = paths.SocketPath()
	}
	input := readInput(stdin)

	var wg sync.WaitGroup
	if len(input) > 0 && *sock != "" && os.Getenv(depthEnv) == "" {
		wg.Add(1)
		go func() {
			defer wg.Done()
			ctx, cancel := context.WithTimeout(context.Background(), reportTimeout)
			defer cancel()
			_ = Send(ctx, *sock, &avenv1.ClientFrame{Call: &avenv1.ClientFrame_ReportUsage{ReportUsage: &avenv1.ReportUsageRequest{Cli: CLIClaude, StatuslineJson: input}}})
		}()
	}
	var out []byte
	if os.Getenv(depthEnv) == "" {
		if sl := UserStatusLine(projectDir(input)); sl != nil && sl.Command != "" {
			out = runChained(sl.Command, input)
		}
	}
	wg.Wait()
	_, err := stdout.Write(out)
	return err
}

// readInput returns stdin, or nil when it is a terminal, takes longer
// than stdinWait or exceeds maxReport.
func readInput(r io.Reader) []byte {
	if r == nil {
		return nil
	}
	if f, ok := r.(*os.File); ok {
		if fi, err := f.Stat(); err != nil || fi.Mode()&os.ModeCharDevice != 0 {
			return nil
		}
	}
	done := make(chan []byte, 1)
	go func() {
		b, err := io.ReadAll(io.LimitReader(r, maxReport+1))
		if err != nil || len(b) > maxReport {
			b = nil
		}
		done <- b
	}()
	select {
	case b := <-done:
		return b
	case <-time.After(stdinWait):
		return nil
	}
}

// projectDir is the session's project directory from the statusLine
// input (workspace.project_dir, else cwd).
func projectDir(input []byte) string {
	var in struct {
		Cwd       string `json:"cwd"`
		Workspace struct {
			ProjectDir string `json:"project_dir"`
			CurrentDir string `json:"current_dir"`
		} `json:"workspace"`
	}
	_ = json.Unmarshal(input, &in)
	for _, d := range []string{in.Workspace.ProjectDir, in.Cwd, in.Workspace.CurrentDir} {
		if d != "" {
			return d
		}
	}
	return ""
}

// StatusLine is a statusLine setting of Claude Code.
type StatusLine struct {
	Type    string `json:"type"`
	Command string `json:"command"`
	Padding *int   `json:"padding,omitempty"`
}

// UserStatusLine returns the user's own statusLine setting, in Claude
// Code's precedence below the command line: the project's
// .claude/settings.local.json, its .claude/settings.json, then the user's
// settings.json ($CLAUDE_CONFIG_DIR or ~/.claude). Managed settings
// override --settings, so a managed statusLine never reaches Aven's. A
// setting that runs `avend statusline` itself is skipped. Nil when none.
// The files are only read, never changed.
func UserStatusLine(projectDir string) *StatusLine {
	var files []string
	if projectDir != "" {
		files = append(files,
			filepath.Join(projectDir, ".claude", "settings.local.json"),
			filepath.Join(projectDir, ".claude", "settings.json"))
	}
	files = append(files, filepath.Join(claudeConfigDir(), "settings.json"))
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err != nil {
			continue
		}
		var s struct {
			StatusLine *StatusLine `json:"statusLine"`
		}
		if json.Unmarshal(b, &s) != nil || s.StatusLine == nil {
			continue
		}
		if isOwnStatusline(s.StatusLine.Command) {
			continue
		}
		return s.StatusLine
	}
	return nil
}

func claudeConfigDir() string {
	if d := os.Getenv("CLAUDE_CONFIG_DIR"); d != "" {
		return d
	}
	home, _ := os.UserHomeDir()
	return filepath.Join(home, ".claude")
}

func isOwnStatusline(cmd string) bool {
	return strings.Contains(cmd, "avend") && strings.Contains(cmd, " statusline")
}

// runChained runs the user's statusLine command through a shell, as
// Claude Code does, with input on stdin; its stdout, or nothing on
// failure or timeout.
func runChained(command string, input []byte) []byte {
	ctx, cancel := context.WithTimeout(context.Background(), chainTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, "/bin/sh", "-c", command)
	if runtime.GOOS == "windows" {
		// Claude Code uses Git Bash there; cmd when it is not on PATH.
		if sh, err := exec.LookPath("sh"); err == nil {
			cmd = exec.CommandContext(ctx, sh, "-c", command)
		} else {
			cmd = exec.CommandContext(ctx, "cmd", "/C", command)
		}
	}
	cmd.Stdin = bytes.NewReader(input)
	cmd.Stderr = io.Discard
	cmd.Env = append(os.Environ(), depthEnv+"=1")
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if err != nil && len(out) == 0 {
		return nil
	}
	return out
}

// Send makes one unary call to the daemon at sock and waits for its
// reply, all within ctx.
func Send(ctx context.Context, sock string, f *avenv1.ClientFrame) error {
	hc := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return rpc.DialLocal(ctx, sock)
		},
	}}
	ws, _, err := websocket.Dial(ctx, "ws://avend"+rpc.Path, &websocket.DialOptions{HTTPClient: hc})
	if err != nil {
		return err
	}
	defer ws.CloseNow()
	f.Id = 1
	b, err := proto.Marshal(f)
	if err != nil {
		return err
	}
	if err := ws.Write(ctx, websocket.MessageBinary, b); err != nil {
		return err
	}
	for {
		_, b, err := ws.Read(ctx)
		if err != nil {
			return err
		}
		r := &avenv1.ServerFrame{}
		if err := proto.Unmarshal(b, r); err != nil {
			return err
		}
		if r.Id != f.Id || !r.End {
			continue
		}
		ws.Close(websocket.StatusNormalClosure, "")
		if e := r.GetError(); e != nil {
			return errors.New(e.GetMessage())
		}
		return nil
	}
}

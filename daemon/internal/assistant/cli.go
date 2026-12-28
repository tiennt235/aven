package assistant

import (
	"bufio"
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
	"github.com/tiennt235/aven/daemon/internal/sessions"
)

// builtinTools is every Claude Code built-in tool, for CLIs too old for
// `--tools ""`: they get them as --disallowedTools instead.
var builtinTools = []string{
	"Agent", "Bash", "BashOutput", "Edit", "ExitPlanMode", "Glob", "Grep", "KillShell", "LS",
	"MultiEdit", "NotebookEdit", "NotebookRead", "Read", "Skill", "SlashCommand", "Task",
	"TodoWrite", "WebFetch", "WebSearch", "Write",
}

// claudeCaps is what a Claude Code install supports, probed once.
type claudeCaps struct {
	version string
	// tools: `--tools ""` turns off the built-in tools (2.1.335 has it).
	tools bool
	// partial: --include-partial-messages streams text deltas.
	partial bool
	// streamInput: --input-format stream-json, which takes image blocks.
	streamInput bool
}

type probeCache struct {
	mu   sync.Mutex
	caps map[string]claudeCaps // by command
	// codexImage: `codex exec --help` lists --image, by command.
	codexImage map[string]bool
}

var versionRE = regexp.MustCompile(`\d+\.\d+\.\d+`)

// claudeProbe runs `claude --version` and `claude --help` once per command
// and reads which flags it has. The flag list decides, not a version
// threshold: the release that added --tools is not recorded anywhere.
func (s *Service) claudeProbe(ctx context.Context, command string) claudeCaps {
	s.probes.mu.Lock()
	defer s.probes.mu.Unlock()
	if c, ok := s.probes.caps[command]; ok {
		return c
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	out := func(args ...string) string {
		cmd := exec.CommandContext(ctx, command, args...)
		cmd.Env = sessions.CleanEnv(os.Environ())
		cmd.WaitDelay = time.Second
		b, _ := cmd.Output()
		return string(b)
	}
	c := parseClaudeCaps(out("--version"), out("--help"))
	if ctx.Err() == nil && c.version != "" {
		if s.probes.caps == nil {
			s.probes.caps = map[string]claudeCaps{}
		}
		s.probes.caps[command] = c // a failed probe is retried next run
	}
	return c
}

func parseClaudeCaps(version, help string) claudeCaps {
	return claudeCaps{
		version:     versionRE.FindString(version),
		tools:       regexp.MustCompile(`(?m)^\s*--tools\b`).MatchString(help),
		partial:     strings.Contains(help, "--include-partial-messages"),
		streamInput: regexp.MustCompile(`--input-format\b`).MatchString(help) && strings.Contains(help, "stream-json"),
	}
}

// codexProbe reads whether `codex exec` takes --image, once per command.
func (s *Service) codexProbe(ctx context.Context, command string) bool {
	s.probes.mu.Lock()
	defer s.probes.mu.Unlock()
	if v, ok := s.probes.codexImage[command]; ok {
		return v
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, command, "exec", "--help")
	cmd.Env = sessions.CleanEnv(os.Environ())
	cmd.WaitDelay = time.Second
	out, err := cmd.Output()
	if err != nil {
		return false // retried next time
	}
	v := regexp.MustCompile(`--image\b`).Match(out)
	if s.probes.codexImage == nil {
		s.probes.codexImage = map[string]bool{}
	}
	s.probes.codexImage[command] = v
	return v
}

// imageSupport says whether the assistant's CLI takes images; the error
// says why not.
func (s *Service) imageSupport(ctx context.Context, cli string) error {
	if cli == CLICodex {
		if !s.codexProbe(ctx, s.opts.CodexCommand) {
			return rpc.InvalidArgument("Images aren't supported by this CLI version: %s exec has no --image option. Update Codex, or send the message without images.", filepath.Base(s.opts.CodexCommand))
		}
		return nil
	}
	c := s.claudeProbe(ctx, s.opts.ClaudeCommand)
	if !c.streamInput {
		v := c.version
		if v == "" {
			v = "version unknown"
		}
		return rpc.InvalidArgument("Images aren't supported by this CLI version (%s %s has no stream-json input). Update Claude Code, or send the message without images.", filepath.Base(s.opts.ClaudeCommand), v)
	}
	return nil
}

// claudeImageInput is the stream-json user message with the prompt and the
// images, for --input-format stream-json.
func claudeImageInput(prompt string, images []*avenv1.AssistantImage) string {
	content := []map[string]any{{"type": "text", "text": prompt}}
	for _, im := range images {
		content = append(content, map[string]any{"type": "image", "source": map[string]any{
			"type": "base64", "media_type": im.MediaType, "data": base64.StdEncoding.EncodeToString(im.Data),
		}})
	}
	b, _ := json.Marshal(map[string]any{"type": "user", "message": map[string]any{"role": "user", "content": content}})
	return string(b) + "\n"
}

// imageFiles writes the images into the run directory for codex --image.
func imageFiles(dir string, images []*avenv1.AssistantImage) ([]string, error) {
	var paths []string
	for i, im := range images {
		ext := map[string]string{"image/png": ".png", "image/jpeg": ".jpg", "image/gif": ".gif", "image/webp": ".webp"}[im.MediaType]
		p := filepath.Join(dir, fmt.Sprintf("image-%d%s", i+1, ext))
		if err := os.WriteFile(p, im.Data, 0o600); err != nil {
			return nil, err
		}
		paths = append(paths, p)
	}
	return paths, nil
}

// webTools are the built-in web tools a run gets (Ask Aven settings).
type webTools struct {
	// search: WebSearch, allowed without asking.
	search bool
	// fetch: WebFetch, every call asked through approve_web_fetch.
	fetch bool
}

func webOf(st *avenv1.AssistantSettings) webTools {
	return webTools{search: st.GetWebSearch(), fetch: st.GetWebFetch() != FetchOff}
}

// fetchAskSettings makes every WebFetch call a permission prompt, even
// where a user or project settings file allows it: ask rules win over
// allow rules from any source.
const fetchAskSettings = `{"permissions":{"ask":["WebFetch"]}}`

// claudeArgs is the Claude Code invocation (spec §2). The prompt goes on
// stdin. Built-in tools are off except the web tools the settings turn on;
// only the aven MCP server is loaded and allowed. images reads the prompt
// as stream-json input (claudeImageInput). WebSearch is allowed
// without asking; WebFetch asks the aven server's approve_web_fetch
// (--permission-prompt-tool), which asks the user.
// --no-session-persistence keeps runs out of ~/.claude transcripts.
func claudeArgs(c claudeCaps, mcpConfig, system, model string, images bool, web webTools) []string {
	args := []string{"-p", "--output-format", "stream-json", "--verbose", "--no-session-persistence"}
	if images {
		args = append(args, "--input-format", "stream-json")
	}
	if c.partial {
		args = append(args, "--include-partial-messages")
	}
	allowed := []string{"mcp__aven__*"}
	var on []string
	if web.search {
		on = append(on, "WebSearch")
		allowed = append(allowed, "WebSearch")
	}
	if web.fetch {
		on = append(on, "WebFetch")
	}
	args = append(args,
		"--mcp-config", mcpConfig, "--strict-mcp-config",
		"--allowedTools", strings.Join(allowed, ","))
	if c.tools {
		args = append(args, "--tools", strings.Join(on, ","))
	} else {
		var off []string
		for _, t := range builtinTools {
			if !slices.Contains(on, t) {
				off = append(off, t)
			}
		}
		args = append(args, "--disallowedTools", strings.Join(off, ","))
	}
	if web.fetch {
		args = append(args, "--settings", fetchAskSettings,
			"--permission-prompt-tool", "mcp__aven__"+approveFetchTool)
	}
	args = append(args, "--system-prompt", system)
	if model != "" {
		args = append(args, "--model", model)
	}
	return args
}

// codexArgs is the Codex invocation (spec §2), with the system prompt at
// the top of stdin (codex exec has no system prompt flag).
//
// UNVERIFIED: written from the Codex docs (exec --json, -c overrides for
// mcp_servers); no codex binary was available to check it against.
func codexArgs(avend string, mcpArgs []string, model string, images []string) []string {
	cmd, _ := json.Marshal(avend)    // a JSON string is a TOML basic string
	list, _ := json.Marshal(mcpArgs) // and a JSON string array a TOML array
	args := []string{"exec", "--json", "--skip-git-repo-check", "--sandbox", "read-only",
		"-c", "mcp_servers.aven.command=" + string(cmd),
		"-c", "mcp_servers.aven.args=" + string(list),
		// Codex gives up on a tool after 60 seconds by default; run_command may take longer.
		"-c", fmt.Sprintf("mcp_servers.aven.tool_timeout_sec=%d", int((commandTimeout + time.Minute).Seconds()))}
	if model != "" {
		args = append(args, "--model", model)
	}
	for _, p := range images {
		args = append(args, "--image="+p) // one value each: a bare --image would take "-" too
	}
	return append(args, "-")
}

// mcpArgs launches `avend mcp` for run r; the token is read from a file in
// the run directory so it never shows in a process list.
func (s *Service) mcpArgs(r *run, tokenFile string) []string {
	return []string{"mcp", "--run", r.id, "--socket", s.opts.SocketPath, "--token-file", tokenFile}
}

// execute runs the CLI for one turn in its own run directory and returns
// the answer text.
func (s *Service) execute(r *run, st *avenv1.AssistantSettings, history []*avenv1.AssistantMessage, acts []*avenv1.AssistantAction, text string) (string, error) {
	dir := filepath.Join(s.opts.RunRoot, r.id)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", err
	}
	defer os.RemoveAll(dir)
	tokenFile := filepath.Join(dir, "token")
	if err := os.WriteFile(tokenFile, []byte(r.token), 0o600); err != nil {
		return "", err
	}
	web := webOf(st)
	if st.Cli == CLICodex {
		web = webTools{} // codex exec runs without web tools here
	}
	system := systemPrompt(promptInput{hostname: s.opts.Hostname, os: s.opts.OS, remote: s.opts.OnRemote, now: s.opts.Now(), ctx: r.ctxInfo, web: web, panel: r.panel, commandMode: st.CommandMode})
	prompt := userPrompt(history, acts, text, r.attached)
	mcp := s.mcpArgs(r, tokenFile)

	var command string
	var args []string
	var p parser
	switch st.Cli {
	case CLICodex:
		command = s.opts.CodexCommand
		imgs, err := imageFiles(dir, r.images)
		if err != nil {
			return "", err
		}
		args = codexArgs(s.opts.AvendPath, mcp, st.Model, imgs)
		prompt = system + "\n---\n\n" + prompt
		p = &codexParser{}
	default:
		command = s.opts.ClaudeCommand
		cfg, _ := json.Marshal(map[string]any{"mcpServers": map[string]any{
			"aven": map[string]any{"type": "stdio", "command": s.opts.AvendPath, "args": mcp},
		}})
		cfgPath := filepath.Join(dir, "mcp.json")
		if err := os.WriteFile(cfgPath, cfg, 0o600); err != nil {
			return "", err
		}
		args = claudeArgs(s.claudeProbe(r.ctx, command), cfgPath, system, st.Model, len(r.images) > 0, web)
		if len(r.images) > 0 {
			prompt = claudeImageInput(prompt, r.images)
		}
		p = &claudeParser{}
	}
	return s.runCLI(r, command, args, dir, prompt, p)
}

// runCLI starts the CLI in its own process group, streams its events and
// waits for it. Cancelling the run kills the whole group.
func (s *Service) runCLI(r *run, command string, args []string, dir, prompt string, p parser) (string, error) {
	cmd := exec.Command(command, args...)
	cmd.Dir = dir
	// Started from inside an agent session, the daemon's environment marks
	// children as sub-agents of it; drop those markers.
	cmd.Env = sessions.CleanEnv(os.Environ())
	// A page fetch waits in approve_web_fetch for the user: let Claude Code
	// wait for the MCP call longer than the daemon does.
	cmd.Env = append(cmd.Env, fmt.Sprintf("MCP_TOOL_TIMEOUT=%d", (s.opts.FetchTimeout+time.Minute).Milliseconds()))
	cmd.Stdin = strings.NewReader(prompt)
	stderr := &tailBuffer{max: 4096}
	cmd.Stderr = stderr
	cmd.WaitDelay = 2 * time.Second
	setProcessGroup(cmd)
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		return "", err
	}
	if err := cmd.Start(); err != nil {
		if errors.Is(err, exec.ErrNotFound) || errors.Is(err, os.ErrNotExist) {
			if s.opts.OnRemote {
				return "", fmt.Errorf("%s not found on PATH on %s: connect to %s over SSH, install it there and log in first", command, s.opts.Hostname, s.opts.Hostname)
			}
			return "", fmt.Errorf("%s not found on PATH: install it and log in first", command)
		}
		return "", err
	}
	stop := context.AfterFunc(r.ctx, func() { killProcessGroup(cmd) })
	defer stop()

	var answer strings.Builder
	var result *streamResult
	var src io.Reader = stdout
	if s.tap != nil {
		src = io.TeeReader(stdout, s.tap)
	}
	br := bufio.NewReaderSize(src, 64<<10)
	for {
		line, err := br.ReadBytes('\n')
		if len(bytes.TrimSpace(line)) > 0 {
			for _, ev := range p.feed(line) {
				switch {
				case ev.text != "":
					answer.WriteString(ev.text)
					r.send(&avenv1.AssistantEvent{Kind: &avenv1.AssistantEvent_TextDelta{TextDelta: ev.text}})
				case ev.tool == "WebSearch":
					// Built-in, so `avend mcp` never sees it: record it here.
					r.addTool(webSearchCall(ev.toolInput))
				case ev.result != nil:
					result = ev.result
				case ev.limit != nil && s.opts.Usage != nil:
					s.opts.Usage.ObserveLimit(cliOf(p), ev.limit.status, ev.limit.kind, ev.limit.resetsAtUnixMs)
				}
			}
		}
		if err != nil {
			break
		}
	}
	waitErr := cmd.Wait()
	// Children that outlived the CLI (a stuck `avend mcp`) go with it.
	killProcessGroup(cmd)

	if r.ctx.Err() != nil {
		return answer.String(), r.ctx.Err()
	}
	text := answer.String()
	if strings.TrimSpace(text) == "" && result != nil && !result.isError {
		text = result.text
	}
	switch {
	case result != nil && result.isError:
		msg := result.err
		if msg == "" {
			msg = result.text
		}
		return text, s.cliError(fmt.Errorf("%s failed: %s", filepath.Base(command), oneLine(msg+" "+stderr.String(), 500)), cliOf(p))
	case result == nil && waitErr != nil:
		return text, s.cliError(fmt.Errorf("%s exited: %v: %s", filepath.Base(command), waitErr, oneLine(stderr.String(), 500)), cliOf(p))
	case result == nil:
		return text, fmt.Errorf("%s ended without a result: %s", filepath.Base(command), oneLine(stderr.String(), 500))
	}
	return text, nil
}

// loginRE matches a CLI's "not logged in" errors (the panel's
// not-logged-in state matches the same words).
var loginRE = regexp.MustCompile(`(?i)not logged in|please run /login|invalid api key|unauthori[sz]ed|codex login`)

// cliError adds, on a remote daemon, where to log in: the CLI runs with
// that machine's own login, which only a shell there can fix.
func (s *Service) cliError(err error, cli string) error {
	if !s.opts.OnRemote || !loginRE.MatchString(err.Error()) {
		return err
	}
	login := "run `claude` once"
	if cli == CLICodex {
		login = "run `codex login`"
	}
	return fmt.Errorf("%w (log in on %s: connect to it over SSH and %s)", err, s.opts.Hostname, login)
}

// tailBuffer keeps the last max bytes written to it.
type tailBuffer struct {
	mu  sync.Mutex
	max int
	b   []byte
}

func (t *tailBuffer) Write(p []byte) (int, error) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.b = append(t.b, p...)
	if len(t.b) > t.max {
		t.b = t.b[len(t.b)-t.max:]
	}
	return len(p), nil
}

func (t *tailBuffer) String() string {
	t.mu.Lock()
	defer t.mu.Unlock()
	return string(t.b)
}

var _ io.Writer = (*tailBuffer)(nil)

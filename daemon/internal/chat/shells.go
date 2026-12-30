package chat

import (
	"bytes"
	"context"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Background shells: their output, read from the file Claude Code writes it
// to, and stopping one through Claude Code's own list. Killing the process
// instead would read as a failure to Claude Code, which then starts a turn
// to tell the model; stopped from the list, it only notes that the user did.

// maxShellOutput bounds one read_agent_shell.
const maxShellOutput = 64 << 10

// agentShell is agentID's shell id as the transcript has it, with its agent
// and the transcript's reader; the caller releases it.
func (s *Service) agentShell(ctx context.Context, agentID, id string) (a *avenv1.Agent, r *Reader, sh shell, release func(), err error) {
	if a, err = s.agent(ctx, agentID); err != nil {
		return nil, nil, shell{}, nil, err
	}
	path := s.transcript(a, "")
	if path == "" {
		return nil, nil, shell{}, nil, rpc.NotFound("agent %s has no transcript yet", agentID)
	}
	r = s.acquire(a.GetKind(), path)
	_, _ = r.Update()
	sh, ok := r.Shell(id)
	if !ok {
		s.release(path)
		return nil, nil, shell{}, nil, rpc.NotFound("agent %s has no background shell %q", agentID, id)
	}
	return a, r, sh, func() { s.release(path) }, nil
}

// ReadShell answers read_agent_shell.
func (s *Service) ReadShell(ctx context.Context, agentID, id string, limit int) (*avenv1.ChatShellOutput, error) {
	_, _, sh, release, err := s.agentShell(ctx, agentID, id)
	if err != nil {
		return nil, err
	}
	release()
	if limit <= 0 || limit > maxShellOutput {
		limit = maxShellOutput
	}
	// The transcript names the file; only the CLI's own output files are read.
	if !filepath.IsAbs(sh.output) || filepath.Base(sh.output) != sh.id+".output" {
		return nil, rpc.NotFound("the output of shell %s is not known", id)
	}
	if fi, err := os.Lstat(sh.output); err != nil || !fi.Mode().IsRegular() {
		return nil, rpc.NotFound("the output of shell %s is gone", id)
	}
	f, err := os.Open(sh.output)
	if err != nil {
		return nil, rpc.NotFound("the output of shell %s cannot be read: %v", id, err)
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, rpc.NotFound("the output of shell %s cannot be read: %v", id, err)
	}
	from := max(0, fi.Size()-int64(limit))
	b, err := io.ReadAll(io.NewSectionReader(f, from, int64(limit)))
	if err != nil {
		return nil, rpc.NotFound("the output of shell %s cannot be read: %v", id, err)
	}
	if from > 0 {
		if i := bytes.IndexByte(b, '\n'); i >= 0 && i < len(b)-1 {
			b = b[i+1:]
		}
	}
	return &avenv1.ChatShellOutput{Text: plainOutput(b), Size: uint64(fi.Size()), Cut: from > 0}, nil
}

// plainOutput is a command's output as text: colour codes removed, and of a
// line drawn over with carriage returns what shows last.
func plainOutput(b []byte) string {
	lines := strings.Split(ansiRE.ReplaceAllString(strings.ToValidUTF8(string(b), "\uFFFD"), ""), "\n")
	for i, l := range lines {
		l = strings.TrimRight(l, "\r")
		lines[i] = l[strings.LastIndexByte(l, '\r')+1:]
	}
	return trimBlank(strings.Join(lines, "\n"))
}

const (
	keyUp    = "\x1b[A"
	keyDown  = "\x1b[B"
	keyRight = "\x1b[C"
	keyLeft  = "\x1b[D"
)

var (
	// Claude Code's list of background tasks: its title, and its hints,
	// which change with the row ("x to stop · enter to view", nothing on
	// "Earlier in this session").
	tasksRE   = regexp.MustCompile(`^Background .*\besc to close$`)
	onTasksRE = regexp.MustCompile(`enter to view tasks|(?m)· en[a-z ]*…\s*$`)
	// One task's page.
	taskHintRE = regexp.MustCompile(`← to go back · x to stop`)
	// A row of the list: "❯ ● sleep 800; echo done      running".
	taskRowRE = regexp.MustCompile(`^\s*(❯)?\s*● (.*?)\s{2,}\S[^●]*$`)
	// The page's command, over several lines when it wraps.
	taskCommandRE = regexp.MustCompile(`^(\s*Command:\s+)(\S.*)$`)
)

// taskList is the list of background tasks as a screen shows it.
type taskList struct {
	rows []string
	at   int // the row the cursor is on, -1 when none
}

func parseTasks(screen string) (taskList, bool) {
	lines := panelLines(screen)
	if !drawn(lines, tasksRE) {
		return taskList{}, false
	}
	l := taskList{at: -1}
	for _, line := range lines {
		if m := taskRowRE.FindStringSubmatch(line); m != nil {
			if m[1] != "" {
				l.at = len(l.rows)
			}
			l.rows = append(l.rows, m[2])
		}
	}
	return l, true
}

// parseTask is the command on a background task's page.
func parseTask(screen string) (command string, ok bool) {
	lines := panelLines(screen)
	if !drawn(lines, taskHintRE) {
		return "", false
	}
	for i, l := range lines {
		m := taskCommandRE.FindStringSubmatch(l)
		if m == nil {
			continue
		}
		command = m[2]
		indent := strings.Repeat(" ", len(m[1]))
		for _, next := range lines[i+1:] {
			if rest, ok := strings.CutPrefix(next, indent); ok {
				command += " " + rest
			} else if strings.TrimSpace(next) != "" {
				break // "Output"
			}
		}
		return command, true
	}
	return "", true
}

// panelLines are the lines under the last rule of "─" that starts a line:
// where the panel is drawn.
func panelLines(screen string) []string {
	lines := strings.Split(strings.ReplaceAll(screen, "\r", ""), "\n")
	top := 0
	for i, l := range lines {
		if strings.HasPrefix(l, "────") {
			top = i + 1
		}
	}
	return lines[top:]
}

// drawn matches re against the panel's text on one line: hints wrap.
func drawn(lines []string, re *regexp.Regexp) bool {
	return re.MatchString(strings.Join(strings.Fields(strings.Join(lines, " ")), " "))
}

// bare is a command as two drawings of it are compared: without white space,
// which wrapping and folding change.
func bare(s string) string { return strings.Join(strings.Fields(s), "") }

// sameCommand reports whether a task's page shows command: all of it, or
// its start when the page cuts it.
func sameCommand(shown, command string) bool {
	shown, command = bare(shown), bare(command)
	if head, cut := strings.CutSuffix(shown, "…"); cut {
		return len(head) >= 10 && strings.HasPrefix(command, head)
	}
	return shown != "" && shown == command
}

// rowMayBe reports whether a row of the list can be command.
func rowMayBe(row, command string) bool {
	row, command = bare(row), bare(command)
	head, cut := strings.CutSuffix(row, "…")
	return head != "" && (head == command || cut && strings.HasPrefix(command, head))
}

// togetherMs: shells with the same command whose starts the transcript has
// closer than this were started together.
const togetherMs = 1000

// stopWait bounds how long the CLI is waited for, in half ModeSteps.
const stopWait = 12

// StopShell answers stop_agent_shell. Every key is pressed only once the
// screen shows what the one before it opened, and x only on the page of a
// task with the shell's command.
func (s *Service) StopShell(ctx context.Context, agentID, id string) error {
	a, r, sh, release, err := s.agentShell(ctx, agentID, id)
	if err != nil {
		return err
	}
	defer release()
	sid, err := live(a)
	if err != nil {
		return err
	}
	if sh.done {
		return rpc.NotFound("the shell has already ended")
	}
	switch a.GetStatus() {
	case avenv1.AgentStatus_AGENT_STATUS_STARTING:
		return rpc.FailedPrecondition("agent %s is starting; try again in a moment", agentID)
	case avenv1.AgentStatus_AGENT_STATUS_NEEDS_INPUT:
		return rpc.FailedPrecondition("agent %s is waiting for an answer; answer it first", agentID)
	}
	if _, draft, err := s.terms.UserInput(sid); err == nil && draft {
		return rpc.FailedPrecondition("the terminal holds unsent text; send or clear it first")
	}
	s.mu.Lock()
	if s.panelBusy[agentID] {
		s.mu.Unlock()
		return rpc.FailedPrecondition("agent %s's terminal is in use by another request; try again in a moment", agentID)
	}
	s.panelBusy[agentID] = true
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		delete(s.panelBusy, agentID)
		s.mu.Unlock()
	}()
	if err := s.closePanel(ctx, a, sid); err != nil {
		return err
	}
	// Commands that read the same are told apart by their place: the list,
	// like Shells, has the newest first. Two started by parallel calls come
	// in either order there, and their pages do not differ: whichever stops,
	// the request is answered, and the transcript says which it was.
	nth := 0
	before := true
	ids := []string{id}
	for _, o := range r.Shells(a.GetStartedAtUnixMs()) {
		if o.id == id {
			before = false
		} else if bare(o.command) == bare(sh.command) {
			if before {
				nth++
			}
			if d := o.startedMs - sh.startedMs; max(d, -d) < togetherMs {
				ids = append(ids, o.id)
			}
		}
	}
	d := &taskDriver{s: s, sid: sid}
	err = d.stop(ctx, sh, nth)
	d.close()
	if err != nil {
		return err
	}
	for range stopWait {
		_, _ = r.Update()
		for _, id := range ids {
			if now, _ := r.Shell(id); now.done {
				return nil
			}
		}
		s.sleep(ctx, s.opts.ModeStep/2)
		if ctx.Err() != nil {
			return ctx.Err()
		}
	}
	return rpc.FailedPrecondition("Claude Code did not confirm that the shell stopped; see its terminal")
}

// taskDriver presses keys in Claude Code's list of background tasks.
type taskDriver struct {
	s       *Service
	sid     string
	focused bool // the footer's items may have the focus
}

var errTasks = rpc.FailedPrecondition("the shell could not be found in Claude Code's list of background tasks; stop it in the terminal (↓ to manage)")

// press types keys, then reads the screen until ok accepts it.
func (d *taskDriver) press(ctx context.Context, keys string, ok func(screen string) bool) (string, bool) {
	if err := d.s.terms.WriteUser(d.sid, []byte(keys)); err != nil {
		return "", false
	}
	if keys == "x" {
		// It counts as typed text, but goes to the panel; the input line was
		// empty before.
		d.s.terms.ClearDraft(d.sid)
	}
	for range stopWait {
		d.s.sleep(ctx, d.s.opts.ModeStep/4)
		if ctx.Err() != nil {
			return "", false
		}
		if sc, err := d.s.terms.Screen(d.sid, 0); err == nil && ok(sc.Text) {
			return sc.Text, true
		}
	}
	return "", false
}

// onTasks: the footer's tasks have the focus. A narrow terminal cuts the
// hint ("1 shell · ente…" at 46 columns).
func onTasks(screen string) bool { return onTasksRE.MatchString(screen) }

func isTasks(screen string) bool { _, ok := parseTasks(screen); return ok }
func isTask(screen string) bool  { _, ok := parseTask(screen); return ok }

func (d *taskDriver) stop(ctx context.Context, sh shell, nth int) error {
	sc, err := d.s.terms.Screen(d.sid, 0)
	if err != nil {
		return rpc.FailedPrecondition("reading the terminal: %v", err)
	}
	if f, ok := parseFooter(sc.Text); !ok || f.shells == 0 {
		return errTasks
	}
	// Down goes to the footer's items, the tasks first; Right to the next.
	d.focused = true
	if _, ok := d.press(ctx, keyDown, onTasks); !ok {
		if _, ok := d.press(ctx, keyRight, onTasks); !ok {
			return errTasks
		}
	}
	// One task alone opens on its page, several as the list.
	screen, ok := d.press(ctx, "\r", func(t string) bool { return isTasks(t) || isTask(t) })
	if !ok {
		return errTasks
	}
	if command, page := parseTask(screen); page {
		if nth == 0 && sameCommand(command, sh.command) {
			return d.pressStop(ctx)
		}
		if screen, ok = d.press(ctx, keyLeft, isTasks); !ok {
			return errTasks
		}
	}
	for range 50 {
		l, _ := parseTasks(screen)
		if l.at < 0 {
			return errTasks
		}
		if rowMayBe(l.rows[l.at], sh.command) {
			page, ok := d.press(ctx, "\r", isTask)
			if !ok {
				return errTasks
			}
			if command, _ := parseTask(page); sameCommand(command, sh.command) {
				if nth == 0 {
					return d.pressStop(ctx)
				}
				nth--
			}
			if screen, ok = d.press(ctx, keyLeft, isTasks); !ok {
				return errTasks
			}
			l, _ = parseTasks(screen)
		}
		before := l
		screen, ok = d.press(ctx, keyDown, func(t string) bool {
			now, ok := parseTasks(t)
			return ok && now.at >= 0 && (now.at != before.at || strings.Join(now.rows, "\n") != strings.Join(before.rows, "\n"))
		})
		if !ok {
			return errTasks // the end of the list
		}
	}
	return errTasks
}

// pressStop presses x on the shell's page.
func (d *taskDriver) pressStop(ctx context.Context) error {
	if _, ok := d.press(ctx, "x", func(t string) bool { return !isTask(t) }); !ok {
		return rpc.FailedPrecondition("Claude Code did not stop the shell; see its terminal")
	}
	return nil
}

// close leaves the terminal at its prompt, whatever was reached and also
// when the caller has gone. Esc is pressed only on an open panel: at the
// prompt it would interrupt the agent.
func (d *taskDriver) close() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	for range 3 {
		sc, err := d.s.terms.Screen(d.sid, 0)
		if err != nil || !isTasks(sc.Text) && !isTask(sc.Text) {
			break
		}
		if _, ok := d.press(ctx, esc, func(t string) bool { return !isTasks(t) && !isTask(t) }); ok {
			break
		}
	}
	if d.focused {
		if sc, err := d.s.terms.Screen(d.sid, 0); err == nil && onTasks(sc.Text) {
			_ = d.s.terms.WriteUser(d.sid, []byte(keyUp))
		}
	}
}

// registerShells serves read_agent_shell and stop_agent_shell.
func (s *Service) registerShells(srv *rpc.Server) {
	srv.Unary("read_agent_shell", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetReadAgentShell()
		out, err := s.ReadShell(ctx, req.GetAgentId(), req.GetShellId(), int(req.GetMaxBytes()))
		if err != nil {
			return nil, err
		}
		return &avenv1.ServerFrame{Body: &avenv1.ServerFrame_ChatShellOutput{ChatShellOutput: out}}, nil
	})
	srv.Unary("stop_agent_shell", func(ctx context.Context, f *avenv1.ClientFrame) (*avenv1.ServerFrame, error) {
		req := f.GetStopAgentShell()
		return nil, s.StopShell(ctx, req.GetAgentId(), req.GetShellId())
	})
}

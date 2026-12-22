package chat

import (
	"context"
	"regexp"
	"slices"
	"strings"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// Setting the model. A row of the picker names a version ("Opus 5.6") by
// its alias, and what an alias picks is built into each Claude Code
// version: the catalog is one file that every installed version refreshes,
// while `/model opus` gives Opus 5.6 on 2.1.354 and Opus 5.5 on 2.1.348 and
// older, which most running agents are. All of them (2.1.328 to 2.1.354
// tried) take the full id, `/model claude-opus-5-6`. So the alias is typed
// where it gives the row's model, since the CLI saves what was typed as its
// default and an alias keeps following new versions, and the id where not.

// modelTries bounds the wait for the CLI's answer, in ModeSteps: it checks
// a full id with a request of its own.
const (
	modelTries = 20
	// screenTries is how long an answer seen on the screen waits for its
	// transcript record: the chat then shows the model from there, and an
	// earlier /model recorded late does not pass for the current one.
	screenTries = 4
)

// setModelRE and keptModelRE are Claude Code's answers to /model: "Set
// model to `Opus 5.6` and saved as your default for new sessions" (no
// backticks on the screen), "Kept model as Haiku 5.5".
var (
	setModelRE  = regexp.MustCompile("Set model to (?:`([^`\n]+)`|(.+?)(?: and | for | with | \\(|\\.?[ \t]*(?:\n|$)))")
	keptModelRE = regexp.MustCompile("Kept model as (?:`([^`\n]+)`|(.+?)(?: \\(|\\.?[ \t]*(?:\n|$)))")
)

// modelSet is the model an answer to /model says it set, "" when none.
func modelSet(answer string) string { return firstGroup(setModelRE, answer) }

func firstGroup(re *regexp.Regexp, s string) string {
	m := re.FindStringSubmatch(s)
	if m == nil {
		return ""
	}
	name, _, _ := strings.Cut(strings.TrimSpace(or(m[1], m[2])), " (")
	return name
}

// setModel types /model for want (a row's alias or id, or any other model
// name) and returns the model the CLI says it set. When that is not the
// row's model, the row's full id is typed too.
func (s *Service) setModel(ctx context.Context, a *avenv1.Agent, sid, want string) (string, error) {
	var row *avenv1.ChatModel
	for _, m := range s.models(a.GetKind()) {
		if want == m.Alias || want == m.Id {
			row = m
		}
	}
	version := ""
	if path := s.transcript(a, ""); path != "" {
		r := s.acquire(a.GetKind(), path)
		defer s.release(path)
		_, _ = r.Update()
		version = r.Version()
	}
	isRow := func(name string) bool { return strings.EqualFold(name, row.Name) || strings.EqualFold(name, row.Id) }
	arg := want
	if row != nil && want == row.Alias && modelRE.MatchString(row.Id) {
		if picks := s.aliasPicks(version, want); picks != "" && !isRow(picks) {
			arg = row.Id
		}
	}
	for {
		name := arg
		if row != nil {
			name = row.Name
		}
		answer, err := s.typeModel(ctx, a, sid, arg, name)
		if err != nil {
			return "", err
		}
		got := modelSet(answer)
		if got == "" {
			cli := strings.TrimSpace("Claude Code " + version)
			return "", rpc.FailedPrecondition("%s did not switch to %s: %s. If an update is installed, restart the agent to use it", cli, name, strings.TrimRight(clipText(answer, 200), ". \n"))
		}
		if arg != want || row == nil || want != row.Alias {
			return got, nil
		}
		s.setAliasPicks(version, want, got)
		if isRow(got) || !modelRE.MatchString(row.Id) {
			return got, nil
		}
		arg = row.Id
	}
}

// typeModel types "/model <arg>" and returns the CLI's answer: from the
// transcript, else from the screen under the command just typed (an answer
// to an earlier /model may still show there).
func (s *Service) typeModel(ctx context.Context, a *avenv1.Agent, sid, arg, name string) (string, error) {
	line := "/model " + arg
	var r *Reader
	before := 0
	if path := s.transcript(a, ""); path != "" {
		r = s.acquire(a.GetKind(), path)
		defer s.release(path)
		_, _ = r.Update()
		before, _, _ = r.ModelAnswer()
	}
	shown := 0
	if sc, err := s.terms.Screen(sid, 0); err == nil {
		shown, _ = screenAnswer(sc.Text, line)
	}
	if err := s.terms.SubmitUser(sid, []byte(line)); err != nil {
		return "", rpc.FailedPrecondition("typing into the terminal: %v", err)
	}
	onScreen, seen := "", 0
	for range modelTries {
		s.sleep(ctx, s.opts.ModeStep)
		if ctx.Err() != nil {
			return "", ctx.Err()
		}
		if r != nil {
			_, _ = r.Update()
			if n, to, answer := r.ModelAnswer(); n != before && to == arg {
				return answer, nil
			}
		}
		sc, err := s.terms.Screen(sid, 0)
		if err != nil {
			continue
		}
		if n, answer := screenAnswer(sc.Text, line); n > shown && answer != "" {
			onScreen = answer // read again: the frame may have been half drawn
			if seen++; seen >= screenTries {
				return onScreen, nil
			}
		} else if panelAsks(sc.Text) {
			return "", rpc.FailedPrecondition("Claude Code asks about %s in the terminal; answer it there", name)
		}
	}
	if onScreen != "" {
		return onScreen, nil
	}
	return "", rpc.FailedPrecondition("Claude Code did not confirm the switch to %s; see its terminal", name)
}

// panelAsks reports whether an open panel offers choices ("❯ No, keep my
// current model"). While Claude Code checks a model it shows an empty one.
func panelAsks(text string) bool {
	p, ok := findPanel(text)
	return ok && slices.ContainsFunc(p.body, func(l string) bool { return strings.HasPrefix(strings.TrimSpace(l), "❯") })
}

// screenAnswer counts the times the command line shows on the screen
// ("❯ /model opus") and returns the "⎿" text under the last one.
func screenAnswer(text, line string) (n int, answer string) {
	lines := strings.Split(strings.ReplaceAll(text, "\r", ""), "\n")
	for i, l := range lines {
		if cmd, ok := strings.CutPrefix(strings.TrimSpace(l), "❯"); !ok || strings.TrimSpace(cmd) != line {
			continue
		}
		n, answer = n+1, ""
		for _, out := range lines[i+1:] {
			out = strings.TrimSpace(out)
			if t, ok := strings.CutPrefix(out, "⎿"); ok && answer == "" {
				answer = strings.TrimSpace(t)
			} else if answer != "" && out != "" && !strings.HasPrefix(out, "❯") && !isAnyRule(out) {
				answer += " " + out // wrapped at the terminal's width
			} else {
				break
			}
		}
	}
	return n, answer
}

// aliasPicks is the model alias picked the last time it was typed into
// Claude Code version, "" when not known.
func (s *Service) aliasPicks(version, alias string) string {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.aliases[version+" "+alias]
}

func (s *Service) setAliasPicks(version, alias, name string) {
	if version == "" {
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.aliases[version+" "+alias] = name
}

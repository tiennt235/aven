package chat

import (
	"context"
	"encoding/json"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// What Claude Code's footer shows besides the permission mode: "⏵⏵ bypass
// permissions on · PR #193 · 1 shell · ⧉ 9 · esc to interrupt · ↓ to
// manage" (2.1.358). The screen has the counts, the transcript the details:
// each background shell's command and output file, each artifact's title and
// address, the pull request's page.
//
// "⧉ N" counts the artifacts published since the CLI was started (a resumed
// session starts at 0), so the chat, which lists all of the conversation's,
// may show more.

// footer is what a screen's footer shows: 0 for what is not there, notSaid
// for what may have been cut off at the terminal's width.
type footer struct{ pr, shells, artifacts int }

const notSaid = -1

var (
	footPRRE       = regexp.MustCompile(`^PR #(\d+)$`)
	footShellsRE   = regexp.MustCompile(`(?:^|, )(\d+) shells?(?:,|$)`)
	footArtifactRE = regexp.MustCompile(`^⧉ (\d+)$`)
	// Every whole footer has one of these: it ends with the key for its
	// background tasks when there are any, else names Shift+Tab.
	footWholeRE = regexp.MustCompile(`↓ to manage|enter to view tasks|shift\+tab to cycle\)|\? for shortcuts`)
	// The items come in this order: pull request, tasks, artifacts, keys.
	// One that shows says that what is missing before it is not there.
	footTasksRE = regexp.MustCompile(`^\d+ (?:shell|monitor|\S+ agent)`)
	footKeysRE  = regexp.MustCompile(`^(?:esc to|←|↓|enter to view)`)
)

// parseFooter reads the footer under Claude Code's input line; false when
// the screen shows none (a panel or a prompt is drawn over it).
func parseFooter(screen string) (footer, bool) {
	lines := strings.Split(strings.ReplaceAll(screen, "\r", ""), "\n")
	at := -1
	for i := range lines {
		if isPrompt(lines, i) {
			at = i
		}
	}
	if at < 0 {
		return footer{}, false
	}
	for at++; at < len(lines) && !isRule(lines[at], '─'); at++ {
	}
	if at >= len(lines) {
		return footer{}, false
	}
	f := footer{notSaid, notSaid, notSaid}
	seen := false
	none := func(items ...*int) {
		for _, n := range items {
			if *n == notSaid {
				*n = 0
			}
		}
	}
	for _, l := range lines[at+1:] {
		if l = strings.TrimSpace(l); l == "" {
			continue
		}
		seen = true
		// Shift+Tab is named only while nothing runs in the background.
		if strings.Contains(l, "(shift") {
			none(&f.shells)
		}
		for _, part := range strings.Split(l, " · ") {
			part = strings.TrimSpace(part)
			if m := footPRRE.FindStringSubmatch(part); m != nil {
				f.pr, _ = strconv.Atoi(m[1])
			}
			if m := footShellsRE.FindStringSubmatch(part); m != nil {
				f.shells, _ = strconv.Atoi(m[1])
			}
			if m := footArtifactRE.FindStringSubmatch(part); m != nil {
				f.artifacts, _ = strconv.Atoi(m[1])
			}
			switch {
			case footTasksRE.MatchString(part):
				none(&f.pr)
			case strings.HasPrefix(part, "⧉"):
				none(&f.pr, &f.shells)
			case footKeysRE.MatchString(part):
				none(&f.pr, &f.shells, &f.artifacts)
			}
		}
		if footWholeRE.MatchString(l) && !strings.HasSuffix(l, "…") {
			none(&f.pr, &f.shells, &f.artifacts)
		}
	}
	return f, seen
}

// shell is a background command the transcript names.
type shell struct {
	id, command, description, output string
	startedMs                        int64
	done                             bool
}

const (
	// maxShellCommand bounds a shell's command in the chat's state.
	maxShellCommand = 2 << 10
	// maxArtifacts bounds the artifacts in the chat's state.
	maxArtifacts = 50
)

// extras is what a Reader keeps for the footer's items.
type extras struct {
	calls     map[string]toolCall // Bash and artifact calls waiting for their result, by tool_use id
	bashInput string              // the last "!" command, whose output follows
	shells    []*shell            // oldest first
	arts      []*avenv1.ChatArtifact
	titles    map[string]string // artifact address → title
	prs       map[int]string    // pull request number → its page
	lastPR    int
}

type toolCall struct {
	name, command, description, title string
}

func newExtras() extras {
	return extras{calls: map[string]toolCall{}, titles: map[string]string{}, prs: map[int]string{}}
}

// artifactTool is the name of an artifacts MCP server's tool
// ("mcp__claude-artifacts__publish_files" → "publish_files"), else "".
func artifactTool(name string) string {
	rest, ok := strings.CutPrefix(name, "mcp__")
	if !ok {
		return ""
	}
	server, tool, ok := strings.Cut(rest, "__")
	if !ok || !strings.Contains(strings.ToLower(server), "artifact") {
		return ""
	}
	return tool
}

// publishes are the tools that put a version of an artifact online.
var publishes = map[string]bool{"publish_files": true, "publish_version": true, "edit_version": true, "create_from_type": true}

func (r *Reader) noteCall(b claudeBlock) {
	switch {
	case b.Name == "Bash":
		r.ex.calls[b.ID] = toolCall{name: b.Name, command: str(b.Input, "command"), description: str(b.Input, "description")}
	case b.Name == "TaskStop" || b.Name == "KillShell" || artifactTool(b.Name) != "":
		r.ex.calls[b.ID] = toolCall{name: b.Name, title: str(b.Input, "title")}
	}
}

// noteResult reads the result of a call noteCall kept.
func (r *Reader) noteResult(rec *claudeRecord, b claudeBlock, at int64) {
	c, ok := r.ex.calls[b.ToolUseID]
	if !ok {
		return
	}
	delete(r.ex.calls, b.ToolUseID)
	if b.IsError {
		return
	}
	if tool := artifactTool(c.name); tool != "" {
		r.artifactResult(b.Content, c.title, publishes[tool], at)
		return
	}
	var res struct {
		Task   string `json:"backgroundTaskId"`
		Output string `json:"backgroundOutputPath"`
		// TaskStop, KillShell.
		Stopped string `json:"task_id"`
		Shell   string `json:"shell_id"`
	}
	if len(rec.ToolUseResult) == 0 || json.Unmarshal(rec.ToolUseResult, &res) != nil {
		return
	}
	if c.name != "Bash" {
		r.shellEnded(or(res.Stopped, res.Shell))
	} else if res.Task != "" {
		if res.Output == "" { // older versions name it in the text only
			if m := backgroundRE.FindStringSubmatch(blockText(b.Content)); m != nil {
				res.Output = m[2]
			}
		}
		r.addShell(&shell{id: res.Task, command: c.command, description: c.description, output: res.Output, startedMs: at})
	}
}

// backgroundRE: "Command running in background with ID: b8mslguwm. Output is
// being written to: /tmp/…/tasks/b8mslguwm.output.", "Command was manually
// backgrounded by user with ID: …".
var backgroundRE = regexp.MustCompile(`background(?:ed)? (?:by user )?with ID: (\w+)\. Output is being written to: (\S+\.output)\b`)

func (r *Reader) addShell(s *shell) {
	if slices.ContainsFunc(r.ex.shells, func(x *shell) bool { return x.id == s.id }) {
		return
	}
	s.command = clipText(strings.TrimSpace(s.command), maxShellCommand)
	r.ex.shells = append(r.ex.shells, s)
	r.rev++
}

func (r *Reader) shellEnded(id string) {
	for _, s := range r.ex.shells {
		if id != "" && s.id == id && !s.done {
			s.done = true
			r.rev++
		}
	}
}

var (
	taskIDRE   = regexp.MustCompile(`<task-id>([^<]+)</task-id>`)
	taskDoneRE = regexp.MustCompile(`<status>(?:completed|failed|killed|stopped)</status>`)
)

// taskNotice reads a task notification: the shell it names has ended.
func (r *Reader) taskNotice(text string) {
	if !strings.Contains(text, "<task-notification>") || !taskDoneRE.MatchString(text) {
		return
	}
	if m := taskIDRE.FindStringSubmatch(text); m != nil {
		r.shellEnded(strings.TrimSpace(m[1]))
	}
}

// userShell reads a "!" command and, from its output, that the user moved it
// to the background.
func (r *Reader) userShell(msg string, at int64) {
	if m := bashInputRE.FindStringSubmatch(msg); m != nil {
		r.ex.bashInput = strings.TrimSpace(m[1])
	} else if strings.HasPrefix(msg, "<bash-stdout>") {
		if m := backgroundRE.FindStringSubmatch(msg); m != nil {
			r.addShell(&shell{id: m[1], command: r.ex.bashInput, output: m[2], startedMs: at})
		}
	}
}

// artifactResult reads what an artifacts tool answered: a JSON object with
// the page's address, in the first text block. Other tools (get_artifact)
// only tell its title.
func (r *Reader) artifactResult(content json.RawMessage, title string, published bool, at int64) {
	text := ""
	if json.Unmarshal(content, &text) != nil {
		var blocks []claudeBlock
		if json.Unmarshal(content, &blocks) != nil || len(blocks) == 0 {
			return
		}
		text = blocks[0].Text
	}
	var res struct {
		URL   string `json:"url"`
		Title string `json:"title"`
		Read  string `json:"read"`
	}
	// The object may be followed by a reminder in words.
	if json.NewDecoder(strings.NewReader(text)).Decode(&res) != nil {
		return
	}
	if published {
		r.publishedArtifact(res.URL, or(res.Title, title), res.Read, at)
	} else if res.Title != "" && artifactURL(res.URL) {
		r.nameArtifact(res.URL, res.Title)
	}
}

// artifactURL: only a claude.ai page is offered as a link.
func artifactURL(s string) bool {
	u, err := url.Parse(s)
	return err == nil && u.Scheme == "https" && u.Host == "claude.ai" && strings.Contains(u.Path, "/artifact")
}

func (r *Reader) nameArtifact(page, title string) {
	title = oneLineN(title, 200)
	if title == "" || r.ex.titles[page] == title {
		return
	}
	r.ex.titles[page] = title
	for _, a := range r.ex.arts {
		if a.Url == page {
			a.Title = title
			r.rev++
		}
	}
}

func (r *Reader) publishedArtifact(page, title, audience string, at int64) {
	if !artifactURL(page) {
		return
	}
	a := &avenv1.ChatArtifact{Url: page}
	if i := slices.IndexFunc(r.ex.arts, func(x *avenv1.ChatArtifact) bool { return x.Url == page }); i >= 0 {
		a = r.ex.arts[i]
		r.ex.arts = slices.Delete(r.ex.arts, i, i+1)
	}
	r.ex.arts = append(r.ex.arts, a)
	a.UpdatedAtUnixMs, a.Audience = at, or(audience, a.Audience)
	r.rev++
	r.nameArtifact(page, title)
	a.Title = r.ex.titles[page]
}

// pullRequest reads a pr-link record.
func (r *Reader) pullRequest(n int, page string) {
	if u, err := url.Parse(page); n <= 0 || err != nil || u.Scheme != "https" {
		return
	}
	if r.ex.lastPR != n || r.ex.prs[n] != page {
		r.ex.lastPR, r.ex.prs[n] = n, page
		r.rev++
	}
}

// Shells are the background shells started at or after since (unix ms) that
// the transcript does not say ended, newest first.
func (r *Reader) Shells(since int64) []shell {
	r.mu.Lock()
	defer r.mu.Unlock()
	var out []shell
	for _, s := range slices.Backward(r.ex.shells) {
		if !s.done && s.startedMs >= since {
			out = append(out, *s)
		}
	}
	return out
}

// Shell is the background shell with the given id, ended or not.
func (r *Reader) Shell(id string) (shell, bool) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, s := range r.ex.shells {
		if s.id == id {
			return *s, true
		}
	}
	return shell{}, false
}

// Artifacts are the newest maxArtifacts artifacts published, the last
// published first, and how many there are.
func (r *Reader) Artifacts() (list []*avenv1.ChatArtifact, n int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	for _, a := range slices.Backward(r.ex.arts) {
		if len(list) == maxArtifacts {
			break
		}
		list = append(list, &avenv1.ChatArtifact{Title: a.Title, Url: a.Url, UpdatedAtUnixMs: a.UpdatedAtUnixMs, Audience: a.Audience})
	}
	return list, len(r.ex.arts)
}

// PullRequest is the page of pull request n, and the last one linked.
func (r *Reader) PullRequest(n int) (page string, last int) {
	r.mu.Lock()
	defer r.mu.Unlock()
	return r.ex.prs[n], r.ex.lastPR
}

// watchFooter is what a watch remembers of the footer: the pull request and
// artifacts as last said, notSaid before.
type watchFooter struct {
	read          time.Time
	session       string
	pr, artifacts int
	// extra is how many more shells the footer counts than the transcript
	// has running (fewer when negative: ends it does not record). The two
	// change at different moments, so a difference counts once two footers
	// in a row show it with the same shells running.
	extra   int
	seen    int    // the last footer's difference
	seenFor string // the shells running then
	prURL   string // the origin remote's page for prFor
	prFor   int
}

// footerItems sets the state's pull request, shells and artifacts.
func (w *watch) footerItems(ctx context.Context, st *avenv1.AgentChatState, live bool) {
	if w.a.GetKind() != kindClaude {
		return
	}
	f := &w.foot
	if f.session != st.SessionId {
		*f = watchFooter{session: st.SessionId, pr: notSaid, artifacts: notSaid}
	}
	var open []shell
	if live && w.r != nil {
		// Shells end with the CLI that started them.
		open = w.r.Shells(w.a.GetStartedAtUnixMs())
	}
	// A render costs up to 50 ms; the footer can lag a little.
	if live && w.s.terms != nil && time.Since(f.read) >= 2*w.s.opts.ScreenEvery {
		f.read = time.Now()
		if sc, err := w.s.terms.Screen(st.SessionId, 0); err == nil {
			if got, ok := parseFooter(sc.Text); ok {
				if got.pr != notSaid {
					f.pr = got.pr
				}
				if got.artifacts != notSaid {
					f.artifacts = got.artifacts
				}
				if got.shells != notSaid {
					f.count(got.shells, open)
				}
			}
		}
	}

	pr := max(f.pr, 0)
	if f.pr == notSaid && w.r != nil && live {
		_, pr = w.r.PullRequest(0)
	}
	if pr > 0 {
		page := ""
		if w.r != nil {
			page, _ = w.r.PullRequest(pr)
		}
		if page == "" {
			page = f.repoPage(ctx, w.s, w.a.GetCwd(), pr)
		}
		st.PullRequest = &avenv1.ChatPullRequest{Number: uint32(pr), Url: page}
	}
	if live {
		n := max(0, len(open)+f.extra)
		open = open[:min(n, len(open))]
		st.RunningShells = uint32(n)
		for _, s := range open {
			st.Shells = append(st.Shells, &avenv1.ChatShell{Id: s.id, Command: s.command, Description: s.description, StartedAtUnixMs: s.startedMs})
		}
	}
	n := 0
	if w.r != nil {
		st.Artifacts, n = w.r.Artifacts()
	}
	st.PublishedArtifacts = uint32(max(n, f.artifacts))
}

// count takes a footer's number of shells, with those the transcript has
// running.
func (f *watchFooter) count(n int, open []shell) {
	var ids strings.Builder
	for _, s := range open {
		ids.WriteString(s.id + " ")
	}
	extra := n - len(open)
	if extra == 0 || extra == f.seen && ids.String() == f.seenFor {
		f.extra = extra
	}
	f.seen, f.seenFor = extra, ids.String()
}

// repoPage is pull request n's page in the repository dir's origin names,
// looked up once per number.
func (f *watchFooter) repoPage(ctx context.Context, s *Service, dir string, n int) string {
	if f.prFor != n {
		f.prFor, f.prURL = n, ""
		if s.opts.OriginRepo != nil && dir != "" {
			if repo := s.opts.OriginRepo(ctx, dir); repo != "" {
				f.prURL = "https://github.com/" + repo + "/pull/" + strconv.Itoa(n)
			}
		}
	}
	return f.prURL
}

package github

import (
	"context"
	"errors"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

func TestParseRepo(t *testing.T) {
	for in, want := range map[string]string{
		"https://github.com/acme/widgets.git":         "acme/widgets",
		"https://github.com/acme/widgets":             "acme/widgets",
		"https://github.com/acme/widgets/":            "acme/widgets",
		"https://user@github.com/acme/widgets.git":    "acme/widgets",
		"http://www.github.com/acme/widgets":          "acme/widgets",
		"git@github.com:acme/widgets.git":             "acme/widgets",
		"github.com:acme/widgets":                     "acme/widgets",
		"ssh://git@github.com/acme/widgets.git":       "acme/widgets",
		"ssh://git@ssh.github.com:443/acme/widgets":   "acme/widgets",
		"git://github.com/acme/widgets.git":           "acme/widgets",
		"https://gitlab.com/acme/widgets.git":         "",
		"git@gitlab.com:acme/widgets.git":             "",
		"https://github.com/acme":                     "",
		"https://github.com/acme/widgets/tree/main":   "",
		"/srv/git/widgets.git":                        "",
		"file:///srv/git/widgets.git":                 "",
		"":                                            "",
		"https://github.example.com/acme/widgets.git": "",
	} {
		if got := parseRepo(in); got != want {
			t.Errorf("parseRepo(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestOriginRepoFromRealGit(t *testing.T) {
	ctx := context.Background()
	for origin, want := range map[string]string{
		"git@github.com:acme/widgets.git":     "acme/widgets",
		"ssh://git@github.com/acme/tools":     "acme/tools",
		"https://github.com/Other/Thing.git":  "Other/Thing",
		"https://gitlab.com/acme/widgets.git": "",
		"":                                    "",
	} {
		if got := originRepo(ctx, newRepo(t, origin)); got != want {
			t.Errorf("origin %q: got %q, want %q", origin, got, want)
		}
	}
}

func TestTokenPicksOwnersAccount(t *testing.T) {
	log := fakeGh(t)
	ctx := context.Background()
	r := newResolver()
	if r.source() != "gh" {
		t.Fatalf("source = %q", r.source())
	}
	for owner, want := range map[string]string{"acme": "tok-acme", "ACME": "tok-acme", "other": "tok-active", "broken": "tok-active"} {
		got, err := r.token(ctx, owner)
		if err != nil || got != want {
			t.Errorf("token(%q) = %q, %v; want %q", owner, got, err, want)
		}
	}
	active, logins, err := r.accounts(ctx)
	if err != nil || active != "me" || strings.Join(logins, ",") != "me,acme" {
		t.Fatalf("accounts = %q %q %v", active, logins, err)
	}
	// One resolver asks gh once per account.
	data, _ := os.ReadFile(log)
	if n := strings.Count(string(data), "auth status"); n != 1 {
		t.Errorf("gh auth status ran %d times:\n%s", n, data)
	}

	t.Setenv("GITHUB_TOKEN", "tok-env")
	r = newResolver()
	if got, _ := r.token(ctx, "acme"); got != "tok-env" || r.source() != "env" {
		t.Errorf("with GITHUB_TOKEN: token %q source %q", got, r.source())
	}
}

func TestTokenTextFallbackForOldGh(t *testing.T) {
	if testing.Short() {
		t.Skip()
	}
	fakeGh(t) // for PATH handling and the Windows skip
	dir := t.TempDir()
	writeScript(t, filepath.Join(dir, "gh"), `#!/bin/sh
case "$*" in
*--json*) echo "unknown flag: --json" >&2; exit 1 ;;
"auth status --hostname github.com") cat <<EOF
github.com
  ✓ Logged in to github.com account me (keyring)
  - Active account: false
  ✓ Logged in to github.com account acme (keyring)
  - Active account: true
EOF
;;
"auth token --hostname github.com --user me") echo tok-active ;;
*) exit 1 ;;
esac
`)
	t.Setenv("PATH", dir+string(os.PathListSeparator)+os.Getenv("PATH"))
	active, logins, err := newResolver().accounts(context.Background())
	if err != nil || active != "acme" || strings.Join(logins, ",") != "me,acme" {
		t.Fatalf("accounts = %q %q %v", active, logins, err)
	}
	if tok, err := newResolver().token(context.Background(), "me"); err != nil || tok != "tok-active" {
		t.Fatalf("token = %q %v", tok, err)
	}
}

func TestParseAuthStatusTextOldFormat(t *testing.T) {
	active, logins := parseAuthStatusText("github.com\n  ✓ Logged in to github.com as octo (oauth_token)\n")
	if active != "octo" || len(logins) != 1 {
		t.Fatalf("got %q %q", active, logins)
	}
}

func TestStatus(t *testing.T) {
	f := newFixture(t)
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	status := func() *avenv1.GitHubStatus {
		t.Helper()
		r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetGithubStatus{GetGithubStatus: &avenv1.GetGitHubStatusRequest{}}})
		if r.GetError() != nil {
			t.Fatal(r.GetError())
		}
		return r.GetGithubStatus()
	}

	fakeGh(t)
	st := status()
	if !st.Authenticated || st.Source != "gh" || st.Login != "me" || strings.Join(st.Logins, ",") != "me,acme" || st.Error != "" {
		t.Fatalf("gh status: %v", st)
	}

	t.Setenv("GITHUB_TOKEN", "tok-env")
	st = status()
	if !st.Authenticated || st.Source != "env" || st.Login != "envuser" {
		t.Fatalf("env status: %v", st)
	}
	t.Setenv("GITHUB_TOKEN", "bad")
	st = status()
	if st.Authenticated || !strings.Contains(st.Error, "401") || !strings.Contains(st.Error, "Bad credentials") {
		t.Fatalf("bad env token status: %v", st)
	}

	t.Setenv("GITHUB_TOKEN", "")
	noGh(t)
	st = status()
	if st.Authenticated || st.Source != "" || !strings.Contains(st.Error, "gh auth login") {
		t.Fatalf("no gh status: %v", st)
	}
}

// TestFetchFillsEverything checks the mapping of every PullRequest field,
// PR selection, batching per repo, and items without PRs.
func TestFetchFillsEverything(t *testing.T) {
	ghLog := fakeGh(t)
	f := newFixture(t)
	p := f.addProject("git@github.com:acme/widgets.git")
	feat := f.addWorktree(p, "feat")
	f.addWorktree(p, "nopr")
	old := f.addWorktree(p, "old")
	detached := f.addWorktree(p, "detached")
	run(t, detached.Path, "checkout", "-q", "--detach")
	other := f.addProject("https://github.com/someone/thing")
	f.addWorktree(other, "x")
	gitlab := f.addProject("https://gitlab.com/acme/widgets.git")
	f.addWorktree(gitlab, "y")
	f.gh.setPRs("someone/thing")

	pr := newPR(7, "feat").withChecks(
		checkRun("build", "COMPLETED", "SUCCESS", 1, "github-actions"),
		checkRun("lint", "COMPLETED", "SKIPPED", 2, "github-actions"),
		checkRun("test", "COMPLETED", "FAILURE", 3, "github-actions"),
		checkRun("e2e", "IN_PROGRESS", "", 4, "github-actions"),
		statusContext("ci/legacy", "PENDING"),
		statusContext("deploy", "SUCCESS"),
	)
	pr["title"], pr["isDraft"], pr["reviewDecision"], pr["mergeable"] = "Add feat", true, "CHANGES_REQUESTED", "CONFLICTING"
	pr["author"] = map[string]any{"login": "octo"}
	pr["updatedAt"] = "2026-12-02T03:04:05Z"
	pr["reviewThreads"] = map[string]any{"nodes": []any{
		map[string]any{"isResolved": false}, map[string]any{"isResolved": true}, map[string]any{"isResolved": false},
	}}
	// "old" has a newer merged PR, an older open PR, and a newer open PR from a fork.
	merged := newPR(3, "old")
	merged["state"], merged["updatedAt"] = "MERGED", "2026-12-05T00:00:00Z"
	open := newPR(4, "old")
	open["updatedAt"] = "2026-11-01T00:00:00Z"
	fork := newPR(5, "old")
	fork["updatedAt"], fork["headRepository"] = "2026-12-06T00:00:00Z", map[string]any{"nameWithOwner": "stranger/widgets"}
	f.gh.setPRs("acme/widgets", pr, merged, open, fork)

	f.refresh()
	// 3 projects × main + feat, nopr, old, detached, x, y.
	if all := f.svc.ListPullRequests(context.Background(), ""); len(all) != 9 {
		t.Fatalf("got %d items: %v", len(all), all)
	}
	items := f.items(p.Id)
	for k, v := range f.items(other.Id) {
		if k != "main" {
			items[k] = v
		}
	}
	items["y"] = f.items(gitlab.Id)["y"]

	got := items["feat"]
	if got.WorktreeId != feat.Id || got.ProjectId != p.Id || got.Repo != "acme/widgets" || got.Error != "" || got.FetchedAtUnixMs == 0 {
		t.Fatalf("feat item: %v", got)
	}
	g := got.PullRequest
	want := &avenv1.PullRequest{
		Number: 7, Title: "Add feat", Url: "https://github.com/acme/widgets/pull/7",
		State: avenv1.PullRequestState_PULL_REQUEST_STATE_OPEN, IsDraft: true,
		HeadBranch: "feat", BaseBranch: "main", Author: "octo",
		ChecksState: avenv1.ChecksState_CHECKS_STATE_FAILURE, ChecksTotal: 6, ChecksPassed: 3, ChecksFailed: 1, ChecksPending: 2,
		ReviewDecision:    avenv1.ReviewDecision_REVIEW_DECISION_CHANGES_REQUESTED,
		UnresolvedThreads: 2, Mergeable: avenv1.Mergeable_MERGEABLE_CONFLICTING,
		UpdatedAtUnixMs: time.Date(2026, 12, 2, 3, 4, 5, 0, time.UTC).UnixMilli(),
	}
	unfinished := g.UnfinishedOrFailedChecks
	g.UnfinishedOrFailedChecks = nil
	if g.String() != want.String() {
		t.Fatalf("pull request:\n got %v\nwant %v", g, want)
	}
	var names []string
	for _, c := range unfinished {
		names = append(names, c.Name+"="+c.State)
	}
	if strings.Join(names, ",") != "test=failure,e2e=in_progress,ci/legacy=pending" {
		t.Fatalf("unfinished checks: %v", names)
	}

	if n := items["old"].GetPullRequest().GetNumber(); n != 4 {
		t.Errorf("old branch picked PR %d, want the open one from the repo (4)", n)
	}
	if items["old"].WorktreeId != old.Id {
		t.Errorf("old item: %v", items["old"])
	}
	for _, b := range []string{"nopr", "", "main", "x"} {
		it := items[b]
		if it == nil || it.PullRequest != nil || it.Error != "" {
			t.Errorf("branch %q: want an item without PR, got %v", b, it)
		}
	}
	if it := items["y"]; it == nil || it.Repo != "" || it.Error != "" {
		t.Errorf("gitlab item: %v", it)
	}

	// One query per GitHub repo, every branch batched, each with its owner's token.
	calls := f.gh.calls()
	if len(calls) != 2 {
		t.Fatalf("graphql calls: %+v", calls)
	}
	for _, c := range calls {
		switch c.repo {
		case "acme/widgets":
			if c.token != "tok-acme" || strings.Join(c.branches, ",") != "feat,nopr,old" {
				t.Errorf("acme call: %+v", c)
			}
		case "someone/thing":
			if c.token != "tok-active" || strings.Join(c.branches, ",") != "x" {
				t.Errorf("someone call: %+v", c)
			}
		default:
			t.Errorf("unexpected call %+v", c)
		}
	}
	if data, _ := os.ReadFile(ghLog); strings.Count(string(data), "auth status") != 1 {
		t.Errorf("gh called more than needed:\n%s", data)
	}
}

func TestErrorsArePerWorktree(t *testing.T) {
	f := newFixture(t)
	p := f.addProject("https://github.com/acme/widgets")
	f.addWorktree(p, "feat")
	q := f.addProject("https://github.com/acme/missing")
	f.addWorktree(q, "gone")
	f.gh.setPRs("acme/widgets", newPR(1, "feat"))

	// No gh, no token: items carry the auth error, nothing crashes.
	noGh(t)
	f.refresh()
	for b, it := range f.items("") {
		if b == "main" {
			continue
		}
		if !strings.Contains(it.Error, "gh auth login") {
			t.Errorf("%s: error %q", b, it.Error)
		}
	}

	t.Setenv("GITHUB_TOKEN", "tok-env")
	f.refresh()
	items := f.items("")
	if items["feat"].Error != "" || items["feat"].PullRequest.GetNumber() != 1 {
		t.Errorf("feat: %v", items["feat"])
	}
	if e := items["gone"].Error; !strings.Contains(e, "200") || !strings.Contains(e, "Could not resolve to a Repository") {
		t.Errorf("missing repo error %q", e)
	}

	// A failing fetch keeps the last known PR next to the error.
	t.Setenv("GITHUB_TOKEN", "revoked")
	f.refresh()
	it := f.items(p.Id)["feat"]
	if it.PullRequest.GetNumber() != 1 || !strings.Contains(it.Error, "401 Unauthorized: Bad credentials") {
		t.Errorf("after auth failure: %v", it)
	}
}

func TestPublishesOnlyChanges(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "tok-env")
	f := newFixture(t)
	p := f.addProject("https://github.com/acme/widgets")
	f.addWorktree(p, "feat")
	f.gh.setPRs("acme/widgets", newPR(1, "feat"))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := f.bus.Subscribe(ctx)
	drain := func() []*avenv1.WorktreePullRequest {
		var out []*avenv1.WorktreePullRequest
		for {
			select {
			case e := <-evs:
				if it := e.GetPullRequestUpserted(); it != nil {
					out = append(out, it)
				}
			default:
				return out
			}
		}
	}

	f.refresh()
	if got := drain(); len(got) != 2 { // feat and main
		t.Fatalf("first fetch published %d events", len(got))
	}
	time.Sleep(5 * time.Millisecond) // fetched_at moves on
	f.refresh()
	if got := drain(); len(got) != 0 {
		t.Fatalf("unchanged fetch published %v", got)
	}
	pr := newPR(1, "feat")
	pr["title"] = "Renamed"
	f.gh.setPRs("acme/widgets", pr)
	f.refresh()
	got := drain()
	if len(got) != 1 || got[0].GetPullRequest().GetTitle() != "Renamed" {
		t.Fatalf("change published %v", got)
	}
}

// TestPollingCadence runs Run with short intervals: fast while checks are
// pending, slow otherwise, and right away on worktree events and refresh.
func TestPollingCadence(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "tok-env")
	f := newFixture(t)
	p := f.addProject("https://github.com/acme/widgets")
	f.addWorktree(p, "feat")
	f.gh.setPRs("acme/widgets", newPR(1, "feat").withChecks(checkRun("ci", "QUEUED", "", 1, "github-actions")))
	f.svc.slow, f.svc.fast, f.svc.debounce = time.Hour, 30*time.Millisecond, 10*time.Millisecond

	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { f.svc.Run(ctx); close(done) }()
	defer func() { cancel(); <-done }()

	eventually(t, "fast polls while pending", func() bool { return len(f.gh.calls()) >= 5 })

	// Checks finish: the next poll sees it and polling drops to slow.
	f.gh.setPRs("acme/widgets", newPR(1, "feat").withChecks(checkRun("ci", "COMPLETED", "SUCCESS", 1, "github-actions")))
	eventually(t, "checks done", func() bool {
		return f.items(p.Id)["feat"].GetPullRequest().GetChecksState() == avenv1.ChecksState_CHECKS_STATE_SUCCESS
	})
	time.Sleep(50 * time.Millisecond)
	n := len(f.gh.calls())
	time.Sleep(200 * time.Millisecond)
	if m := len(f.gh.calls()); m != n {
		t.Fatalf("polled %d times with nothing pending and a 1h interval", m-n)
	}

	// A new worktree triggers a poll that finds its PR.
	f.gh.setPRs("acme/widgets", newPR(1, "feat"), newPR(2, "second"))
	f.addWorktree(p, "second") // publishes worktree_upserted
	eventually(t, "poll after worktree_upserted", func() bool {
		return f.items(p.Id)["second"].GetPullRequest().GetNumber() == 2
	})

	// refresh_pull_requests fetches at once.
	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	n = len(f.gh.calls())
	r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RefreshPullRequests{RefreshPullRequests: &avenv1.RefreshPullRequestsRequest{ProjectId: p.Id}}})
	if r.GetOk() == nil || len(f.gh.calls()) != n+1 {
		t.Fatalf("refresh: %v, calls %d → %d", r, n, len(f.gh.calls()))
	}
	r = c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_RefreshPullRequests{RefreshPullRequests: &avenv1.RefreshPullRequestsRequest{WorktreeId: "wt_nope"}}})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("refresh unknown worktree: %v", r)
	}
}

func TestRateLimitBackoff(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "tok-env")
	for name, limit := range map[string]func(http.ResponseWriter){
		"primary 403": func(w http.ResponseWriter) {
			w.Header().Set("X-Ratelimit-Remaining", "0")
			w.Header().Set("X-Ratelimit-Reset", strconv.FormatInt(time.Now().Add(1500*time.Millisecond).Unix()+1, 10))
			writeJSON(w, http.StatusForbidden, map[string]string{"message": "API rate limit exceeded"})
		},
		"secondary 429": func(w http.ResponseWriter) {
			w.Header().Set("Retry-After", "1")
			writeJSON(w, http.StatusTooManyRequests, map[string]string{"message": "You have exceeded a secondary rate limit"})
		},
		"graphql RATE_LIMITED": func(w http.ResponseWriter) {
			w.Header().Set("X-Ratelimit-Reset", strconv.FormatInt(time.Now().Add(1500*time.Millisecond).Unix()+1, 10))
			writeJSON(w, http.StatusOK, map[string]any{"errors": []map[string]string{{"type": "RATE_LIMITED", "message": "API rate limit exceeded"}}})
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			p := f.addProject("https://github.com/acme/widgets")
			f.addWorktree(p, "feat")
			f.gh.setPRs("acme/widgets", newPR(1, "feat"))
			f.gh.limited = []func(http.ResponseWriter){limit}
			f.svc.slow, f.svc.fast = 20*time.Millisecond, 20*time.Millisecond

			ctx, cancel := context.WithCancel(context.Background())
			done := make(chan struct{})
			go func() { f.svc.Run(ctx); close(done) }()
			defer func() { cancel(); <-done }()

			eventually(t, "limited fetch", func() bool { return len(f.gh.calls()) == 1 })
			eventually(t, "error on item", func() bool {
				return strings.Contains(f.items(p.Id)["feat"].GetError(), "rate limit")
			})
			// A refresh during the backoff does not reach GitHub.
			_ = f.svc.refresh(context.Background(), scope{})
			eventually(t, "fetch after reset", func() bool { return len(f.gh.calls()) >= 2 })
			calls := f.gh.calls()
			if gap := calls[1].at.Sub(calls[0].at); gap < 900*time.Millisecond {
				t.Fatalf("retried after %v, before the limit reset", gap)
			}
			eventually(t, "recovered", func() bool {
				it := f.items(p.Id)["feat"]
				return it.Error == "" && it.GetPullRequest().GetNumber() == 1
			})
		})
	}
}

func TestListWaitsForFirstFetch(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "tok-env")
	f := newFixture(t)
	p := f.addProject("https://github.com/acme/widgets")
	f.addWorktree(p, "feat")
	f.gh.setPRs("acme/widgets", newPR(9, "feat"))

	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	list := func() []*avenv1.WorktreePullRequest {
		r := c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ListPullRequests{ListPullRequests: &avenv1.ListPullRequestsRequest{ProjectId: p.Id}}})
		if r.GetError() != nil {
			t.Fatal(r.GetError())
		}
		return r.GetWorktreePullRequestList().GetItems()
	}
	items := list()
	if len(items) != 2 || items[0].GetPullRequest().GetNumber() != 9 {
		t.Fatalf("first list: %v", items)
	}
	// Later lists come from the cache.
	n := len(f.gh.calls())
	list()
	if len(f.gh.calls()) != n {
		t.Fatal("list went to the network")
	}
}

func TestListWaitIsBounded(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "tok-env")
	f := newFixture(t)
	p := f.addProject("https://github.com/acme/widgets")
	f.addWorktree(p, "feat")
	f.gh.setPRs("acme/widgets", newPR(9, "feat"))
	f.gh.delay = 500 * time.Millisecond
	f.svc.listWait = 50 * time.Millisecond

	start := time.Now()
	if items := f.svc.ListPullRequests(context.Background(), ""); len(items) != 0 {
		t.Fatalf("got %v before the fetch finished", items)
	}
	if d := time.Since(start); d > 400*time.Millisecond {
		t.Fatalf("list waited %v", d)
	}
	// The fetch carries on and fills the cache.
	eventually(t, "background fetch", func() bool { return len(f.items(p.Id)) == 2 })
}

func TestCreatePullRequest(t *testing.T) {
	fakeGh(t)
	f := newFixture(t)
	p := f.addProject("https://github.com/acme/widgets.git")
	// Pushes go to a local bare repo; the fetch URL stays on github.com.
	bare := filepath.Join(tempDir(t), "widgets.git")
	run(t, filepath.Dir(bare), "init", "-q", "--bare", bare)
	run(t, p.Path, "config", "url."+bare+".pushInsteadOf", "https://github.com/acme/widgets.git")
	wt := f.addWorktree(p, "feat")
	if err := os.WriteFile(filepath.Join(wt.Path, "f.txt"), []byte("x"), 0o644); err != nil {
		t.Fatal(err)
	}
	run(t, wt.Path, "add", ".")
	run(t, wt.Path, "commit", "-q", "-m", "Add f.txt")

	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	create := func(req *avenv1.CreatePullRequestRequest) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_CreatePullRequest{CreatePullRequest: req}})
	}

	r := create(&avenv1.CreatePullRequestRequest{WorktreeId: wt.Id, Body: "details", Draft: true})
	if r.GetError() != nil {
		t.Fatal(r.GetError())
	}
	pr := r.GetPullRequest()
	if pr.Number != 101 || pr.Title != "Add f.txt" || pr.BaseBranch != "main" || pr.HeadBranch != "feat" || !pr.IsDraft || pr.Author != "acme" ||
		pr.Mergeable != avenv1.Mergeable_MERGEABLE_MERGEABLE {
		t.Fatalf("created PR: %v", pr)
	}
	if got := run(t, bare, "rev-parse", "feat"); got != run(t, wt.Path, "rev-parse", "HEAD") {
		t.Fatalf("branch not pushed: %s", got)
	}
	if up := run(t, wt.Path, "rev-parse", "--abbrev-ref", "feat@{upstream}"); up != "origin/feat" {
		t.Fatalf("upstream %q", up)
	}
	body := f.gh.created[0]
	if body["head"] != "feat" || body["base"] != "main" || body["body"] != "details" || body["draft"] != true {
		t.Fatalf("request body %v", body)
	}
	if it := f.items(p.Id)["feat"]; it.GetPullRequest().GetNumber() != 101 {
		t.Fatalf("worktree not refreshed: %v", it)
	}

	// GitHub's error comes back with its status and message.
	f.gh.createErr = &APIError{Status: 422, Message: "A pull request already exists for acme:feat."}
	r = create(&avenv1.CreatePullRequestRequest{WorktreeId: wt.Id, Title: "again", Base: "dev"})
	if msg := r.GetError().GetMessage(); !strings.Contains(msg, "422") || !strings.Contains(msg, "already exists") {
		t.Fatalf("error: %v", r)
	}
	if f.gh.created[1]["base"] != "dev" {
		t.Fatalf("base not passed: %v", f.gh.created[1])
	}

	r = create(&avenv1.CreatePullRequestRequest{WorktreeId: "wt_nope", Title: "x"})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown worktree: %v", r)
	}
	main := f.items(p.Id)["main"]
	r = create(&avenv1.CreatePullRequestRequest{WorktreeId: main.WorktreeId, Title: "x"})
	if r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT {
		t.Fatalf("PR from base into itself: %v", r)
	}
}

func TestGetCheckLog(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "tok-env")
	f := newFixture(t)
	p := f.addProject("https://github.com/acme/widgets")
	wt := f.addWorktree(p, "feat")
	f.addWorktree(p, "green")
	f.gh.setPRs("acme/widgets",
		newPR(1, "feat").withChecks(
			checkRun("build", "COMPLETED", "SUCCESS", 10, "github-actions"),
			checkRun("test", "COMPLETED", "FAILURE", 11, "github-actions"),
			checkRun("external", "COMPLETED", "FAILURE", 12, "circleci"),
			statusContext("legacy", "ERROR"),
			checkRun("e2e", "IN_PROGRESS", "", 13, "github-actions"),
		),
		newPR(2, "green").withChecks(checkRun("build", "COMPLETED", "SUCCESS", 20, "github-actions")),
	)
	var big strings.Builder
	for i := 0; big.Len() < 200<<10; i++ {
		big.WriteString("line " + strconv.Itoa(i) + " ✓ some output\n")
	}
	f.gh.logs[11] = big.String()
	f.gh.logs[10] = "short log\n"

	srv := rpc.NewTestServer(t)
	f.svc.Register(srv)
	c := rpc.StartTest(t, srv)
	get := func(id, name string) *avenv1.ServerFrame {
		return c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetCheckLog{GetCheckLog: &avenv1.GetCheckLogRequest{WorktreeId: id, CheckName: name}}})
	}

	// First failed check: an Actions job, log fetched through the redirect.
	r := get(wt.Id, "")
	log := r.GetCheckLog()
	if log == nil || log.CheckName != "test" || log.Url != "https://ci.example/test" {
		t.Fatalf("log: %v", r)
	}
	if !strings.HasPrefix(log.Text, "[log truncated") || !strings.HasSuffix(big.String(), log.Text[strings.Index(log.Text, "\n")+1:]) {
		t.Fatalf("not the tail: %q", log.Text[:100])
	}
	if n := len(log.Text); n > logTail+100 || n < logTail-200 {
		t.Fatalf("tail is %d bytes", n)
	}
	if lines := strings.SplitN(log.Text, "\n", 3); !strings.HasPrefix(lines[1], "line ") {
		t.Fatalf("tail does not start at a line: %q", lines[1])
	}

	if r := get(wt.Id, "build"); r.GetCheckLog().GetText() != "short log\n" {
		t.Fatalf("named log: %v", r)
	}
	if l := get(wt.Id, "e2e").GetCheckLog(); l == nil || !strings.Contains(l.Text, "still in progress") {
		t.Fatalf("pending check: %v", l)
	}
	for _, name := range []string{"external", "legacy"} {
		r := get(wt.Id, name)
		if l := r.GetCheckLog(); l == nil || !strings.Contains(l.Text, "only available on its page") || !strings.Contains(l.Text, l.Url) || l.Url == "" {
			t.Fatalf("%s: %v", name, r)
		}
	}
	for _, tc := range []struct{ id, name string }{{wt.Id, "nope"}, {"wt_nope", ""}} {
		if r := get(tc.id, tc.name); r.GetError().GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
			t.Fatalf("%v: %v", tc, r)
		}
	}
	green := f.items(p.Id)["green"].WorktreeId
	if r := get(green, ""); !strings.Contains(r.GetError().GetMessage(), "no failed check") {
		t.Fatalf("green: %v", r)
	}
}

func TestTail(t *testing.T) {
	if got, _ := tail(strings.NewReader("a\nb\n"), 10); got != "a\nb\n" {
		t.Fatalf("short: %q", got)
	}
	got, _ := tail(strings.NewReader("first line\nsecond\nthird\n"), 12)
	if got != "[log truncated: last 0 KiB shown]\nthird\n" {
		t.Fatalf("cut: %q", got)
	}
}

func TestAPIErrorMessage(t *testing.T) {
	e := &APIError{Status: 422, Message: errorMessage([]byte(`{"message":"Validation Failed","errors":[{"resource":"PullRequest","code":"invalid","field":"base"}]}`))}
	if e.Error() != "GitHub API: 422 Unprocessable Entity: Validation Failed (base invalid)" {
		t.Fatal(e.Error())
	}
	xml := `<?xml version="1.0"?><Error><Code>BlobNotFound</Code><Message>The specified blob does not exist.
RequestId:1</Message></Error>`
	if m := errorMessage([]byte(xml)); m != "The specified blob does not exist." {
		t.Fatalf("xml message %q", m)
	}
	var rl *rateLimitError
	if !errors.As(error(&rateLimitError{}), &rl) {
		t.Fatal("rateLimitError")
	}
}

// startRun runs the poll loop until the test ends, with a 1h poll so only
// events cause fetches.
func (f *fixture) startRun() {
	f.svc.slow, f.svc.fast, f.svc.debounce = time.Hour, time.Hour, 10*time.Millisecond
	ctx, cancel := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { f.svc.Run(ctx); close(done) }()
	f.t.Cleanup(func() { cancel(); <-done })
}

func TestFetchOnProjectAdded(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "tok-env")
	f := newFixture(t)
	first := f.addProject("https://github.com/acme/widgets")
	f.addWorktree(first, "feat")
	f.gh.setPRs("acme/widgets", newPR(1, "feat"))
	f.gh.setPRs("acme/tools", newPR(5, "fix"))
	f.startRun()
	eventually(t, "initial poll", func() bool { return len(f.gh.calls()) == 1 })

	// A repo with a worktree made outside Aven: adding the project
	// publishes only project_upserted.
	repo := newRepo(t, "https://github.com/acme/tools")
	run(t, repo, "worktree", "add", "-q", "-b", "fix", filepath.Join(filepath.Dir(repo), "fix"))
	p, err := f.proj.AddProject(context.Background(), &avenv1.AddProjectRequest{Path: repo})
	if err != nil {
		t.Fatal(err)
	}
	eventually(t, "new project's PR", func() bool {
		return f.items(p.Id)["fix"].GetPullRequest().GetNumber() == 5
	})
	// Only the new project was fetched.
	calls := f.gh.calls()
	if len(calls) != 2 || calls[1].repo != "acme/tools" {
		t.Fatalf("calls: %+v", calls)
	}
	if f.items(first.Id)["feat"].GetPullRequest().GetNumber() != 1 {
		t.Fatal("first project's item lost")
	}
}

func TestRemovalDropsCache(t *testing.T) {
	t.Setenv("GITHUB_TOKEN", "tok-env")
	f := newFixture(t)
	p := f.addProject("https://github.com/acme/widgets")
	feat := f.addWorktree(p, "feat")
	f.addWorktree(p, "other")
	q := f.addProject("https://github.com/acme/tools")
	f.addWorktree(q, "fix")
	f.gh.setPRs("acme/widgets", newPR(1, "feat"))
	f.gh.setPRs("acme/tools", newPR(5, "fix"))
	f.startRun()
	count := func() int { return len(f.svc.ListPullRequests(context.Background(), "")) }
	eventually(t, "initial poll", func() bool { return count() == 5 })

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	evs := f.bus.Subscribe(ctx)

	if err := f.proj.RemoveWorktree(context.Background(), &avenv1.RemoveWorktreeRequest{WorktreeId: feat.Id, Force: true}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "worktree forgotten", func() bool { _, ok := f.items(p.Id)["feat"]; return !ok })
	if n := len(f.items(p.Id)); n != 2 {
		t.Fatalf("project %s has %d items, want main and other", p.Id, n)
	}

	if err := f.proj.RemoveProject(context.Background(), &avenv1.RemoveProjectRequest{ProjectId: q.Id}); err != nil {
		t.Fatal(err)
	}
	eventually(t, "project forgotten", func() bool { return len(f.items(q.Id)) == 0 })
	if n := count(); n != 2 {
		t.Fatalf("%d items left, want 2", n)
	}

	// Removals publish no pull_request_upserted.
	time.Sleep(50 * time.Millisecond)
	for {
		select {
		case e := <-evs:
			if it := e.GetPullRequestUpserted(); it != nil {
				t.Fatalf("published %v after a removal", it)
			}
			continue
		default:
		}
		break
	}
}

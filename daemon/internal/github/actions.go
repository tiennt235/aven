package github

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"google.golang.org/protobuf/proto"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"github.com/tiennt235/aven/daemon/internal/rpc"
)

// logTail is how much of a job log get_check_log returns.
const logTail = 64 << 10

// lookup finds a worktree and its project, or rpc.NotFound.
func (s *Service) lookup(ctx context.Context, worktreeID string) (*avenv1.Worktree, *avenv1.Project, error) {
	if worktreeID == "" {
		return nil, nil, rpc.InvalidArgument("worktree_id is required")
	}
	wts, err := s.wts.ListWorktrees(ctx, &avenv1.ListWorktreesRequest{})
	if err != nil {
		return nil, nil, err
	}
	wt := filterWorktree(wts, worktreeID)
	if wt == nil {
		return nil, nil, rpc.NotFound("worktree %q not found", worktreeID)
	}
	projects, err := s.wts.ListProjects(ctx)
	if err != nil {
		return nil, nil, err
	}
	for _, p := range projects {
		if p.Id == wt[0].ProjectId {
			return wt[0], p, nil
		}
	}
	return nil, nil, rpc.NotFound("project of worktree %q not found", worktreeID)
}

// githubRepo returns the worktree's origin "owner/name" or InvalidArgument.
func githubRepo(ctx context.Context, wt *avenv1.Worktree) (string, error) {
	repo := originRepo(ctx, wt.Path)
	if repo == "" {
		return "", rpc.InvalidArgument("the origin remote of %s is not a GitHub repository", wt.Path)
	}
	return repo, nil
}

// restPR is the part of a REST pull request we read.
type restPR struct {
	Number    int32     `json:"number"`
	Title     string    `json:"title"`
	HTMLURL   string    `json:"html_url"`
	State     string    `json:"state"`
	Draft     bool      `json:"draft"`
	UpdatedAt time.Time `json:"updated_at"`
	User      struct {
		Login string `json:"login"`
	} `json:"user"`
	Head struct {
		Ref string `json:"ref"`
	} `json:"head"`
	Base struct {
		Ref string `json:"ref"`
	} `json:"base"`
}

func (p *restPR) toProto() *avenv1.PullRequest {
	st := avenv1.PullRequestState_PULL_REQUEST_STATE_OPEN
	if p.State == "closed" {
		st = avenv1.PullRequestState_PULL_REQUEST_STATE_CLOSED
	}
	return &avenv1.PullRequest{
		Number:          p.Number,
		Title:           p.Title,
		Url:             p.HTMLURL,
		State:           st,
		IsDraft:         p.Draft,
		HeadBranch:      p.Head.Ref,
		BaseBranch:      p.Base.Ref,
		Author:          p.User.Login,
		ChecksState:     avenv1.ChecksState_CHECKS_STATE_NONE,
		ReviewDecision:  avenv1.ReviewDecision_REVIEW_DECISION_NONE,
		Mergeable:       avenv1.Mergeable_MERGEABLE_UNKNOWN,
		UpdatedAtUnixMs: p.UpdatedAt.UnixMilli(),
	}
}

// CreatePullRequest pushes the worktree branch with the user's own git
// credentials, opens a PR for it and refreshes the worktree.
func (s *Service) CreatePullRequest(ctx context.Context, req *avenv1.CreatePullRequestRequest) (*avenv1.PullRequest, error) {
	wt, p, err := s.lookup(ctx, req.GetWorktreeId())
	if err != nil {
		return nil, err
	}
	if wt.Branch == "" {
		return nil, rpc.InvalidArgument("worktree %s has a detached HEAD; check out a branch first", wt.Path)
	}
	repo, err := githubRepo(ctx, wt)
	if err != nil {
		return nil, err
	}
	base := req.GetBase()
	if base == "" {
		base = p.DefaultBaseBranch
	}
	if base == wt.Branch {
		return nil, rpc.InvalidArgument("cannot open a pull request from %s into itself", base)
	}
	title := strings.TrimSpace(req.GetTitle())
	if title == "" {
		// Default to the last commit's subject, like `gh pr create --fill`.
		title, _ = git(ctx, 10*time.Second, wt.Path, "log", "-1", "--format=%s")
		if title == "" {
			return nil, rpc.InvalidArgument("title is required")
		}
	}

	if _, err := git(ctx, 2*time.Minute, wt.Path, "push", "-u", "origin", wt.Branch); err != nil {
		return nil, err
	}
	owner, _, _ := strings.Cut(repo, "/")
	token, err := newResolver().token(ctx, owner)
	if err != nil {
		return nil, err
	}
	var created restPR
	err = s.api.rest(ctx, token, http.MethodPost, "/repos/"+repo+"/pulls", map[string]any{
		"title": title,
		"body":  req.GetBody(),
		"head":  wt.Branch,
		"base":  base,
		"draft": req.GetDraft(),
	}, &created)
	if err != nil {
		return nil, err
	}

	// Fill checks, reviews and mergeability from a fresh fetch when it works.
	_ = s.refresh(ctx, scope{worktreeID: wt.Id})
	if e := s.cached(wt.Id); e != nil && e.item.GetPullRequest().GetNumber() == created.Number {
		return proto.Clone(e.item.PullRequest).(*avenv1.PullRequest), nil
	}
	return created.toProto(), nil
}

// GetCheckLog returns the log tail of a check of the worktree's PR: the
// named one, or the first failed one.
func (s *Service) GetCheckLog(ctx context.Context, req *avenv1.GetCheckLogRequest) (*avenv1.CheckLog, error) {
	wt, _, err := s.lookup(ctx, req.GetWorktreeId())
	if err != nil {
		return nil, err
	}
	// Fresh checks if GitHub answers; the cache otherwise.
	_ = s.refresh(ctx, scope{worktreeID: wt.Id})
	e := s.cached(wt.Id)
	if e == nil || e.item.PullRequest == nil {
		if e != nil && e.item.Error != "" {
			return nil, rpc.Errorf(avenv1.ErrorCode_ERROR_CODE_INTERNAL, "%s", e.item.Error)
		}
		return nil, rpc.NotFound("branch %q has no pull request", wt.Branch)
	}
	c, err := pickCheck(e.checks, req.GetCheckName())
	if err != nil {
		return nil, err
	}
	out := &avenv1.CheckLog{CheckName: c.run.Name, Url: c.run.Url}
	if c.outcome == pending {
		out.Text = fmt.Sprintf("%q is still %s; its log is available once it finishes: %s\n", c.run.Name, strings.ReplaceAll(c.run.State, "_", " "), c.run.Url)
		return out, nil
	}
	if c.actionsJob == 0 {
		out.Text = fmt.Sprintf("%q is not a GitHub Actions job, so its log is only available on its page: %s\n", c.run.Name, c.run.Url)
		return out, nil
	}
	repo := e.item.Repo
	owner, _, _ := strings.Cut(repo, "/")
	token, err := newResolver().token(ctx, owner)
	if err != nil {
		return nil, err
	}
	// GitHub answers with a redirect to a signed download URL; net/http
	// follows it and drops the Authorization header for the other host.
	resp, err := s.api.do(ctx, token, http.MethodGet, fmt.Sprintf("/repos/%s/actions/jobs/%d/logs", repo, c.actionsJob), nil)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	text, err := tail(resp.Body, logTail)
	if err != nil {
		return nil, fmt.Errorf("reading log of %q: %w", c.run.Name, err)
	}
	out.Text = text
	return out, nil
}

func pickCheck(checks []check, name string) (*check, error) {
	for i := range checks {
		c := &checks[i]
		if (name != "" && c.run.Name == name) || (name == "" && c.outcome == failed) {
			return c, nil
		}
	}
	if name != "" {
		return nil, rpc.NotFound("no check named %q on the pull request", name)
	}
	return nil, rpc.NotFound("no failed check on the pull request")
}

// tail reads r and returns its last n bytes, starting at a line boundary
// when it had to cut, with a note saying so.
func tail(r io.Reader, n int) (string, error) {
	buf := make([]byte, 0, 2*n)
	chunk := make([]byte, 32<<10)
	cut := false
	for {
		k, err := r.Read(chunk)
		buf = append(buf, chunk[:k]...)
		if len(buf) > 2*n {
			buf = append(buf[:0], buf[len(buf)-n:]...)
			cut = true
		}
		if err == io.EOF {
			break
		}
		if err != nil {
			return "", err
		}
	}
	if len(buf) > n {
		buf, cut = buf[len(buf)-n:], true
	}
	if cut {
		if i := strings.IndexByte(string(buf), '\n'); i >= 0 && i < len(buf)-1 {
			buf = buf[i+1:]
		}
		// Drop a split UTF-8 sequence at the start.
		for len(buf) > 0 && !utf8.RuneStart(buf[0]) {
			buf = buf[1:]
		}
		return fmt.Sprintf("[log truncated: last %d KiB shown]\n", n>>10) + string(buf), nil
	}
	return string(buf), nil
}

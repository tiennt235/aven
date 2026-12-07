package github

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// branchesPerQuery caps aliases in one GraphQL query to stay well under
// GitHub's node limits (each branch asks for up to 10 PRs × 100 checks).
const branchesPerQuery = 20

// prFields is the PullRequest selection shared by every alias.
const prFields = `
fragment pr on PullRequest {
  number title url state isDraft headRefName baseRefName updatedAt
  author { login }
  reviewDecision mergeable
  headRepository { nameWithOwner }
  reviewThreads(first: 100) { nodes { isResolved } }
  commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion detailsUrl databaseId checkSuite { app { slug } } }
    ... on StatusContext { context state targetUrl }
  } } } } } }
}`

// buildQuery returns one query asking for the PRs of every branch, each
// under alias b<i> with variable $b<i>.
func buildQuery(n int) string {
	var b strings.Builder
	b.WriteString("query($owner: String!, $name: String!")
	for i := range n {
		fmt.Fprintf(&b, ", $b%d: String!", i)
	}
	b.WriteString(") {\n  repository(owner: $owner, name: $name) {\n")
	for i := range n {
		fmt.Fprintf(&b, "    b%d: pullRequests(headRefName: $b%d, first: 10, orderBy: {field: UPDATED_AT, direction: DESC}) { nodes { ...pr } }\n", i, i)
	}
	b.WriteString("  }\n}\n")
	b.WriteString(prFields)
	return b.String()
}

type gqlPR struct {
	Number         int32                   `json:"number"`
	Title          string                  `json:"title"`
	URL            string                  `json:"url"`
	State          string                  `json:"state"`
	IsDraft        bool                    `json:"isDraft"`
	HeadRefName    string                  `json:"headRefName"`
	BaseRefName    string                  `json:"baseRefName"`
	UpdatedAt      time.Time               `json:"updatedAt"`
	Author         *struct{ Login string } `json:"author"`
	ReviewDecision string                  `json:"reviewDecision"`
	Mergeable      string                  `json:"mergeable"`
	HeadRepository *struct {
		NameWithOwner string `json:"nameWithOwner"`
	} `json:"headRepository"`
	ReviewThreads struct {
		Nodes []struct {
			IsResolved bool `json:"isResolved"`
		} `json:"nodes"`
	} `json:"reviewThreads"`
	Commits struct {
		Nodes []struct {
			Commit struct {
				StatusCheckRollup *struct {
					Contexts struct {
						Nodes []gqlContext `json:"nodes"`
					} `json:"contexts"`
				} `json:"statusCheckRollup"`
			} `json:"commit"`
		} `json:"nodes"`
	} `json:"commits"`
}

// gqlContext is a CheckRun or a StatusContext.
type gqlContext struct {
	Typename string `json:"__typename"`
	// CheckRun
	Name       string `json:"name"`
	Status     string `json:"status"`
	Conclusion string `json:"conclusion"`
	DetailsURL string `json:"detailsUrl"`
	DatabaseID int64  `json:"databaseId"`
	CheckSuite *struct {
		App *struct {
			Slug string `json:"slug"`
		} `json:"app"`
	} `json:"checkSuite"`
	// StatusContext
	Context   string `json:"context"`
	State     string `json:"state"`
	TargetURL string `json:"targetUrl"`
}

// check is one check of a PR head, with what get_check_log needs.
type check struct {
	run     *avenv1.CheckRun
	outcome outcome
	// actionsJob is the GitHub Actions job id (0 for other apps / statuses).
	actionsJob int64
}

type outcome int

const (
	passed outcome = iota
	pending
	failed
)

func toCheck(c gqlContext) check {
	if c.Typename == "StatusContext" {
		st := strings.ToLower(c.State)
		o := passed
		switch st {
		case "pending", "expected":
			o = pending
		case "failure", "error":
			o = failed
		}
		return check{run: &avenv1.CheckRun{Name: c.Context, State: st, Url: c.TargetURL}, outcome: o}
	}
	ch := check{run: &avenv1.CheckRun{Name: c.Name, Url: c.DetailsURL}}
	if c.CheckSuite != nil && c.CheckSuite.App != nil && c.CheckSuite.App.Slug == "github-actions" {
		ch.actionsJob = c.DatabaseID
	}
	if c.Status != "COMPLETED" {
		ch.run.State, ch.outcome = strings.ToLower(c.Status), pending
		return ch
	}
	ch.run.State = strings.ToLower(c.Conclusion)
	switch c.Conclusion {
	case "SUCCESS", "NEUTRAL", "SKIPPED":
		ch.outcome = passed
	default: // FAILURE, TIMED_OUT, CANCELLED, ACTION_REQUIRED, STARTUP_FAILURE, STALE
		ch.outcome = failed
	}
	return ch
}

// toPullRequest maps a GraphQL PR to the wire message and its checks.
func toPullRequest(p *gqlPR) (*avenv1.PullRequest, []check) {
	pr := &avenv1.PullRequest{
		Number:          p.Number,
		Title:           p.Title,
		Url:             p.URL,
		IsDraft:         p.IsDraft,
		HeadBranch:      p.HeadRefName,
		BaseBranch:      p.BaseRefName,
		UpdatedAtUnixMs: p.UpdatedAt.UnixMilli(),
	}
	if p.Author != nil {
		pr.Author = p.Author.Login
	}
	switch p.State {
	case "OPEN":
		pr.State = avenv1.PullRequestState_PULL_REQUEST_STATE_OPEN
	case "MERGED":
		pr.State = avenv1.PullRequestState_PULL_REQUEST_STATE_MERGED
	case "CLOSED":
		pr.State = avenv1.PullRequestState_PULL_REQUEST_STATE_CLOSED
	}
	switch p.ReviewDecision {
	case "APPROVED":
		pr.ReviewDecision = avenv1.ReviewDecision_REVIEW_DECISION_APPROVED
	case "CHANGES_REQUESTED":
		pr.ReviewDecision = avenv1.ReviewDecision_REVIEW_DECISION_CHANGES_REQUESTED
	case "REVIEW_REQUIRED":
		pr.ReviewDecision = avenv1.ReviewDecision_REVIEW_DECISION_REVIEW_REQUIRED
	default:
		pr.ReviewDecision = avenv1.ReviewDecision_REVIEW_DECISION_NONE
	}
	switch p.Mergeable {
	case "MERGEABLE":
		pr.Mergeable = avenv1.Mergeable_MERGEABLE_MERGEABLE
	case "CONFLICTING":
		pr.Mergeable = avenv1.Mergeable_MERGEABLE_CONFLICTING
	default:
		pr.Mergeable = avenv1.Mergeable_MERGEABLE_UNKNOWN
	}
	for _, t := range p.ReviewThreads.Nodes {
		if !t.IsResolved {
			pr.UnresolvedThreads++
		}
	}

	var checks []check
	if n := p.Commits.Nodes; len(n) > 0 && n[0].Commit.StatusCheckRollup != nil {
		for _, c := range n[0].Commit.StatusCheckRollup.Contexts.Nodes {
			checks = append(checks, toCheck(c))
		}
	}
	for _, c := range checks {
		pr.ChecksTotal++
		switch c.outcome {
		case passed:
			pr.ChecksPassed++
		case pending:
			pr.ChecksPending++
			pr.UnfinishedOrFailedChecks = append(pr.UnfinishedOrFailedChecks, c.run)
		case failed:
			pr.ChecksFailed++
			pr.UnfinishedOrFailedChecks = append(pr.UnfinishedOrFailedChecks, c.run)
		}
	}
	switch {
	case pr.ChecksTotal == 0:
		pr.ChecksState = avenv1.ChecksState_CHECKS_STATE_NONE
	case pr.ChecksFailed > 0:
		pr.ChecksState = avenv1.ChecksState_CHECKS_STATE_FAILURE
	case pr.ChecksPending > 0:
		pr.ChecksState = avenv1.ChecksState_CHECKS_STATE_PENDING
	default:
		pr.ChecksState = avenv1.ChecksState_CHECKS_STATE_SUCCESS
	}
	return pr, checks
}

// pickPR chooses the PR to show for a branch: open before merged/closed,
// then PRs from the repo itself before forks with the same branch name,
// then the most recently updated.
func pickPR(repo string, prs []gqlPR) *gqlPR {
	if len(prs) == 0 {
		return nil
	}
	rank := func(p *gqlPR) int {
		r := 0
		if p.State != "OPEN" {
			r += 2
		}
		if p.HeadRepository == nil || !strings.EqualFold(p.HeadRepository.NameWithOwner, repo) {
			r++
		}
		return r
	}
	sort.SliceStable(prs, func(i, j int) bool {
		ri, rj := rank(&prs[i]), rank(&prs[j])
		if ri != rj {
			return ri < rj
		}
		return prs[i].UpdatedAt.After(prs[j].UpdatedAt)
	})
	return &prs[0]
}

// prResult is the fetched state of one branch: nil pr means no PR.
type prResult struct {
	pr     *avenv1.PullRequest
	checks []check
}

// fetchRepo returns the PR of each branch of repo ("owner/name"), in
// batched GraphQL queries.
func (c *client) fetchRepo(ctx context.Context, token, repo string, branches []string) (map[string]prResult, error) {
	owner, name, _ := strings.Cut(repo, "/")
	out := map[string]prResult{}
	for start := 0; start < len(branches); start += branchesPerQuery {
		chunk := branches[start:min(start+branchesPerQuery, len(branches))]
		vars := map[string]any{"owner": owner, "name": name}
		for i, b := range chunk {
			vars[fmt.Sprintf("b%d", i)] = b
		}
		var data struct {
			Repository map[string]*struct {
				Nodes []gqlPR `json:"nodes"`
			} `json:"repository"`
		}
		if err := c.graphql(ctx, token, buildQuery(len(chunk)), vars, &data); err != nil {
			return nil, err
		}
		if data.Repository == nil {
			return nil, &APIError{Message: "repository " + repo + " not found"}
		}
		for i, b := range chunk {
			var res prResult
			if conn := data.Repository[fmt.Sprintf("b%d", i)]; conn != nil {
				if p := pickPR(repo, conn.Nodes); p != nil {
					res.pr, res.checks = toPullRequest(p)
				}
			}
			out[b] = res
		}
	}
	return out, nil
}

package knowledge

import (
	"fmt"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func TestParseMetaLinks(t *testing.T) {
	md := "---\ntitle: Retry budgets\naliases: [Retry budget, RB]\nsource: claude-code | terminal\nproject: aven\nkind: decision\ntags: [sre]\n---\n" +
		"# Retry budgets [[In heading]]\n" +
		"See [[Backoff]], [[Jitter|random delay]] and [[Circuit breaker#Half open]].\n" +
		"Embed ![[Diagram]] and ![[chart.png]]; same-note [[#Local heading]]; block [[Note^abc]] [[Other#^blk]].\n" +
		"| table | [[Piped\\|alias]] |\n" +
		"Inline `[[Not a link]]` and ``[[Also not]]`` skipped.\n" +
		"```md\n[[Fenced]]\n```\n" +
		"~~~\n[[Tilde fenced]]\n~~~\n" +
		"[[ spaced ]] [[Backoff]] [[]] [x](y.md)\n"
	m := parseMeta(md)
	if m.title != "Retry budgets" || m.source != "claude-code | terminal" || m.project != "aven" || m.kind != "decision" {
		t.Fatalf("meta: %+v", m)
	}
	if got := strings.Join(m.aliases, ","); got != "Retry budget,RB" {
		t.Fatalf("aliases: %q", got)
	}
	want := "In heading,Backoff,Jitter,Circuit breaker,Diagram,chart.png,Note^abc,Other,Piped,spaced,Backoff"
	if got := strings.Join(m.links, ","); got != want {
		t.Fatalf("links:\n%s\nwant:\n%s", got, want)
	}
	// parseNote is unchanged for the index: tags outside code, title.
	if title, tags := parseNote(md); title != "Retry budgets" || strings.Join(tags, ",") != "sre" {
		t.Fatalf("parseNote: %q %v", title, tags)
	}
}

func TestVaultGraph(t *testing.T) {
	root := tempDir(t)
	write(t, filepath.Join(root, "Inbox/Retry budgets.md"), "---\ntitle: Retry budgets\nsource: claude-code\nproject: aven\nkind: decision\ntags: [sre]\n---\n"+
		"Uses [[Backoff]] (by name), [[jitter|random]] (case), [[Circuit Breakers]] (alias), [[The Timeout Note]] (title),\n"+
		"[[Topics/Backoff.md]] (path, dup), [[../Topics/Jitter]] (relative), ![[Diagram.png]] (attachment), [[Missing idea]], [[missing IDEA#h]],\n"+
		"[[Retry budgets]] (self), [[Dup]] (same folder wins), `[[Backoff in code]]`.\n")
	write(t, filepath.Join(root, "Inbox/Dup.md"), "near\n")
	write(t, filepath.Join(root, "Archive/Old/Dup.md"), "far, links [[Folder/Dup]] by path suffix and [[Retry budgets#Why]]\n")
	write(t, filepath.Join(root, "Folder/Dup.md"), "[[Dup]] picks the shortest path outside its folder? no: its own folder\n")
	write(t, filepath.Join(root, "Topics/Backoff.md"), "# Backoff\n")
	write(t, filepath.Join(root, "Topics/Jitter.md"), "# Jitter\n")
	write(t, filepath.Join(root, "Topics/Breaker.md"), "---\naliases:\n  - Circuit breakers\n---\n# Breaker\n")
	write(t, filepath.Join(root, "Topics/timeouts.md"), "---\ntitle: The timeout note\n---\n")
	write(t, filepath.Join(root, ".obsidian/hidden.md"), "[[Backoff]]")

	notes, err := vaultGraph(root)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, n := range notes {
		got = append(got, fmt.Sprintf("%s | %s | %s | %s | %s/%s/%s", n.Path, n.Title, strings.Join(n.Links, ","), strings.Join(n.UnresolvedLinks, ","), n.Source, n.Project, n.Kind))
	}
	want := []string{
		"Archive/Old/Dup.md | Dup | Folder/Dup.md,Inbox/Retry budgets.md |  | //",
		"Folder/Dup.md | Dup |  |  | //",
		"Inbox/Dup.md | Dup |  |  | //",
		"Inbox/Retry budgets.md | Retry budgets | Topics/Backoff.md,Topics/Jitter.md,Topics/Breaker.md,Topics/timeouts.md,Inbox/Dup.md | Missing idea | claude-code/aven/decision",
		"Topics/Backoff.md | Backoff |  |  | //",
		"Topics/Breaker.md | Breaker |  |  | //",
		"Topics/Jitter.md | Jitter |  |  | //",
		"Topics/timeouts.md | The timeout note |  |  | //",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("graph:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func TestClosestPrefersFolderThenShortest(t *testing.T) {
	cands := []string{"Archive/Old/Dup.md", "B/Dup.md", "A/Dup.md"}
	for from, want := range map[string]string{
		"Archive/Old/x.md": "Archive/Old/Dup.md",
		"Elsewhere/x.md":   "A/Dup.md",
		"B/x.md":           "B/Dup.md",
	} {
		if got, _ := closest(cands, from); got != want {
			t.Errorf("closest from %s = %s, want %s", from, got, want)
		}
	}
}

func TestGetVaultGraph(t *testing.T) {
	f := newFixture(t, "")
	dir := filepath.Join(tempDir(t), "Brain")
	write(t, filepath.Join(dir, "A.md"), "---\nproject: aven\n---\n# A\nLinks [[B]] and [[Nowhere]].\n")
	write(t, filepath.Join(dir, "Topics/B.md"), "# B\nBack to [[A|the first]].\n")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: dir}})

	g := f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetVaultGraph{GetVaultGraph: &avenv1.GetVaultGraphRequest{VaultId: v.Id}}}).GetVaultGraph()
	if len(g.GetNotes()) != 2 {
		t.Fatalf("graph: %v", g)
	}
	a, b := g.Notes[0], g.Notes[1]
	if a.Path != "A.md" || a.Project != "aven" || strings.Join(a.Links, ",") != "Topics/B.md" || strings.Join(a.UnresolvedLinks, ",") != "Nowhere" {
		t.Fatalf("A: %v", a)
	}
	if b.Path != "Topics/B.md" || b.Title != "B" || strings.Join(b.Links, ",") != "A.md" || len(b.UnresolvedLinks) != 0 {
		t.Fatalf("B: %v", b)
	}

	for _, tc := range []struct {
		id   string
		code avenv1.ErrorCode
	}{{"", avenv1.ErrorCode_ERROR_CODE_INVALID_ARGUMENT}, {"vlt_nope", avenv1.ErrorCode_ERROR_CODE_NOT_FOUND}} {
		r := f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_GetVaultGraph{GetVaultGraph: &avenv1.GetVaultGraphRequest{VaultId: tc.id}}})
		if r.GetError().GetCode() != tc.code {
			t.Fatalf("vault %q: %v", tc.id, r)
		}
	}
}

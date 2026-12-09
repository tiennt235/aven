package knowledge

import (
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// lintVault is a small vault: a note whose title differs from its file
// name and has an alias, a plain note, two notes sharing a file name, and
// an image.
func lintVault(t *testing.T) string {
	t.Helper()
	dir := filepath.Join(tempDir(t), "vault")
	write(t, filepath.Join(dir, "Topics/retry-budgets.md"), "---\ntitle: Retry budgets\naliases: [Retry budget, RB]\n---\n# Retry budgets\n")
	write(t, filepath.Join(dir, "Topics/Backoff.md"), "# Backoff\n")
	write(t, filepath.Join(dir, "A/Index.md"), "# A index\n")
	write(t, filepath.Join(dir, "B/Index.md"), "# B index\n")
	write(t, filepath.Join(dir, "assets/diagram.png"), "png")
	write(t, filepath.Join(dir, ".obsidian/app.json"), "{}")
	return dir
}

const goodFM = "---\ntitle: Budgeted retries\ntags: [reliability, lang/go]\nsource: claude-code\nproject: aven\nkind: decision\nreason: keeps outages small\ncreated: 2026-12-07\n---\n"

func lintOne(t *testing.T, dir string, notes ...*avenv1.DraftNote) []*avenv1.DraftNote {
	t.Helper()
	if err := lintDraft(dir, "Inbox", notes); err != nil {
		t.Fatal(err)
	}
	return notes
}

func codes(l []*avenv1.LintIssue) string {
	var out []string
	for _, x := range l {
		s := x.Code
		if x.Fixable {
			s += "*"
		}
		out = append(out, s)
	}
	return strings.Join(out, ",")
}

func TestLintClean(t *testing.T) {
	dir := lintVault(t)
	md := goodFM + "Cap retries at 10%. See [[retry-budgets]], [[Backoff#Jitter]], [[Topics/Backoff|backoff]] and [[#Details]].\n\n" +
		"> [!warning] Retry storms\n> Unbounded retries amplify outages.\n\n" +
		"![[diagram.png|300]]\n\n| a | b |\n|---|---|\n| [[Backoff\\|b]] | x |\n\n```go\n// [[Not a link]] in code\n```\n`[[inline code]]` and [[Other draft]].\n\n## Details\nText.\n"
	notes := lintOne(t, dir,
		&avenv1.DraftNote{Path: "", Markdown: md},
		&avenv1.DraftNote{Path: "Inbox/Other draft.md", Markdown: strings.Replace(goodFM, "Budgeted retries", "Other draft", 1) + "Body.\n"},
	)
	for _, n := range notes {
		if len(n.Lint) != 0 || n.FixedMarkdown != "" {
			t.Errorf("%s: unexpected lint %v (fixed %q)", n.Path, n.Lint, n.FixedMarkdown)
		}
	}
}

func TestLintFrontmatter(t *testing.T) {
	dir := lintVault(t)
	cases := []struct {
		name, md, codes string
		fixed           string // substring of fixed_markdown; "" when no fix
	}{
		{"no frontmatter", "# Title\nBody.\n", "frontmatter", ""},
		{"bad yaml", "---\ntitle: [unclosed\n---\nBody\n", "frontmatter", ""},
		{"missing keys", "---\ntitle: X\ntags: [a]\n---\nBody\n", "property", ""},
		{"tags as string", strings.Replace(goodFM, "tags: [reliability, lang/go]", "tags: reliability, go", 1), "property*", "tags: [reliability, go]"},
		{"tag with # and spaces", strings.Replace(goodFM, "tags: [reliability, lang/go]", "tags:\n  - \"#reliability\"\n  - error budgets", 1), "tag*,tag*", "  - reliability\n  - error-budgets"},
		{"numeric tag", strings.Replace(goodFM, "tags: [reliability, lang/go]", "tags: [\"1984\"]", 1), "tag", ""},
		{"bad tag chars", strings.Replace(goodFM, "tags: [reliability, lang/go]", "tags: [c++]", 1), "tag", ""},
		{"aliases as string", strings.Replace(goodFM, "kind:", "aliases: Retry cap\nkind:", 1), "property*", "aliases: [Retry cap]"},
		{"date time", strings.Replace(goodFM, "created: 2026-12-07", "created: 2026-12-07T10:30:00Z", 1), "property*", "created: 2026-12-07\n"},
		{"bad date", strings.Replace(goodFM, "created: 2026-12-07", "created: last week", 1), "property", ""},
		{"nested", strings.Replace(goodFM, "kind:", "meta:\n  owner: me\nkind:", 1), "property", ""},
		{"unknown kind", strings.Replace(goodFM, "kind: decision", "kind: idea", 1), "property", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			n := lintOne(t, dir, &avenv1.DraftNote{Path: "Inbox/X.md", Markdown: c.md})[0]
			if got := codes(n.Lint); got != c.codes {
				t.Fatalf("codes %q, want %q: %v", got, c.codes, n.Lint)
			}
			if c.fixed == "" {
				if n.FixedMarkdown != "" {
					t.Fatalf("unexpected fix:\n%s", n.FixedMarkdown)
				}
				return
			}
			if !strings.Contains(n.FixedMarkdown, c.fixed) {
				t.Fatalf("fix lacks %q:\n%s", c.fixed, n.FixedMarkdown)
			}
			// A fixed note lints clean.
			again := lintOne(t, dir, &avenv1.DraftNote{Path: "Inbox/X.md", Markdown: n.FixedMarkdown})[0]
			if len(again.Lint) != 0 {
				t.Fatalf("fixed note still has %v:\n%s", again.Lint, n.FixedMarkdown)
			}
		})
	}
}

func TestLintAppendSkipsFrontmatter(t *testing.T) {
	dir := lintVault(t)
	n := lintOne(t, dir, &avenv1.DraftNote{Path: "Topics/Backoff.md", Markdown: "Add jitter. See [[retry-budgets]].", AppendToExisting: true})[0]
	if len(n.Lint) != 0 {
		t.Fatalf("append section: %v", n.Lint)
	}
}

func TestLintLinks(t *testing.T) {
	dir := lintVault(t)
	cases := []struct {
		name, line, codes, fixed string
	}{
		{"title link", "See [[Retry budgets]].", "link*", "See [[retry-budgets|Retry budgets]]."},
		{"alias link keeps heading and text", "See [[RB#Why|the budget]].", "link*", "See [[retry-budgets#Why|the budget]]."},
		{"alias in table", "| [[Retry budget\\|rb]] | x |", "link*", "| [[retry-budgets\\|rb]] | x |"},
		{"unknown link", "See [[Circuit breakers]] and [[Nope|this]].", "link*,link*", "See Circuit breakers and this."},
		{"ambiguous name uses path", "See [[A index]].", "link*", "See [[A/Index|A index]]."},
		{"markdown link to note", "See [backoff](../Topics/Backoff.md#Jitter).", "link*", "See [[Backoff#Jitter|backoff]]."},
		{"external link stays", "See [docs](https://example.com/a.md).", "", ""},
		{"missing image", "![[missing.png]]", "embed", ""},
		{"missing note embed", "![[Nowhere]]", "embed", ""},
		{"note embed by title", "![[Retry budgets]]", "embed*", "![[retry-budgets|Retry budgets]]"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			n := lintOne(t, dir, &avenv1.DraftNote{Path: "Inbox/X.md", Markdown: goodFM + c.line + "\n"})[0]
			if got := codes(n.Lint); got != c.codes {
				t.Fatalf("codes %q, want %q: %v", got, c.codes, n.Lint)
			}
			if c.fixed == "" {
				if n.FixedMarkdown != "" {
					t.Fatalf("unexpected fix: %q", n.FixedMarkdown)
				}
				return
			}
			if want := goodFM + c.fixed + "\n"; n.FixedMarkdown != want {
				t.Fatalf("fixed:\n%q\nwant\n%q", n.FixedMarkdown, want)
			}
		})
	}
}

func TestLintCallouts(t *testing.T) {
	dir := lintVault(t)
	cases := []struct {
		name, body, codes, fixed string
	}{
		{"fine", "> [!tip]- Folded\n> body", "", ""},
		{"nested", "> [!question] Outer\n> > [!note] Inner\n> > x", "", ""},
		{"no quote marker", "[!warning] Watch out\nbody", "callout*", "> [!warning] Watch out\nbody"},
		{"spaces in type", "> [! warning ] Careful\n> x", "callout*", "> [!warning] Careful\n> x"},
		{"custom type", "> [!decision] Picked Go\n> x", "callout", ""},
		{"not a word", "> [!12] x", "callout", ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			n := lintOne(t, dir, &avenv1.DraftNote{Path: "Inbox/X.md", Markdown: goodFM + c.body + "\n"})[0]
			if got := codes(n.Lint); got != c.codes {
				t.Fatalf("codes %q, want %q: %v", got, c.codes, n.Lint)
			}
			if c.fixed != "" && n.FixedMarkdown != goodFM+c.fixed+"\n" {
				t.Fatalf("fixed: %q", n.FixedMarkdown)
			}
			if n.Lint != nil && n.Lint[0].Line != 10 {
				t.Errorf("line %d, want 10", n.Lint[0].Line)
			}
		})
	}
}

// TestLintNotesCall runs lint_notes over the RPC server.
func TestLintNotesCall(t *testing.T) {
	f := newFixture(t, "")
	dir := lintVault(t)
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: dir}})
	r := f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_LintNotes{LintNotes: &avenv1.LintNotesRequest{
		VaultId: v.Id,
		Notes: []*avenv1.DraftNote{
			{Path: "Inbox/A.md", Markdown: goodFM + "See [[Retry budgets]] and [[B]].\n"},
			{Path: "Inbox/B.md", Markdown: goodFM + "Fine.\n"},
		},
	}}}).GetLintNotesResult()
	if len(r.Notes) != 2 || codes(r.Notes[0].Lint) != "link*" || len(r.Notes[1].Lint) != 0 {
		t.Fatalf("lint: %v", r.Notes)
	}
	if !strings.Contains(r.Notes[0].FixedMarkdown, "[[retry-budgets|Retry budgets]] and [[B]]") {
		t.Fatalf("fixed: %s", r.Notes[0].FixedMarkdown)
	}
	if e := f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_LintNotes{LintNotes: &avenv1.LintNotesRequest{VaultId: "vlt_nope"}}}).GetError(); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_NOT_FOUND {
		t.Fatalf("unknown vault: %v", e)
	}
}

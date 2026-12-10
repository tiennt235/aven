package knowledge

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// fm is draft frontmatter with the keys distill asks for.
func fm(title string, extra ...string) string {
	return "---\ntitle: " + title + "\ntags: [markets]\nsource: import\nproject: \"\"\nkind: pattern\nreason: worth keeping\ncreated: 2026-12-10\n" + strings.Join(extra, "") + "---\n"
}

func TestPromptRequiresRelated(t *testing.T) {
	p := buildPrompt(promptInput{today: "2026-12-10", origins: []string{"import"}})
	for _, s := range []string{
		`Every note ends with a "## Related" section`,
		"for each other note of this draft it relates to and for each related note in the vault index",
		"Leave the section out only when nothing relates",
		`instead of writing "see X"`,
		"Never invent links",
		"Notes in this draft link each other by the file name",
	} {
		if !strings.Contains(p, s) {
			t.Errorf("prompt lacks %q", s)
		}
	}
	if strings.Contains(p, "may link") {
		t.Error("prompt still says notes may link each other")
	}
}

func TestLintLinksPlainMentions(t *testing.T) {
	dir := filepath.Join(tempDir(t), "vault")
	write(t, filepath.Join(dir, "Topics/Order flow.md"), "---\ntitle: Order flow\naliases: [Tape reading]\n---\n")
	write(t, filepath.Join(dir, "Topics/Spring.md"), "# Spring\n")
	write(t, filepath.Join(dir, "Inbox/README.md"), "# Inbox\n")
	write(t, filepath.Join(dir, "Sources/2026-12-01 Some article.md"), "---\ntitle: Some article\n---\n")
	md := fm("Accumulation ranges", "related_note: Volume profile basics\n") +
		"# Accumulation ranges\n\n" +
		"A range forms before markup. Related technique: volume profile basics, and again Volume Profile Basics.\n" +
		"Already linked: [[Order flow]]; plain order flow and tape reading stay as they are.\n" +
		"`volume profile basics` in code, [volume profile basics](https://example.com) in a link, https://example.com/Volume-Profile-Basics.\n" +
		"In spring prices rise; the Spring test comes later. Some article said so. The inbox fills.\n" +
		"```\nVolume profile basics in a fence\n```\n" +
		"## Volume profile basics as a heading\n" +
		"| col | Volume profile basics |\n"
	notes := lintOne(t, dir,
		&avenv1.DraftNote{Path: "Inbox/Accumulation ranges.md", Markdown: md},
		&avenv1.DraftNote{Path: "Inbox/Volume profile basics.md", Markdown: fm("Volume profile basics") + "Body.\n"},
	)
	n := notes[0]
	var msgs []string
	for _, x := range n.Lint {
		msgs = append(msgs, fmt.Sprintf("L%d %s %v %s", x.Line, x.Code, x.Fixable, x.Message))
	}
	want := []string{
		`L13 mention true Link "Volume profile basics": the text names it without a link (fix: [[Volume profile basics|volume profile basics]]).`,
		`L16 mention true Link "Spring": the text names it without a link (fix: [[Spring]]).`,
	}
	if strings.Join(msgs, "\n") != strings.Join(want, "\n") {
		t.Fatalf("lint:\n%s\nwant:\n%s", strings.Join(msgs, "\n"), strings.Join(want, "\n"))
	}
	fixed := n.FixedMarkdown
	for _, s := range []string{
		"Related technique: [[Volume profile basics|volume profile basics]], and again Volume Profile Basics.",
		"In spring prices rise; the [[Spring]] test comes later. Some article said so. The inbox fills.",
		"related_note: Volume profile basics\n", // frontmatter untouched
		"`volume profile basics` in code, [volume profile basics](https://example.com) in a link, https://example.com/Volume-Profile-Basics.",
		"```\nVolume profile basics in a fence\n```",
		"## Volume profile basics as a heading",
		"| col | Volume profile basics |",                    // first mention only: already linked above
		"plain order flow and tape reading stay as they are", // the note links Order flow already
	} {
		if !strings.Contains(fixed, s) {
			t.Errorf("fixed markdown lacks %q:\n%s", s, fixed)
		}
	}
	// The other draft does not mention anything.
	if len(notes[1].Lint) != 0 {
		t.Errorf("second note: %v", notes[1].Lint)
	}

	// In a table the alias pipe is escaped.
	notes = lintOne(t, dir, &avenv1.DraftNote{Path: "Inbox/T.md", Markdown: fm("T") + "| a | order flow |\n"})
	if !strings.Contains(notes[0].FixedMarkdown, `| a | [[Order flow\|order flow]] |`) {
		t.Errorf("table fix: %q", notes[0].FixedMarkdown)
	}
}

func TestAddSourcesProperty(t *testing.T) {
	for _, c := range []struct{ in, want string }{
		{"---\ntitle: A\n---\nBody\n", "---\ntitle: A\nsources: [\"[[2026-12-10 X]]\"]\n---\nBody\n"},
		{"Body\n", "---\nsources: [\"[[2026-12-10 X]]\"]\n---\nBody\n"},
		{"---\ntitle: A\nsources:\n  - \"[[Other]]\"\n---\nBody\n", "---\ntitle: A\nsources:\n  - \"[[Other]]\"\n---\nBody\n"},
	} {
		if got := addSourcesProperty(c.in, "2026-12-10 X"); got != c.want {
			t.Errorf("%q → %q, want %q", c.in, got, c.want)
		}
	}
}

func TestKeptSourceBody(t *testing.T) {
	root := tempDir(t)
	write(t, filepath.Join(root, "Sources/2026-12-10 Fix the loop.md"), "taken")
	ks := keptSource(root, []sourcePart{
		{heading: `claude-code transcript "Fix the loop"`, title: "Fix the loop", text: "[user] a ``` b\n\n", fenced: true},
		{heading: "terminal selection", text: "$ go test\nok", fenced: true},
		{heading: "pasted chat", title: "x", text: "# Pasted\nas **given**"},
		{heading: "Web page https://example.com/a", title: "Page", text: "# Page\ntext", url: "https://example.com/a"},
	}, []string{"claude-code", "terminal", "import", "web", "import"}, "aven", "2026-12-10")
	if ks.Path != "Sources/2026-12-10 Fix the loop 2.md" || ks.Title != "Fix the loop" || ks.Kind != "claude-code, terminal, import, web" || ks.Url != "https://example.com/a" {
		t.Fatalf("source: %+v", ks)
	}
	want := "## claude-code transcript \"Fix the loop\"\n\n````text\n[user] a ``` b\n````\n\n## terminal selection\n\n```text\n$ go test\nok\n```\n\n## pasted chat\n\n# Pasted\nas **given**\n\n## Web page https://example.com/a\n\n# Page\ntext\n"
	if ks.Body != want {
		t.Fatalf("body:\n%s\nwant:\n%s", ks.Body, want)
	}
	md := sourceMarkdown(ks)
	if !strings.HasPrefix(md, "---\ntitle: Fix the loop\nsource: \"claude-code, terminal, import, web\"\nproject: aven\ncreated: 2026-12-10\nurl: \"https://example.com/a\"\n---\n## claude-code") {
		t.Fatalf("markdown:\n%s", md)
	}
	if got := shortTitle("A very long title about the way order flow shows accumulation before a markup phase begins"); got != "A very long title about the way order flow shows" {
		t.Errorf("short title %q", got)
	}
	if got := textTitle("pasted text", "\n# Quantum risk to [old] keys: a summary\nbody"); got != "Quantum risk to [old] keys: a summary" {
		t.Errorf("text title %q", got)
	}

	// The cap closes an open fence and says what was cut.
	big := &avenv1.KeptSource{Body: "```text\n" + strings.Repeat("é", maxSourceBytes/2+5000)}
	capSource(big)
	if !big.Truncated || len(big.Body) > maxSourceBytes+200 || !strings.Contains(big.Body, "\n```\n\n> [!note] Source cut at 200 KB\n> 10 KB of the material were left out.") {
		t.Fatalf("cap: truncated=%v len=%d tail %q", big.Truncated, len(big.Body), big.Body[len(big.Body)-120:])
	}
}

// fourNotes is a distill answer like a real one: four related notes from
// one article that name each other in plain text and link only some.
const fourNotes = `{"notes": [
 {"path": "Inbox/Accumulation ranges.md", "markdown": "---\ntitle: Accumulation ranges\ntags: [markets]\nsource: import\nproject: \"\"\nkind: pattern\nreason: a recurring setup\ncreated: 2026-12-10\n---\nPrice moves sideways while large buyers fill orders. Related technique: Volume profile basics.\n"},
 {"path": "Inbox/Volume profile basics.md", "markdown": "---\ntitle: Volume profile basics\ntags: [markets]\nsource: import\nproject: \"\"\nkind: detail\nreason: reading ranges\ncreated: 2026-12-10\n---\nVolume by price shows where accumulation ranges hold.\n\n## Related\n- [[Spring test]]\n"},
 {"path": "Inbox/Spring test.md", "markdown": "---\ntitle: Spring test\ntags: [markets]\nsource: import\nproject: \"\"\nkind: pattern\nreason: entry signal\ncreated: 2026-12-10\n---\nA dip below the range that recovers fast.\n"},
 {"path": "Inbox/Position sizing after a spring.md", "markdown": "---\ntitle: Position sizing after a spring\ntags: [risk]\nsource: import\nproject: \"\"\nkind: decision\nreason: limits losses\ncreated: 2026-12-10\n---\nRisk one percent per trade; see the spring test note.\n"}
], "remarks": ""}`

// TestDistillConnectsFourNotes: one article, four notes. After the link
// fixes and a save that keeps the source, every note is connected in the
// graph (through links and the Sources/ note), and the layout READMEs are
// not in it.
func TestDistillConnectsFourNotes(t *testing.T) {
	f := newFixture(t, "")
	dir := filepath.Join(tempDir(t), "vault")
	for p, c := range map[string]string{
		"README.md": "# brain\n", "Inbox/README.md": "# Inbox\n", "Topics/README.md": "# Topics\n", "Sources/README.md": "# Sources\n",
	} {
		write(t, filepath.Join(dir, p), c)
	}
	run(t, dir, "init", "-q")
	run(t, dir, "add", "-A")
	run(t, dir, "commit", "-q", "-m", "layout")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: dir}})
	if !v.KeepSources {
		t.Fatal("a vault with Sources/ keeps sources by default")
	}
	fakeClaude(t, fourNotes)
	article := "# Reading accumulation\n\nA generic article about ranges, volume and springs."
	d := f.distill(&avenv1.DistillRequest{VaultId: v.Id, Sources: []*avenv1.DistillSource{
		{Kind: &avenv1.DistillSource_Text{Text: &avenv1.TextSource{Label: "pasted text", Text: article}}},
	}}).GetDistillDraft()
	if d == nil || len(d.Notes) != 4 {
		t.Fatalf("draft: %v", d)
	}
	src := d.GetSource()
	today := src.GetCreated()
	if src.GetPath() != "Sources/"+today+" Reading accumulation.md" || src.GetKind() != "import" || !strings.Contains(src.GetBody(), "A generic article") {
		t.Fatalf("source: %+v", src)
	}
	// The review applies the link fixes.
	fixes := 0
	for _, n := range d.Notes {
		if n.FixedMarkdown != "" {
			n.Markdown = n.FixedMarkdown
			fixes++
		}
	}
	if fixes != 3 { // Accumulation → Volume, Volume → Accumulation, Sizing → Spring test
		t.Fatalf("%d notes with link fixes: %v", fixes, d.Notes)
	}
	res := f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: d.Notes, Source: src})
	if res.SourcePath != src.Path {
		t.Fatalf("source path %q", res.SourcePath)
	}
	// One commit holds the notes and the source.
	files := run(t, dir, "show", "--name-only", "--format=", "HEAD")
	if files != "Inbox/Accumulation ranges.md\nInbox/Position sizing after a spring.md\nInbox/Spring test.md\nInbox/Volume profile basics.md\n"+src.Path {
		t.Fatalf("commit files:\n%s", files)
	}
	name := strings.TrimSuffix(filepath.Base(src.Path), ".md")
	if got := read(t, filepath.Join(dir, "Inbox/Spring test.md")); !strings.Contains(got, "created: 2026-12-10\nsources: [\"[["+name+"]]\"]\n---\n") {
		t.Fatalf("sources property:\n%s", got)
	}
	if got := read(t, filepath.Join(dir, filepath.FromSlash(src.Path))); !strings.HasPrefix(got, "---\ntitle: Reading accumulation\nsource: import\nproject: \"\"\ncreated: "+today+"\n---\n# Reading accumulation\n") {
		t.Fatalf("source note:\n%s", got)
	}

	notes, err := vaultGraph(dir)
	if err != nil {
		t.Fatal(err)
	}
	adj := map[string][]string{}
	var paths []string
	for _, n := range notes {
		paths = append(paths, n.Path)
		for _, l := range n.Links {
			adj[n.Path] = append(adj[n.Path], l)
			adj[l] = append(adj[l], n.Path)
		}
	}
	if strings.Join(paths, ",") != "Inbox/Accumulation ranges.md,Inbox/Position sizing after a spring.md,Inbox/Spring test.md,Inbox/Volume profile basics.md,"+src.Path {
		t.Fatalf("graph notes (READMEs hidden): %v", paths)
	}
	// Without the source note the notes still connect by their own links.
	seen := map[string]bool{}
	var walk func(string)
	walk = func(p string) {
		if seen[p] || p == src.Path {
			return
		}
		seen[p] = true
		for _, q := range adj[p] {
			walk(q)
		}
	}
	walk("Inbox/Accumulation ranges.md")
	if len(seen) != 4 {
		t.Fatalf("connected by links: %v (adjacency %v)", seen, adj)
	}
	if len(adj[src.Path]) != 4 {
		t.Fatalf("source note links: %v", adj[src.Path])
	}
}

func TestSaveKeepSourceSetting(t *testing.T) {
	f := newFixture(t, "")
	dir := filepath.Join(tempDir(t), "vault") // imported, no Sources/: off
	write(t, filepath.Join(dir, "Note.md"), "# Note\n")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: dir}})
	if v.KeepSources {
		t.Fatal("an imported vault without Sources/ keeps no sources by default")
	}
	src := &avenv1.KeptSource{Path: "Sources/2026-12-10 Chat.md", Title: "Chat", Kind: "import", Created: "2026-12-10", Body: "hello\n"}
	note := func(p string) []*avenv1.DraftNote {
		return []*avenv1.DraftNote{{Path: p, Markdown: fm(strings.TrimSuffix(filepath.Base(p), ".md")) + "Body.\n"}}
	}
	res := f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: note("Inbox/A.md"), Source: src})
	if res.SourcePath != "" || strings.Contains(read(t, filepath.Join(dir, "Inbox/A.md")), "sources:") {
		t.Fatalf("vault setting off, yet the source was kept: %v", res)
	}
	if _, err := os.Stat(filepath.Join(dir, "Sources")); !os.IsNotExist(err) {
		t.Fatal("Sources/ created in an imported vault")
	}
	// The per-distill toggle turns it on for one save.
	on := true
	res = f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: note("Inbox/B.md"), Source: src, KeepSource: &on})
	if res.SourcePath != "Sources/2026-12-10 Chat.md" {
		t.Fatalf("toggle on: %v", res)
	}
	// A second save of the same distill reuses the file.
	res = f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: note("Inbox/C.md"), Source: src, KeepSource: &on})
	if res.SourcePath != "Sources/2026-12-10 Chat.md" || !strings.Contains(read(t, filepath.Join(dir, "Inbox/C.md")), `sources: ["[[2026-12-10 Chat]]"]`) {
		t.Fatalf("reuse: %v", res)
	}
	// An appended section ends with a Source line; the note's own
	// frontmatter stays as it was.
	write(t, filepath.Join(dir, "Topics/Old.md"), "---\ntitle: Old\n---\nOld body.\n")
	res = f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: []*avenv1.DraftNote{{Path: "Topics/Old.md", Markdown: "New section.", AppendToExisting: true}}, Source: src, KeepSource: &on})
	if got := read(t, filepath.Join(dir, "Topics/Old.md")); res.SourcePath != src.Path || got != "---\ntitle: Old\n---\nOld body.\n\n---\n\nNew section.\n\nSource: [[2026-12-10 Chat]]\n" {
		t.Fatalf("append: %v\n%q", res, got)
	}
	if got := addSourceLine("See [[2026-12-10 Chat|the chat]].", "2026-12-10 Chat"); got != "See [[2026-12-10 Chat|the chat]]." {
		t.Errorf("source line added twice: %q", got)
	}

	// Another distill with the same name gets a new file.
	other := &avenv1.KeptSource{Path: src.Path, Title: "Chat", Kind: "import", Created: "2026-12-10", Body: "other\n"}
	res = f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: note("Inbox/D.md"), Source: other, KeepSource: &on})
	if res.SourcePath != "Sources/2026-12-10 Chat 2.md" {
		t.Fatalf("collision: %v", res)
	}

	// The vault setting, then the toggle off overrides it.
	v = f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpdateVault{UpdateVault: &avenv1.UpdateVaultRequest{VaultId: v.Id, InboxFolder: "Inbox", KeepSources: &on}}}).GetVault()
	if !v.KeepSources {
		t.Fatal("setting not stored")
	}
	big := &avenv1.KeptSource{Path: "Sources/Big.md", Title: "Big", Created: "2026-12-10", Body: strings.Repeat("x", maxSourceBytes+5000)}
	res = f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: note("Inbox/E.md"), Source: big})
	if got := read(t, filepath.Join(dir, "Sources/Big.md")); res.SourcePath != "Sources/Big.md" || len(got) > maxSourceBytes+400 || !strings.Contains(got, "Source cut at 200 KB") {
		t.Fatalf("cap: %v, %d bytes", res, len(got))
	}
	off := false
	res = f.save(&avenv1.SaveNotesRequest{VaultId: v.Id, Notes: note("Inbox/F.md"), Source: &avenv1.KeptSource{Path: "Sources/F.md", Body: "f"}, KeepSource: &off})
	if res.SourcePath != "" {
		t.Fatalf("toggle off: %v", res)
	}
	// An update without the field keeps it.
	v = f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_UpdateVault{UpdateVault: &avenv1.UpdateVaultRequest{VaultId: v.Id, InboxFolder: "Inbox"}}}).GetVault()
	if !v.KeepSources {
		t.Fatal("update without keep_sources turned it off")
	}
	list, _ := f.svc.ListVaults(context.Background())
	if !list[0].KeepSources {
		t.Fatal("not persisted")
	}
}

func TestGraphFrontmatterLinksAndFolderNotes(t *testing.T) {
	root := tempDir(t)
	write(t, filepath.Join(root, "README.md"), "# Vault\n")
	write(t, filepath.Join(root, "Inbox/README.md"), "# Inbox\n[[Topics/index]]\n")
	write(t, filepath.Join(root, "Topics/index.md"), "# Topics index\n")
	write(t, filepath.Join(root, "Projects/README.md"), "# Projects\n")
	write(t, filepath.Join(root, "Inbox/A.md"), "---\ntitle: A\nsources: [\"[[2026-12-10 Chat]]\"]\nrelated: \"[[B]]\"\n---\nSee [[Projects/README]].\n")
	write(t, filepath.Join(root, "Inbox/B.md"), "---\nsources:\n  - \"[[2026-12-10 Chat]]\"\n---\nB\n")
	write(t, filepath.Join(root, "Sources/2026-12-10 Chat.md"), "---\ntitle: Chat\n---\nhello\n")
	notes, err := vaultGraph(root)
	if err != nil {
		t.Fatal(err)
	}
	var got []string
	for _, n := range notes {
		got = append(got, n.Path+" → "+strings.Join(n.Links, ","))
	}
	want := "Inbox/A.md → Sources/2026-12-10 Chat.md,Inbox/B.md,Projects/README.md\n" +
		"Inbox/B.md → Sources/2026-12-10 Chat.md\n" +
		"Projects/README.md → \n" + // linked from a note: shown
		"Sources/2026-12-10 Chat.md → "
	if strings.Join(got, "\n") != want {
		t.Fatalf("graph:\n%s\nwant:\n%s", strings.Join(got, "\n"), want)
	}
}

package knowledge

import (
	"encoding/json"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
	"gopkg.in/yaml.v3"
)

// TestKnowledgeBase validates Aven/Knowledge.base against the
// obsidian-bases skill rules.
func TestKnowledgeBase(t *testing.T) {
	type sortEntry struct {
		Property  string `yaml:"property"`
		Direction string `yaml:"direction"`
	}
	type view struct {
		Type    string         `yaml:"type"`
		Name    string         `yaml:"name"`
		Limit   int            `yaml:"limit"`
		Order   []string       `yaml:"order"`
		Sort    []sortEntry    `yaml:"sort"`
		GroupBy *sortEntry     `yaml:"groupBy"`
		Filters map[string]any `yaml:"filters"`
	}
	var base struct {
		Filters    map[string][]string          `yaml:"filters"`
		Formulas   map[string]string            `yaml:"formulas"`
		Properties map[string]map[string]string `yaml:"properties"`
		Views      []view                       `yaml:"views"`
	}
	dec := yaml.NewDecoder(strings.NewReader(knowledgeBase))
	dec.KnownFields(true)
	if err := dec.Decode(&base); err != nil {
		t.Fatalf("Knowledge.base is not valid YAML for the schema: %v", err)
	}
	if len(base.Filters["and"]) == 0 {
		t.Error("no global filter")
	}
	prefixed := regexp.MustCompile(`^(note|file|formula)\.[a-z_]+$`)
	formulaRefs := []string{}
	checkProp := func(where, p string) {
		if !prefixed.MatchString(p) {
			t.Errorf("%s: %q needs a note., file. or formula. prefix", where, p)
		}
		if f, ok := strings.CutPrefix(p, "formula."); ok {
			formulaRefs = append(formulaRefs, f)
		}
	}
	for p, settings := range base.Properties {
		checkProp("properties", p)
		if settings["displayName"] == "" {
			t.Errorf("properties.%s: empty displayName", p)
		}
	}
	types := map[string]bool{"table": true, "cards": true, "list": true, "map": true, "kanban": true}
	names := map[string]bool{}
	for _, v := range base.Views {
		if !types[v.Type] || v.Name == "" || names[v.Name] {
			t.Errorf("view %+v: bad type, missing or duplicate name", v)
		}
		names[v.Name] = true
		for _, p := range v.Order {
			checkProp(v.Name+" order", p)
		}
		entries := v.Sort
		if v.GroupBy != nil {
			entries = append(entries, *v.GroupBy)
		}
		for _, s := range entries {
			checkProp(v.Name+" sort", s.Property)
			if s.Direction != "ASC" && s.Direction != "DESC" {
				t.Errorf("%s: direction %q must be uppercase ASC or DESC", v.Name, s.Direction)
			}
		}
	}
	for _, f := range formulaRefs {
		if base.Formulas[f] == "" {
			t.Errorf("formula.%s is used but not defined", f)
		}
	}
	for _, want := range []string{"All Aven notes", "By kind", "Recent", "Needs links"} {
		if !names[want] {
			t.Errorf("no %q view", want)
		}
	}
	// Formulas with double quotes are single-quoted in the file.
	for _, line := range strings.Split(knowledgeBase, "\n") {
		if strings.Contains(line, `"`) && strings.HasPrefix(strings.TrimSpace(line), "- ") && !strings.HasPrefix(strings.TrimSpace(line), "- '") {
			t.Errorf("filter with double quotes must be single-quoted: %s", line)
		}
	}
}

func TestAddAvenViews(t *testing.T) {
	f := newFixture(t, "")
	dir := filepath.Join(tempDir(t), "vault")
	write(t, filepath.Join(dir, "Note.md"), "# Note\n")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: dir}})
	add := func(replace bool) *avenv1.ServerFrame {
		return f.c.Call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_AddAvenViews{AddAvenViews: &avenv1.AddAvenViewsRequest{VaultId: v.Id, Replace: replace}}})
	}
	r := add(false).GetSaveNotesResult()
	if r.GetCommitSha() == "" || len(r.Paths) != 1 || r.Paths[0] != "Aven/Knowledge.base" {
		t.Fatalf("add: %v", r)
	}
	if got := read(t, filepath.Join(dir, "Aven/Knowledge.base")); got != knowledgeBase {
		t.Fatal("wrong content")
	}
	if msg := run(t, dir, "log", "-1", "--format=%s", "--name-only"); msg != "aven: add Knowledge.base views\n\nAven/Knowledge.base" {
		t.Fatalf("commit: %q", msg)
	}
	if e := add(true).GetError(); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS || !strings.Contains(e.GetMessage(), "up to date") {
		t.Fatalf("same file again: %v", e)
	}
	write(t, filepath.Join(dir, "Aven/Knowledge.base"), "views: []\n")
	run(t, dir, "commit", "-qam", "edit")
	if e := add(false).GetError(); e.GetCode() != avenv1.ErrorCode_ERROR_CODE_ALREADY_EXISTS {
		t.Fatalf("edited file without replace: %v", e)
	}
	if r := add(true).GetSaveNotesResult(); r.GetCommitSha() == "" {
		t.Fatal("replace failed")
	}
	if read(t, filepath.Join(dir, "Aven/Knowledge.base")) != knowledgeBase {
		t.Fatal("not replaced")
	}
}

// TestExportGraphCanvas validates an exported canvas against the json-canvas skill's
// checklist and checks it is committed.
func TestExportGraphCanvas(t *testing.T) {
	f := newFixture(t, "")
	dir := filepath.Join(tempDir(t), "vault")
	write(t, filepath.Join(dir, "A.md"), "# A\nSee [[B]] and [[C]] and [[Missing]].\n")
	write(t, filepath.Join(dir, "B.md"), "# B\nBack to [[A]].\n")
	write(t, filepath.Join(dir, "Sub/C \"quoted\".md"), "---\ntitle: C\n---\nNo links.\n")
	v := f.connect(&avenv1.ConnectVaultRequest{Source: &avenv1.ConnectVaultRequest_LocalPath{LocalPath: dir}})
	export := func(pos []*avenv1.CanvasPosition) *avenv1.SaveNotesResult {
		return f.call(&avenv1.ClientFrame{Call: &avenv1.ClientFrame_ExportGraphCanvas{ExportGraphCanvas: &avenv1.ExportGraphCanvasRequest{VaultId: v.Id, Positions: pos}}}).GetSaveNotesResult()
	}
	r := export([]*avenv1.CanvasPosition{
		{Path: "A.md", X: 0, Y: 0}, {Path: "B.md", X: 30, Y: 0}, {Path: "Sub/C \"quoted\".md", X: 0, Y: 40}, {Path: "Gone.md", X: 9, Y: 9},
	})
	if len(r.Paths) != 1 || !regexp.MustCompile(`^Aven/Graph \d{4}-\d{2}-\d{2}\.canvas$`).MatchString(r.Paths[0]) || r.CommitSha == "" {
		t.Fatalf("export: %v", r)
	}
	doc := checkCanvas(t, read(t, filepath.Join(dir, filepath.FromSlash(r.Paths[0]))))
	if len(doc.Nodes) != 3 || len(doc.Edges) != 3 {
		t.Fatalf("want 3 nodes, 3 edges (A→B, A→C, B→A): %+v", doc)
	}
	// Layout positions scaled: B right of A, C below A, centred on the point.
	at := map[string]canvasNode{}
	for _, n := range doc.Nodes {
		at[n.File] = n
	}
	a, b, c := at["A.md"], at["B.md"], at["Sub/C \"quoted\".md"]
	if a.X != -200 || a.Y != -120 || b.X <= a.X+canvasNodeW || b.Y != a.Y || c.Y <= a.Y+canvasNodeH || c.X != a.X {
		t.Fatalf("positions: a %+v b %+v c %+v", a, b, c)
	}
	// A second export the same day gets its own file; no positions → grid.
	r2 := export(nil)
	if !strings.HasSuffix(r2.Paths[0], " (2).canvas") {
		t.Fatalf("second export: %v", r2.Paths)
	}
	if doc2 := checkCanvas(t, read(t, filepath.Join(dir, filepath.FromSlash(r2.Paths[0])))); len(doc2.Nodes) != 3 || doc2.Nodes[0].ID != a.ID {
		t.Fatalf("grid export: %+v (ids should be stable)", doc2.Nodes)
	}
}

// checkCanvas parses a canvas file and checks the json-canvas rules.
func checkCanvas(t *testing.T, data string) canvasDoc {
	t.Helper()
	var raw struct {
		Nodes []map[string]any `json:"nodes"`
		Edges []map[string]any `json:"edges"`
	}
	if err := json.Unmarshal([]byte(data), &raw); err != nil {
		t.Fatalf("not JSON: %v", err)
	}
	var doc canvasDoc
	_ = json.Unmarshal([]byte(data), &doc)
	hexID := regexp.MustCompile(`^[0-9a-f]{16}$`)
	ids := map[string]bool{}
	for _, n := range raw.Nodes {
		id, _ := n["id"].(string)
		if !hexID.MatchString(id) || ids[id] {
			t.Errorf("node id %q not a unique 16-char hex id", id)
		}
		ids[id] = true
		for _, k := range []string{"type", "x", "y", "width", "height"} {
			if _, ok := n[k]; !ok {
				t.Errorf("node %s lacks %s", id, k)
			}
		}
		if n["type"] != "file" || n["file"] == "" {
			t.Errorf("node %s: want a file node", id)
		}
		for _, k := range []string{"x", "y", "width", "height"} {
			if f, _ := n[k].(float64); f != float64(int(f)) || int(f)%canvasGrid != 0 {
				t.Errorf("node %s %s=%v: want an integer on the grid", id, k, n[k])
			}
		}
	}
	nodeIDs := map[string]bool{}
	for id := range ids {
		nodeIDs[id] = true
	}
	for _, e := range raw.Edges {
		id, _ := e["id"].(string)
		if !hexID.MatchString(id) || ids[id] {
			t.Errorf("edge id %q not a unique 16-char hex id", id)
		}
		ids[id] = true
		if from, _ := e["fromNode"].(string); !nodeIDs[from] {
			t.Errorf("edge %s starts at a missing node", id)
		}
		if to, _ := e["toNode"].(string); !nodeIDs[to] {
			t.Errorf("edge %s points at a missing node", id)
		}
		if te, ok := e["toEnd"]; ok && te != "arrow" && te != "none" {
			t.Errorf("edge %s toEnd %v", id, te)
		}
	}
	return doc
}

package skills

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestScan(t *testing.T) {
	dir := t.TempDir()
	write := func(rel, body string) {
		p := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(p), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(body), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	write("b-skill/SKILL.md", "\ufeff---\nname: b\ndescription: Does B.\n---\nbody\n")
	write("a-skill/SKILL.md", "no front matter\n")
	write("broken/SKILL.md", "---\ndescription: [unclosed\n---\n")
	write("no-skill/README.md", "x")
	write("file.md", "x")
	got := Scan(dir)
	var names []string
	for _, f := range got {
		names = append(names, f.Name+"="+f.Description)
	}
	if strings.Join(names, ",") != "a-skill=,b-skill=Does B.,broken=" || got[1].Dir != filepath.Join(dir, "b-skill") {
		t.Fatalf("scan = %q", names)
	}
	if Scan(filepath.Join(dir, "missing")) != nil {
		t.Fatal("missing dir: want none")
	}
	s, _ := Get("orchestration")
	if stub := AgentStub(s); !strings.HasPrefix(stub, "---\nname: aven-orchestration\n") || strings.Contains(stub, marker) {
		t.Fatalf("stub = %s", stub)
	}
}

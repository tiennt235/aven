package assistant

import (
	"bufio"
	"bytes"
	"os"
	"strings"
	"testing"
)

// feedFile runs every line of a sample stream through p.
func feedFile(t *testing.T, p parser, path string, keep func(line string) bool) (text string, tools []string, results []*streamResult) {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(nil, 1<<20)
	var sb strings.Builder
	for sc.Scan() {
		if keep != nil && !keep(sc.Text()) {
			continue
		}
		for _, ev := range p.feed(sc.Bytes()) {
			sb.WriteString(ev.text)
			if ev.tool != "" {
				tools = append(tools, ev.tool)
			}
			if ev.result != nil {
				results = append(results, ev.result)
			}
		}
	}
	return sb.String(), tools, results
}

const claudeAnswer = "You have one project, on **devbox** (the host):\n\n| Project | Path | Default branch |\n|---|---|---|\n| **zebra-billing** | `/tmp/aven-test/001/zebra-billing` | `main` |\n\nNo other machines reported any projects."

func TestClaudeStreamPartial(t *testing.T) {
	text, tools, results := feedFile(t, &claudeParser{}, "testdata/claude-2.1.335.jsonl", nil)
	if text != claudeAnswer {
		t.Errorf("text:\n%q\nwant\n%q", text, claudeAnswer)
	}
	if strings.Join(tools, ",") != "list_projects" {
		t.Errorf("tools %v", tools)
	}
	if len(results) != 1 || results[0].isError || results[0].text != claudeAnswer {
		t.Errorf("results %+v", results)
	}
}

// Without --include-partial-messages (older CLIs) there are no
// stream_event lines; the whole messages carry the text.
func TestClaudeStreamWholeMessages(t *testing.T) {
	text, tools, results := feedFile(t, &claudeParser{}, "testdata/claude-2.1.335.jsonl", func(l string) bool {
		return !strings.HasPrefix(l, `{"type":"stream_event"`)
	})
	if text != claudeAnswer || strings.Join(tools, ",") != "list_projects" || len(results) != 1 {
		t.Errorf("text %q tools %v results %v", text, tools, results)
	}
}

func TestClaudeStreamErrors(t *testing.T) {
	p := &claudeParser{}
	evs := p.feed([]byte(`{"type":"result","subtype":"error_max_turns","is_error":true,"result":""}`))
	if len(evs) != 1 || !evs[0].result.isError || evs[0].result.err != "error_max_turns" {
		t.Errorf("%+v", evs)
	}
	evs = p.feed([]byte(`{"type":"result","subtype":"success","is_error":true,"result":"Not logged in · Please run /login"}`))
	if len(evs) != 1 || !evs[0].result.isError || evs[0].result.text != "Not logged in · Please run /login" {
		t.Errorf("%+v", evs)
	}
	if evs := p.feed([]byte("not json")); evs != nil {
		t.Errorf("garbage: %+v", evs)
	}
	// Two text blocks in separate messages are joined with a blank line.
	p = &claudeParser{}
	var sb strings.Builder
	for _, l := range []string{
		`{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Checking."},{"type":"tool_use","name":"mcp__aven__list_agents"}]}}`,
		`{"type":"assistant","message":{"id":"m2","content":[{"type":"text","text":"Two agents."}]}}`,
	} {
		for _, ev := range p.feed([]byte(l)) {
			sb.WriteString(ev.text)
		}
	}
	if sb.String() != "Checking.\n\nTwo agents." {
		t.Errorf("joined %q", sb.String())
	}
}

func TestCodexStream(t *testing.T) {
	text, tools, results := feedFile(t, &codexParser{}, "testdata/codex-docs.jsonl", nil)
	want := "You have one project, **zebra-billing**, on the host."
	if text != want || strings.Join(tools, ",") != "list_projects" {
		t.Errorf("text %q tools %v", text, tools)
	}
	if len(results) != 1 || results[0].isError || results[0].text != want {
		t.Errorf("results %+v", results)
	}
	p := &codexParser{}
	p.feed([]byte(`{"type":"error","message":"stream disconnected"}`))
	evs := p.feed([]byte(`{"type":"turn.failed","error":{"message":"usage limit reached"}}`))
	if len(evs) != 1 || !evs[0].result.isError || evs[0].result.err != "usage limit reached" {
		t.Errorf("%+v", evs)
	}
}

func TestStripANSI(t *testing.T) {
	in := "\x1b[?25l\x1b[1;32mok\x1b[0m done\r\n50%\r100%\n\x1b]0;title\x07\x1b[2;1Hnext row\x1b[3Cx\n\n\n\nend\x1b(B"
	want := "ok done\n100%\n\nnext row x\n\nend"
	if got := stripANSI(in); got != want {
		t.Errorf("got %q\nwant %q", got, want)
	}
	if got := lastLines("a\nb\nc", 2); strings.Join(got, ",") != "b,c" {
		t.Errorf("lastLines %v", got)
	}
}

// The recorded stream carries one rate_limit_event (no resetsAt in it).
func TestClaudeStreamRateLimit(t *testing.T) {
	b, err := os.ReadFile("testdata/claude-2.1.335.jsonl")
	if err != nil {
		t.Fatal(err)
	}
	p := &claudeParser{}
	var limits []*rateLimit
	for _, line := range bytes.Split(b, []byte("\n")) {
		for _, ev := range p.feed(line) {
			if ev.limit != nil {
				limits = append(limits, ev.limit)
			}
		}
	}
	if len(limits) != 1 || limits[0].status != "allowed" || limits[0].kind != "five_hour" {
		t.Fatalf("limits = %+v", limits)
	}
	evs := (&claudeParser{}).feed([]byte(`{"type":"rate_limit_event","rate_limit_info":{"status":"rejected","rateLimitType":"seven_day","resetsAt":1796986800}}`))
	if len(evs) != 1 || evs[0].limit.status != "rejected" || evs[0].limit.resetsAtUnixMs != 1796986800000 {
		t.Fatalf("events = %+v", evs)
	}
	if cliOf(&claudeParser{}) != "claude-code" || cliOf(&codexParser{}) != "codex" {
		t.Fatal("cliOf")
	}
}

func TestClaudeWebSearchToolUse(t *testing.T) {
	p := &claudeParser{}
	evs := p.feed([]byte(`{"type":"assistant","message":{"id":"m1","content":[{"type":"tool_use","name":"WebSearch","input":{"query":"go 1.26 release notes"}}]}}`))
	if len(evs) != 1 || evs[0].tool != "WebSearch" || string(evs[0].toolInput) != `{"query":"go 1.26 release notes"}` {
		t.Fatalf("%+v", evs)
	}
	c := webSearchCall(evs[0].toolInput)
	if c.Name != "web_search" || c.Summary != `Searched the web for "go 1.26 release notes"` || c.ArgumentsJson != `{"query":"go 1.26 release notes"}` {
		t.Errorf("%v", c)
	}
}

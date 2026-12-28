package assistant

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"sort"
	"strings"
	"sync"
	"testing"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

func serveMCP(t *testing.T, call func(ctx context.Context, tool string, args []byte) (*avenv1.AssistantToolResult, error), lines ...string) []map[string]any {
	t.Helper()
	var out bytes.Buffer
	m := &MCPServer{Call: call}
	if err := m.Serve(context.Background(), strings.NewReader(strings.Join(lines, "\n")+"\n"), &out); err != nil {
		t.Fatal(err)
	}
	var resps []map[string]any
	dec := json.NewDecoder(&out)
	for dec.More() {
		var r map[string]any
		if err := dec.Decode(&r); err != nil {
			t.Fatal(err)
		}
		resps = append(resps, r)
	}
	// Tool calls answer concurrently: put the responses in request order.
	order := map[string]int{}
	for i, l := range lines {
		var req struct {
			ID json.RawMessage `json:"id"`
		}
		if json.Unmarshal([]byte(l), &req) == nil && len(req.ID) > 0 {
			order[string(req.ID)] = i
		} else if !json.Valid([]byte(l)) {
			order["null"] = i
		}
	}
	key := func(r map[string]any) int {
		b, _ := json.Marshal(r["id"])
		return order[string(b)]
	}
	sort.SliceStable(resps, func(i, j int) bool { return key(resps[i]) < key(resps[j]) })
	return resps
}

func TestMCPProtocol(t *testing.T) {
	var mu sync.Mutex
	var calls []string
	call := func(_ context.Context, tool string, args []byte) (*avenv1.AssistantToolResult, error) {
		mu.Lock()
		calls = append(calls, tool+" "+string(args))
		mu.Unlock()
		if tool == "list_ports" {
			return nil, errors.New("no live assistant run: tools only work during a run")
		}
		return &avenv1.AssistantToolResult{Text: `[{"id":"m"}]`}, nil
	}
	resps := serveMCP(t, call,
		`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{}}}`,
		`{"jsonrpc":"2.0","method":"notifications/initialized"}`,
		`{"jsonrpc":"2.0","id":"two","method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"list_agents","arguments":{"status":"needs_input"}}}`,
		`{"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"rm_rf","arguments":{}}}`,
		`{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"list_ports"}}`,
		`{"jsonrpc":"2.0","id":6,"method":"resources/list"}`,
		`{"jsonrpc":"2.0","id":7,"method":"ping"}`,
		`not json`,
	)
	if len(resps) != 8 {
		t.Fatalf("%d responses (a notification must get none): %v", len(resps), resps)
	}
	init := resps[0]["result"].(map[string]any)
	if init["protocolVersion"] != "2025-03-26" || init["serverInfo"].(map[string]any)["name"] != "aven" {
		t.Errorf("initialize %v", init)
	}
	if resps[1]["id"] != "two" {
		t.Errorf("id not echoed: %v", resps[1])
	}
	var names []string
	for _, x := range resps[1]["result"].(map[string]any)["tools"].([]any) {
		tool := x.(map[string]any)
		names = append(names, tool["name"].(string))
		schema := tool["inputSchema"].(map[string]any)
		// Themes belong to the user's device, not a machine: the theme tools take none.
		theme := strings.HasSuffix(tool["name"].(string), "_theme") || tool["name"] == approveFetchTool
		if schema["type"] != "object" || (schema["properties"].(map[string]any)["machine"] == nil) != theme {
			t.Errorf("schema of %s: %v", tool["name"], schema)
		}
	}
	want := "list_machines,list_projects,list_worktrees,list_agents,get_agent_output,list_sessions,get_pull_request,get_check_log,list_ports,list_profiles,search_notes,read_note,find_repositories," +
		"create_worktree,start_agent,send_agent_input,stop_agent,restart_agent,create_pull_request,start_port_forward,open_in_app,add_project,clone_project,run_command,get_theme,apply_theme,create_theme,save_agent_profile,approve_web_fetch"
	if strings.Join(names, ",") != want {
		t.Errorf("tools %v", names)
	}
	res := resps[2]["result"].(map[string]any)
	// The unknown tool never reaches the daemon; missing arguments are {}.
	sort.Strings(calls)
	if strings.Join(calls, "|") != `list_agents {"status":"needs_input"}|list_ports {}` {
		t.Errorf("calls %q", calls)
	}
	if res["isError"] != false || res["content"].([]any)[0].(map[string]any)["text"] != `[{"id":"m"}]` {
		t.Errorf("call: %v", res)
	}
	if e := resps[3]["error"].(map[string]any); e["code"].(float64) != errInvalidParams {
		t.Errorf("unknown tool: %v", resps[3])
	}
	res = resps[4]["result"].(map[string]any)
	if res["isError"] != true || !strings.Contains(res["content"].([]any)[0].(map[string]any)["text"].(string), "no live assistant run") {
		t.Errorf("refused call: %v", res)
	}
	if e := resps[5]["error"].(map[string]any); e["code"].(float64) != errNoMethod {
		t.Errorf("unknown method: %v", resps[5])
	}
	if resps[6]["result"] == nil {
		t.Errorf("ping: %v", resps[6])
	}
	if e := resps[7]["error"].(map[string]any); e["code"].(float64) != errParse {
		t.Errorf("parse error: %v", resps[7])
	}
}

// `avend mcp` without a live run (no token file, nothing listening)
// still lists tools but refuses every call.
func TestMCPProcessWithoutRun(t *testing.T) {
	dir := t.TempDir()
	out := runMCPProcess(t, []string{"mcp", "--run", "arun_x", "--socket", dir + "/none.sock", "--token-file", dir + "/token"},
		`{"jsonrpc":"2.0","id":1,"method":"tools/list"}`,
		`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"list_machines","arguments":{}}}`)
	lines := strings.Split(strings.TrimSpace(out), "\n")
	if len(lines) != 2 || !strings.Contains(lines[0], `"list_machines"`) || !strings.Contains(lines[1], `"isError":true`) || !strings.Contains(lines[1], "no live assistant run") {
		t.Errorf("output %s", out)
	}
}

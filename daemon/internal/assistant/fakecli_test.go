package assistant

import (
	"bufio"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// fakeCLI stands in for `claude` and `codex` (the test binary with
// AVEN_FAKE_CLI=<dir> set). It records its argv and stdin in dir, then
// acts on words in the prompt:
//
//	SLOW        start a child process, write both pids, sleep
//	FAIL        report a failed result
//	TOOL <name> call the tool through `avend mcp` from the MCP config and
//	            answer with the result; record the run id and token file
//	otherwise   replay the recorded sample stream
//
// AVEN_FAKE_HELP=old makes --help list no --tools and no partial messages.
func fakeCLI(dir string, args []string) int {
	if len(args) == 1 && args[0] == "--version" {
		fmt.Println("2.1.335 (Claude Code)")
		return 0
	}
	if len(args) == 1 && args[0] == "--help" {
		fmt.Println("Usage: claude [options] [command] [prompt]")
		fmt.Println("  --disallowedTools, --disallowed-tools <tools...>")
		if os.Getenv("AVEN_FAKE_HELP") != "old" {
			fmt.Println("  --include-partial-messages            Include partial message chunks")
			fmt.Println(`  --tools <tools...>                    Built-in tools to make available: "" for none`)
		}
		return 0
	}
	argv, _ := json.Marshal(args)
	os.WriteFile(filepath.Join(dir, "args.json"), argv, 0o600)
	stdin, _ := io.ReadAll(os.Stdin)
	os.WriteFile(filepath.Join(dir, "stdin.txt"), stdin, 0o600)
	codex := len(args) > 0 && args[0] == "exec"
	prompt := string(stdin)
	result := func(text string, isErr bool) {
		b, _ := json.Marshal(map[string]any{"type": "result", "subtype": "success", "is_error": isErr, "result": text})
		fmt.Println(string(b))
	}
	switch {
	case strings.Contains(prompt, "SLOW"):
		child := exec.Command("sleep", "60")
		child.Start()
		os.WriteFile(filepath.Join(dir, "pids"), fmt.Appendf(nil, "%d %d", os.Getpid(), child.Process.Pid), 0o600)
		fmt.Println(`{"type":"assistant","message":{"id":"m1","content":[{"type":"text","text":"Working"}]}}`)
		time.Sleep(60 * time.Second)
		return 0
	case strings.Contains(prompt, "FAIL"):
		result("Not logged in · Please run /login", true)
		return 1
	case strings.Contains(prompt, "TOOL "):
		name := strings.Fields(prompt[strings.Index(prompt, "TOOL ")+5:])[0]
		text, err := fakeToolCall(dir, args, name)
		if err != nil {
			result(err.Error(), true)
			return 1
		}
		b, _ := json.Marshal(map[string]any{"type": "assistant", "message": map[string]any{"id": "m1", "content": []any{
			map[string]any{"type": "tool_use", "name": "mcp__aven__" + name},
		}}})
		fmt.Println(string(b))
		b, _ = json.Marshal(map[string]any{"type": "assistant", "message": map[string]any{"id": "m2", "content": []any{
			map[string]any{"type": "text", "text": "Result: " + text},
		}}})
		fmt.Println(string(b))
		result("Result: "+text, false)
		return 0
	}
	sample := "testdata/claude-2.1.335.jsonl"
	if codex {
		sample = "testdata/codex-docs.jsonl"
	}
	b, err := os.ReadFile(filepath.Join(os.Getenv("AVEN_FAKE_TESTDATA"), filepath.Base(sample)))
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		return 1
	}
	os.Stdout.Write(b)
	return 0
}

// fakeToolCall starts the MCP server the way the CLI would and calls one
// tool through it.
func fakeToolCall(dir string, args []string, tool string) (string, error) {
	var mcpCmd string
	var mcpArgs []string
	for i, a := range args {
		if a == "--mcp-config" && i+1 < len(args) {
			var cfg struct {
				MCPServers map[string]struct {
					Command string   `json:"command"`
					Args    []string `json:"args"`
				} `json:"mcpServers"`
			}
			b, err := os.ReadFile(args[i+1])
			if err != nil {
				return "", err
			}
			if err := json.Unmarshal(b, &cfg); err != nil {
				return "", err
			}
			mcpCmd, mcpArgs = cfg.MCPServers["aven"].Command, cfg.MCPServers["aven"].Args
		}
	}
	if mcpCmd == "" {
		return "", fmt.Errorf("no aven MCP server in %v", args)
	}
	rec, _ := json.Marshal(mcpArgs)
	os.WriteFile(filepath.Join(dir, "mcp-args.json"), rec, 0o600)
	cmd := exec.Command(mcpCmd, mcpArgs...)
	in, _ := cmd.StdinPipe()
	out, _ := cmd.StdoutPipe()
	cmd.Stderr = os.Stderr
	if err := cmd.Start(); err != nil {
		return "", err
	}
	defer cmd.Wait()
	defer in.Close()
	br := bufio.NewReader(out)
	call := func(msg string) (map[string]any, error) {
		if _, err := io.WriteString(in, msg+"\n"); err != nil {
			return nil, err
		}
		line, err := br.ReadBytes('\n')
		if err != nil {
			return nil, err
		}
		var resp map[string]any
		return resp, json.Unmarshal(line, &resp)
	}
	if _, err := call(`{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"fake","version":"1"}}}`); err != nil {
		return "", err
	}
	io.WriteString(in, `{"jsonrpc":"2.0","method":"notifications/initialized"}`+"\n")
	resp, err := call(fmt.Sprintf(`{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":%q,"arguments":{}}}`, tool))
	if err != nil {
		return "", err
	}
	res, _ := resp["result"].(map[string]any)
	content, _ := res["content"].([]any)
	if len(content) == 0 {
		return "", fmt.Errorf("no content in %v", resp)
	}
	text, _ := content[0].(map[string]any)["text"].(string)
	if res["isError"] == true {
		return "", fmt.Errorf("tool error: %s", text)
	}
	return text, nil
}

package chat

import (
	"encoding/json"
	"fmt"
	"net/url"
	"path"
	"regexp"
	"sort"
	"strings"
	"unicode/utf8"

	avenv1 "github.com/tiennt235/aven/daemon/gen/aven/v1"
)

// summaryRunes bounds the argument in a tool's one-line summary.
const summaryRunes = 80

// claudeTool describes a Claude Code tool call: one line for the chat
// ("Edited remote.go", "Ran go test ./...") and the call in full.
func claudeTool(name string, in map[string]any) *avenv1.ChatTool {
	t := &avenv1.ChatTool{Name: name}
	file := str(in, "file_path", "notebook_path", "path")
	switch name {
	case "Bash", "BashOutput":
		cmd := str(in, "command")
		t.Summary, t.Input = "Ran "+oneLine(cmd), cmd
		if cmd == "" {
			t.Summary = "Read a command's output"
		}
	case "Read":
		t.Summary, t.Input = "Read "+base(file), file
	case "Edit":
		t.Summary = "Edited " + base(file)
		t.Input = file + "\n" + diff(str(in, "old_string"), str(in, "new_string"))
	case "MultiEdit":
		t.Summary = "Edited " + base(file)
		var b strings.Builder
		b.WriteString(file)
		if edits, ok := in["edits"].([]any); ok {
			for _, e := range edits {
				if m, ok := e.(map[string]any); ok {
					b.WriteString("\n" + diff(str(m, "old_string"), str(m, "new_string")))
				}
			}
		}
		t.Input = b.String()
	case "Write":
		t.Summary, t.Input = "Wrote "+base(file), file+"\n"+str(in, "content")
	case "NotebookEdit":
		t.Summary, t.Input = "Edited "+base(file), file+"\n"+str(in, "new_source")
	case "Grep":
		t.Summary, t.Input = "Searched for "+oneLine(str(in, "pattern")), joinArgs(in)
	case "Glob":
		t.Summary, t.Input = "Listed "+oneLine(str(in, "pattern")), joinArgs(in)
	case "LS":
		t.Summary, t.Input = "Listed "+base(file), file
	case "WebFetch":
		u := str(in, "url")
		t.Summary, t.Input = "Fetched "+shortURL(u), u+"\n"+str(in, "prompt")
	case "WebSearch":
		t.Summary, t.Input = "Searched the web for "+oneLine(str(in, "query")), str(in, "query")
	case "Task", "Agent":
		t.Summary = "Ran a sub-agent: " + oneLine(str(in, "description", "subagent_type"))
		t.Input = str(in, "prompt")
	case "TodoWrite":
		t.Summary, t.Input = "Updated the to-do list", todos(in)
	case "ExitPlanMode":
		t.Summary, t.Input = "Proposed a plan", str(in, "plan")
	case "AskUserQuestion":
		t.Summary, t.Input = "Asked a question", questions(in)
	case "KillShell", "KillBash":
		t.Summary, t.Input = "Stopped a background command", joinArgs(in)
	default:
		label := name
		// mcp__server__tool: "tool (server)".
		if p := strings.Split(name, "__"); len(p) == 3 && p[0] == "mcp" {
			label = p[2] + " (" + p[1] + ")"
		}
		t.Summary, t.Input = "Used "+label, joinArgs(in)
		if a := firstArg(in); a != "" {
			t.Summary += ": " + oneLine(a)
		}
	}
	return t
}

// codexTool describes a Codex tool call; raw is its arguments as sent.
func codexTool(name string, in map[string]any, raw string) *avenv1.ChatTool {
	t := &avenv1.ChatTool{Name: name}
	switch name {
	case "shell", "exec_command", "container.exec", "local_shell":
		cmd := command(in["command"])
		if cmd == "" {
			cmd = command(in["cmd"])
		}
		t.Summary, t.Input = "Ran "+oneLine(cmd), cmd
	case "apply_patch":
		patch := str(in, "input", "patch")
		t.Summary, t.Input = "Edited "+patchFiles(patch), patch
	case "update_plan":
		t.Summary, t.Input = "Updated the plan", plan(in)
	case "write_stdin":
		t.Summary, t.Input = "Typed into a running command", str(in, "chars")
	case "view_image":
		t.Summary, t.Input = "Viewed "+base(str(in, "path")), str(in, "path")
	default:
		t.Summary, t.Input = "Used "+name, raw
		if a := firstArg(in); a != "" {
			t.Summary += ": " + oneLine(a)
		}
	}
	return t
}

// str is the first of keys that holds a non-empty string.
func str(in map[string]any, keys ...string) string {
	for _, k := range keys {
		if s, ok := in[k].(string); ok && s != "" {
			return s
		}
	}
	return ""
}

// firstArg is the most telling argument of an unknown tool.
func firstArg(in map[string]any) string {
	if s := str(in, "command", "cmd", "file_path", "path", "pattern", "url", "query", "description", "name"); s != "" {
		return s
	}
	keys := make([]string, 0, len(in))
	for k := range in {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if s, ok := in[k].(string); ok && s != "" && len(s) < 200 {
			return s
		}
	}
	return ""
}

func joinArgs(in map[string]any) string {
	if len(in) == 0 {
		return ""
	}
	b, err := json.MarshalIndent(in, "", "  ")
	if err != nil {
		return ""
	}
	return string(b)
}

// command renders a command: a string, or an argv list where
// ["bash", "-lc", "ls"] becomes its script.
func command(v any) string {
	switch x := v.(type) {
	case string:
		return x
	case []any:
		var parts []string
		for _, e := range x {
			if s, ok := e.(string); ok {
				parts = append(parts, s)
			}
		}
		if len(parts) == 3 && (parts[1] == "-lc" || parts[1] == "-c") {
			return parts[2]
		}
		return strings.Join(parts, " ")
	}
	return ""
}

var patchFileRE = regexp.MustCompile(`(?m)^\*\*\* (?:Update|Add|Delete) File: (.+)$`)

// patchFiles names the files an apply_patch patch touches: "a.go",
// "a.go and b.go", "a.go and 3 more".
func patchFiles(patch string) string {
	var names []string
	seen := map[string]bool{}
	for _, m := range patchFileRE.FindAllStringSubmatch(patch, -1) {
		if n := base(strings.TrimSpace(m[1])); !seen[n] {
			seen[n] = true
			names = append(names, n)
		}
	}
	switch len(names) {
	case 0:
		return "files"
	case 1:
		return names[0]
	case 2:
		return names[0] + " and " + names[1]
	}
	return fmt.Sprintf("%s and %d more", names[0], len(names)-1)
}

// diff renders an edit as removed and added lines.
func diff(old, new string) string {
	var b strings.Builder
	for _, l := range strings.Split(old, "\n") {
		if old != "" {
			b.WriteString("- " + l + "\n")
		}
	}
	for _, l := range strings.Split(new, "\n") {
		if new != "" {
			b.WriteString("+ " + l + "\n")
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

func todos(in map[string]any) string {
	list, _ := in["todos"].([]any)
	var b strings.Builder
	for _, e := range list {
		m, _ := e.(map[string]any)
		mark := "[ ]"
		switch str(m, "status") {
		case "completed":
			mark = "[x]"
		case "in_progress":
			mark = "[~]"
		}
		b.WriteString(mark + " " + str(m, "content") + "\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

func plan(in map[string]any) string {
	list, _ := in["plan"].([]any)
	var b strings.Builder
	if e := str(in, "explanation"); e != "" {
		b.WriteString(e + "\n")
	}
	for _, e := range list {
		m, _ := e.(map[string]any)
		mark := "[ ]"
		switch str(m, "status") {
		case "completed":
			mark = "[x]"
		case "in_progress":
			mark = "[~]"
		}
		b.WriteString(mark + " " + str(m, "step") + "\n")
	}
	return strings.TrimRight(b.String(), "\n")
}

func questions(in map[string]any) string {
	list, _ := in["questions"].([]any)
	var b strings.Builder
	for _, e := range list {
		m, _ := e.(map[string]any)
		b.WriteString(str(m, "question") + "\n")
		opts, _ := m["options"].([]any)
		for _, o := range opts {
			om, _ := o.(map[string]any)
			b.WriteString("- " + str(om, "label") + "\n")
		}
	}
	return strings.TrimRight(b.String(), "\n")
}

// base is a path's last element.
func base(p string) string {
	if p == "" {
		return "a file"
	}
	return path.Base(strings.ReplaceAll(p, "\\", "/"))
}

func shortURL(u string) string {
	p, err := url.Parse(u)
	if err != nil || p.Host == "" {
		return oneLine(u)
	}
	return oneLine(p.Host + strings.TrimSuffix(p.Path, "/"))
}

// oneLine is s's first line, at most summaryRunes runes, "…" when cut.
func oneLine(s string) string { return oneLineN(s, summaryRunes) }

// oneLineN is s's first line, at most n runes, "…" when cut.
func oneLineN(s string, summaryRunes int) string {
	s = strings.TrimSpace(s)
	cut := false
	if i := strings.IndexByte(s, '\n'); i >= 0 {
		s, cut = strings.TrimSpace(s[:i]), true
	}
	if utf8.RuneCountInString(s) > summaryRunes {
		s, cut = string([]rune(s)[:summaryRunes]), true
	}
	if cut {
		s += "…"
	}
	return s
}

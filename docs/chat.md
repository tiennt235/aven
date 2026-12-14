# Agent chat view

Status: 2026-12-14. An agent session shown as a conversation instead of a
terminal, for Claude Code and Codex agents. Built for the phone (the web
client over Tailscale), where driving a TUI is hard; on desktop it is an
option on the agent tab.

## Same session, not a copy

The daemon on the machine running the agent owns it; the Mac app, a phone
and Telegram are clients of the same terminal.

- **Reading** comes from the CLI's own transcript on that machine, never
  from the screen: Claude Code's session JSONL (the path its hooks give,
  `Agent.transcript_path`), Codex's rollout in `$CODEX_HOME/sessions`
  (default `~/.codex/sessions`). Codex names no file to Aven, so the daemon
  takes the first rollout in the agent's cwd that started at or after the
  agent (10 s slack).
- **Writing** is `write_session` with `submit` (`sessions.Manager.Submit`:
  text, a pause, Enter), into the same terminal. What is typed in the Mac's
  terminal shows up in the chat once the CLI records it.
- **Questions and permission prompts**: while the agent needs input
  (`Agent.status` NEEDS_INPUT from its hooks), the daemon reads the
  terminal's screen for the prompt's numbered choices (the same parser the
  Telegram bridge uses). Pressing one types its number. The hooks then
  move the agent on, and every client's buttons go away.

## Daemon calls (proto/aven/v1/chat.proto)

| Call | Answer |
|---|---|
| `watch_agent_chat{agent_id, limit}` | stream of `agent_chat`: the newest `limit` messages (default 200) and the state, then the messages added or changed and the state when it changed |
| `read_agent_chat{agent_id, before_index, limit}` | `agent_chat` with older messages |

Messages have an index; a later frame with the same index replaces the
message (a tool's result arrived, another text block of the same reply).
`replace` says the agent moved to another transcript (Claude Code `/clear`,
a restart): drop what you hold. The state carries the status and its
detail, the terminal session, the running step (the last tool call
without a result), the prompt's options, `draft` (text typed into the
terminal and not sent, from the input clients sent) and the sub-agent
count. Agents of other kinds answer FAILED_PRECONDITION. The calls are
routed by `ClientFrame.machine` like every other call, so a remote
machine's daemon reads its own transcripts. Paired devices may use them:
they read an agent's output and lead to input, which a paired device's
terminal already does.

## Reading transcripts

- Incremental: the daemon keeps the offset of the last complete line and
  reads only what was appended; a partial last line is read again once it
  ends. A file replaced or cut shorter is read again from the start.
- Watches of one transcript share a reader (the phone and the Mac read it
  once). Each watch checks the file's size every 300 ms (a stat) and
  follows the agent's events at once.
- Unknown record types and lines that do not parse are skipped. Lines over
  1 MB are decoded only when they can hold a message.
- Tool calls become one line each ("Edited remote.go", "Ran go test ./...",
  "Ran a sub-agent: Find callers", "Used create_pull_request (github)"),
  with the call and its result (8 KB each) for the expanded view.
- Skipped: thinking, sub-agent sidechains, meta records, slash-command
  output and the context Codex injects (environment, AGENTS.md). Slash
  commands show as "/model opus", `!` commands as "!ls".

# Agents drive Aven: the `aven` CLI

Status: design, 2026-12-11. Agents running in Aven terminals create worktrees,
start other agents, read and type into terminals, and coordinate workers
through messages, the way a coordinator drives workers through Orca's CLI.

## Entry points

- `avend <group> …` with groups `worktree`, `terminal`, `agent`,
  `orchestration`, `skills` (plus `avend cli <group> …`).
- `aven` on PATH in every Aven terminal: a shim in `<data>/shims` (next to
  `xdg-open` / `open`) that runs `AVEN_SOCKET=<socket> avend cli "$@"`. It is
  only a client: `aven` with no arguments prints help, never starts a daemon.
- The client talks to the daemon at `AVEN_SOCKET` (else the default socket)
  over the local socket only. Caller identity is `AVEN_SESSION_ID` (every
  Aven terminal) and `AVEN_AGENT_ID` (agent terminals). The socket is
  same-user only, so identity is a label for policy and history, not
  authentication: anything the CLI does, the user's own UI can do too.
- Output: short human text by default; `--json` prints the response object
  (protobuf JSON, camelCase fields) on stdout. Errors go to stderr with exit
  status 1 (`{"error":{"code":"...","message":"..."}}` with `--json`).

## Commands

Selectors: a worktree is an id (`wt_…`), its directory name, its branch, or
a path inside it; `current` (default where it applies) is the caller's own
worktree. A project is an id or its name. A terminal is a session id, an
agent id (its terminal), or `current`.

### worktree
| Command | Flags | Result |
|---|---|---|
| `worktree list` | `--project P` | worktrees (all projects when omitted) |
| `worktree create` | `--project P` (default: caller's project) `--name N` (required) `--branch B` (default N) `--base REF` (default project base) `--no-setup` | Worktree; runs the project's setup like the app unless `--no-setup` |
| `worktree remove` | `<sel>` `--force` `--delete-branch` | refuses the main checkout, the caller's own worktree (always), and without `--force` one with uncommitted changes or a branch not merged into the project base |

### terminal
| Command | Flags | Result |
|---|---|---|
| `terminal list` | `--worktree W` | sessions |
| `terminal read` | `<term>` `--lines N` (default 50) | last N lines, ANSI stripped |
| `terminal send` | `<term>` `--text T` `--enter` (or `--no-enter`; default enter) | types text, then Enter after 150 ms (agent TUIs treat a fast trailing CR as part of a paste) |
| `terminal wait` | `<term>` `--for exit\|quiet\|regex` `--pattern RE` `--quiet-ms N` (default 3000) `--timeout S` (default 600) | exit status 0 when met, 2 on timeout; `--json` prints `{met, reason, exitCode}` |
| `terminal close` | `<term>` | kills the session |

### agent
| Command | Flags | Result |
|---|---|---|
| `agent list` | `--worktree W` `--mine` | agents (`--mine`: started by the caller) |
| `agent status` | `<agent>` | one agent |
| `agent start` | `--worktree W` (default current) `--kind K` \| `--profile P` `--prompt T` \| `--prompt-file F` | Agent (ids of agent and session) |
| `agent stop` | `<agent>` | ok |

### orchestration
| Command | Flags | Result |
|---|---|---|
| `orchestration worker-start` | `--spec-file F` (or `--spec T`) `--task-title T` `--worktree new\|current\|<sel>` (default new) `--name N` `--base-branch B` `--project P` `--agent claude-code\|codex\|<kind>\|<profile>` (default claude-code) | Dispatch with worktree and worker agent ids |
| `orchestration send` | `--to <dispatch\|agent\|session>` `--subject S` `--body B` | message |
| `orchestration ask` | `--question Q` | question to the caller's coordinator; the answer arrives as a notice |
| `orchestration reply` | `--id <message>` `--body B` | reply to the message's sender |
| `orchestration worker-done` | `--summary S` `[--report PATH]` `[--failed]` | settles the caller's dispatch, notifies its coordinator |
| `orchestration check` | `--wait` `--timeout S` `--all` | unread messages for the caller (marks them read; `--all` includes read) |
| `orchestration list` | | dispatches the caller started (or all, from a non-agent shell) |
| `orchestration stop` | `<dispatch>` | stops the worker agent; dispatch STOPPED |

### skills
`skills list`, `skills get aven-cli|orchestration` print the guides built
into this avend, so the text always matches the binary.

## Wire protocol

One new call carries every action that changes something, so policy,
limits and the action log live in one place (`daemon/internal/orchestration`):

```
agent_command(AgentCommandRequest{caller{session_id, agent_id}, oneof command{
  create_worktree, remove_worktree, start_agent, stop_agent,
  terminal_send, kill_session, worker_start, send_message, check_messages,
  list_dispatches, stop_dispatch }})
```
Answered with the existing bodies (`worktree`, `agent`, `ok`) or the new
`dispatch`, `dispatch_list`, `orchestration_message`,
`orchestration_message_list`. Reads use the existing calls (`list_projects`,
`list_worktrees`, `list_sessions`, `list_agents`, `read_session_tail`,
`attach_session` for exit).

For the UI: `list_dispatches`, `list_orchestration_messages`,
`mark_orchestration_messages_read`, `get_orchestration_settings`,
`set_orchestration_settings`, `get_agent_skills`, `install_agent_skill`
(target claude-code | codex, install or remove), and events
`dispatch_upserted`, `orchestration_message_upserted`. All additive:
`version.Protocol` stays.

Shapes (protobuf JSON):
```
Dispatch { id "dsp_…", coordinatorAgentId, coordinatorSessionId, workerAgentId,
  worktreeId, taskTitle, spec, status RUNNING|DONE|FAILED|STOPPED, summary,
  reportPath, depth, createdAtUnixMs, updatedAtUnixMs }
OrchestrationMessage { id "msg_…", dispatchId, type MESSAGE|QUESTION|REPLY|
  WORKER_DONE|ESCALATION|SYSTEM, fromAgentId, fromSessionId, toAgentId,
  toSessionId, subject, body, replyTo, reportPath, read, createdAtUnixMs }
```
`Agent.parent_agent_id` records which agent started an agent.

## Worker start

1. Policy (below), then the worktree: `new` creates `<name>` (default: the
   task title as a slug plus 4 random characters) in the caller's project
   from `--base-branch` (default the project base) with setup on; `current`
   is the caller's worktree; anything else is a selector.
2. The agent starts there with prompt = preamble + spec. The preamble gives
   the task title and dispatch id and tells the worker to finish with one
   `aven orchestration worker-done --summary …`, to use `ask` for blocking
   questions and to end its turn after `ask`/`worker-done`.
3. The dispatch is recorded RUNNING. If the worker's process ends before
   `worker-done`, the dispatch becomes FAILED ("worker exited without
   reporting") and the coordinator gets a SYSTEM message. `stop_agent` on a
   worker (CLI or UI) makes it STOPPED.

## Message delivery

A message is stored, published (`orchestration_message_upserted`), and the
recipient gets a notice in its terminal:

- Agent terminal (claude-code, codex, gemini, …): when the agent is IDLE,
  avend types `You have N orchestration message(s). Run \`aven orchestration
  check\`.` and Enter, which starts the agent's next turn. While it works or
  waits on a permission prompt, the notice waits; it goes out on its next
  IDLE. One notice per batch: a new notice only after a new message arrived
  since the last one.
- Plain shell (no agent): the notice is written to the terminal's output
  only (scrollback and viewers), never typed as a command.

The UI lists messages in the Inbox and shows a worktree's workers (title,
agent, status, Stop) under its row.

## Limits and policy

- Settings › Agents › "Let agents start worktrees and agents"
  (`allow_agent_actions`, per machine, kept by that machine's daemon):
  default on for the host, off for a remote daemon (`avend serve --remote`,
  which `avend proxy` starts) until the user turns it on for that machine.
  Off refuses every changing command; reads, `check`, `send`, `ask`,
  `reply` and `worker-done` still work.
- Free memory, not a fixed worker count: a new worker is refused while the
  machine's available memory (MemAvailable on Linux, free + inactive +
  speculative pages on macOS, the figures of the machine stats panel) is
  below `min_free_memory_bytes`, default 2 GiB, a setting in Settings ›
  Agents. The error names both numbers: "Not starting a worker: 1.4 GB
  free, below the 2.0 GB threshold (Settings › Agents)". 0 turns the check
  off.
- `max_workers`: an optional hard cap on RUNNING dispatches per
  coordinator, unset (0) by default.
- Depth: a worker's depth is its coordinator's + 1; at most 2.
- `worktree remove` never removes the caller's worktree, even with --force.
- Every agent command is logged (slog and the `agent_actions` table: time,
  caller, command, target, result).
- Remote coordinators drive their own machine only; cross-machine dispatch
  is not in this version.

## Skill install

`install_agent_skill` writes, only when the user clicks it in Settings ›
Agents:
- Claude Code: `~/.claude/skills/aven-cli/SKILL.md` and
  `~/.claude/skills/aven-orchestration/SKILL.md`, short stubs that say to run
  `aven skills get <name>`. Refuses to overwrite a SKILL.md Aven did not
  write (no Aven marker line).
- Codex: a block between `<!-- aven:begin -->` and `<!-- aven:end -->` in
  `~/.codex/AGENTS.md` (created if missing); the rest of the file is kept
  byte for byte. Remove deletes only that block (and the file if it was the
  only content and Aven created it).
Nothing else is written; agents are the user's CLIs, no model API calls.

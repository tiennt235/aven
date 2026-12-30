# Agents drive Aven: the `aven` CLI

Status: design, 2026-12-11. Agents running in Aven terminals create worktrees,
start other agents, read and type into terminals, and coordinate workers
through messages, the way a coordinator drives workers through Orca's CLI.

## Entry points

- `avend <group> …` with groups `project`, `worktree`, `terminal`, `agent`,
  `orchestration`, `board`, `skills`, `access`, `telegram`, `daemon` (plus
  `avend cli <group> …`).
- `aven` on PATH in every Aven terminal: a shim in `<data>/shims` (next to
  `xdg-open` / `open`) that runs `AVEN_SOCKET=<socket> avend cli "$@"`. It is
  only a client: `aven` with no arguments prints help, never starts a daemon.
- The client talks to the daemon at `AVEN_SOCKET` (else the default socket)
  over the local socket only. Inside an Aven terminal the caller is that
  terminal (`AVEN_SESSION_ID`, with `AVEN_SESSION_TOKEN`) and its agent
  (`AVEN_AGENT_ID`); outside one it is the user. See Caller identity below.
- Output: short human text by default; `--json` prints the response object
  (protobuf JSON, camelCase fields) on stdout. Errors go to stderr with exit
  status 1 (`{"error":{"code":"...","message":"..."}}` with `--json`).

## Caller identity

Every Aven terminal gets three variables: `AVEN_SESSION_ID`, `AVEN_AGENT_ID`
(agent terminals only) and `AVEN_SESSION_TOKEN`, 32 random bytes made when
the terminal starts. `aven` sends all three with every command that goes
through `agent_command`; the daemon believes a terminal or agent identity
only with that terminal's token:

- The token must be the one of the `AVEN_SESSION_ID` terminal (or, for an
  `AVEN_AGENT_ID` alone, of that agent's terminal), and `AVEN_AGENT_ID`
  must be the agent running in it.
- A claim with a missing or wrong token is refused ("not believed to be
  terminal ses_…: AVEN_SESSION_TOKEN is missing or does not match it"). It
  is never taken for the user: a process that sets `AVEN_AGENT_ID` to
  someone else's gets an error, not a quieter identity.
- A terminal's token ends with it: once Aven forgets the terminal, its
  variables identify nobody.
- With neither `AVEN_SESSION_ID` nor `AVEN_AGENT_ID` set, `aven` is the
  user (below).

The token lives in the daemon's memory and in the terminal's environment.
It is never logged, never in a `Session` a client sees, and never sent
over remote access. An in-place upgrade (`upgrade_daemon`) carries it in
the hand-off state file (0600, read once and removed, like the scrollback
in it), so agents keep their identity across upgrades.

Terminals started by a daemon from before tokens have no
`AVEN_SESSION_TOKEN`, and a running process's environment cannot be
changed. When such a terminal is handed over to this version, the daemon
marks it legacy in memory and believes its `AVEN_SESSION_ID` /
`AVEN_AGENT_ID` without a token, as before. That gap closes as those
terminals end; every terminal started since has a token.

What the token is not: the socket is same-user only, and any process of
that user can read another's environment (`/proc/<pid>/environ` on Linux,
`ps eww` on macOS) or talk to the socket directly with the calls the app
uses. The token keeps an agent from acting as another terminal or agent by
setting variables (a mistake, or a prompt injection telling it to), and
makes the identity in the Inbox, the project graph and `agent_actions`
mean what it says. It is not a sandbox against a hostile program running
as the user.

## Outside an Aven terminal: the user

In a plain terminal, a script, a cron job or a CI hook on the same machine,
`aven` (or `avend cli`) acts as the user: the human who owns Aven, not an
agent. It needs the daemon's socket: the default one, or `AVEN_SOCKET`.
The `aven` shim is in `<data>/shims` (`~/.aven/shims/aven`); outside Aven
terminals it is not on PATH, so call it by path or run `avend cli`.

| Command | As the user |
|---|---|
| `orchestration send --to <agent\|terminal\|dispatch>` `--subject S` `--body B` `[--type message\|question]` | to any agent or terminal on the machine, as the user may type into any of them in the app; a dispatch means its worker. `--to` is required. Not limited by "Let agents start worktrees and agents" |
| `orchestration reply --id <msg> --body B` | to an agent's reply to one of the user's messages |
| `orchestration check [--wait] [--all]` | replies to the user's messages |
| `orchestration list [--all]` | every dispatch on the machine |
| `project list`, `worktree list`, `terminal list`, `terminal read`, `terminal log`, `terminal wait`, `agent list`, `agent status`, `skills` | as in a terminal (`current` has no meaning outside one) |
| `board list`, `board add`, `board close`, `board answer`, `board dismiss` | the user's own board; not limited by the switch |
| everything else: `worker-start`, `ask`, `worker-done`, `orchestration stop`, `agent start` / `stop`, `terminal send` / `open` / `close`, `worktree create` / `remove`, `project add` | refused: "run this inside an Aven terminal, or use the app" |

The agent's notice says who wrote: `You have 1 orchestration message from
the user. Run \`aven orchestration check\`.` (or `…, 1 from the user` among
others), and its `check` prints `message from the user`. An agent answers
with `aven orchestration reply --id <msg>`; the reply goes to the user: the
app shows it in Notifications ("Replied to you", opening the agent's
terminal) and `aven orchestration check` outside a terminal prints it. The
project graph draws the user's messages and the replies on the You node.
Messages from the user carry `from_user`, replies to the user `to_user`
(`OrchestrationMessage`), and the interaction `INTERACTION_SOURCE_USER`.

The user caller is accepted over the local socket only; paired devices and
Telegram keep their own calls. Examples:

```sh
# Hand a finding to the agent working on the updater
~/.aven/shims/aven orchestration send --to agt_123 --subject "Updater never retries" \
  --body "$(cat ~/notes/updater-no-retry.md)"
# A cron job waits up to 10 minutes for the answer
~/.aven/shims/aven orchestration check --wait --timeout 600 --json
```

## Commands

Selectors: a worktree is an id (`wt_…`), its directory name, its branch, or
a path inside it; `current` (default where it applies) is the caller's own
worktree. A project is an id, its name, or an absolute path in its main
checkout. A terminal is a session id, an
agent id (its terminal), or `current`.

### project
| Command | Flags | Result |
|---|---|---|
| `project list` | | name, id and path of every project |
| `project add` | `<path>` `--name N` (default the repository's directory name) | Project: the git repository containing the path (relative to where `aven` runs), or the project already there, unchanged. A path outside a repository is refused; `init_git` is not offered. Same switch as `worktree create` |

### worktree
| Command | Flags | Result |
|---|---|---|
| `worktree list` | `--project P` | worktrees (all projects when omitted) |
| `worktree create` | `--project P` (default: caller's project) `--name N` (required) `--branch B` (default N) `--base REF` (default project base) `--no-setup` | Worktree; runs the project's setup like the app unless `--no-setup`. Without `--json` a second line says that no agent runs there and how to start one (`worker-start --worktree ...`) |
| `worktree remove` | `<sel>` `--force` `--delete-branch` | refuses, even with `--force`, the main checkout, the caller's own worktree, its coordinator's worktree, and a worktree with an open terminal or a running agent (the user closes those in Aven); without `--force` also one with uncommitted changes or a branch not merged into the project base. The guide tells agents to ask the user first |

### terminal
| Command | Flags | Result |
|---|---|---|
| `terminal list` | `--worktree W` | sessions |
| `terminal open` | `--worktree W` (default current) `--cmd C` `--title T` `--cwd DIR` `--keep` | Session: a shell in the worktree with the caller's terminal as its parent (placement below); `--cmd` (one line) is typed into it with Enter, and the shell stays after it ends; `--cwd` (relative to where `aven` runs) must be inside the worktree, symlinks followed. It closes by itself when the shell exits 0 (below); `--keep` keeps it. Same switch and free-memory guard as `agent start`; at most 8 live terminals opened per caller terminal |
| `terminal read` | `<term>` `--lines N` (default 50) `--raw` | the last N lines of the screen as the user sees it (below); `--raw`: the raw output with escape sequences stripped instead. `--json` adds `rendered` and `altScreen` |
| `terminal log` | `<term>` | the absolute path of the terminal's plain-text log (below); `--json` prints `{path, bytes, rotated}`. Fails with NOT_FOUND for a terminal without one (a user's terminal, an agent's, or a log deleted after 7 days) and FAILED_PRECONDITION for a live terminal that keeps none |
| `terminal send` | `<term>` `--text T` `--enter` (or `--no-enter`; default enter) | types text, then Enter as a write of its own after a pause (250 ms, longer for long text, at most 1 s; agent TUIs treat a CR that arrives with a paste as part of it). Into a program that enabled bracketed paste, the text goes inside paste markers |
| `terminal wait` | `<term>` `--for exit\|quiet\|regex` `--pattern RE` `--quiet-ms N` (default 3000) `--timeout S` (default 600) | exit status 0 when met, 2 on timeout; `--json` prints `{met, reason, exitCode}`. Regex matching below |
| `terminal close` | `<term>` (`current`: the caller's own) | closes the session: its tab goes in every client. Only the caller's own terminal and ones it or its descendants opened (Close only your own); an agent's terminal stops the agent, as `agent stop` does (its tab stays). On `current` it prints "Closing this terminal" and exits 0; the terminal ends 500 ms later |

**What `terminal read` shows.** The daemon replays the session's buffered
output (its newest 1 MiB) through a terminal emulator sized to the session
and returns the screen: what the user sees in Aven, as plain text. On the
main screen that is the visible rows plus scrollback above them (N lines
are asked for, capped at 2,000); while a full-screen program (vim, htop,
Codex) is on the alternate screen, only that screen. Trailing spaces and
blank lines are trimmed; wide characters (CJK, emoji) take one place in the
text. Stripping escapes from the raw bytes, as `--raw` does, works for
programs that print lines but turns a TUI that draws with cursor moves
(Claude Code puts words in place with column moves) into fragments. A
daemon too old to render answers with raw output, and `read` strips it.
When the buffer no longer holds the session's start, the replay starts at
the first escape or line break, and a program that switched to the
alternate screen before that point shows on the main screen.

**What `terminal wait --for regex` matches.** Output that arrives after the
wait starts, two ways: the new bytes as written, escapes stripped (as
before), and the rendered screen with 200 lines of scrollback, rendered at
most every 250 ms while output comes. The screen holds text from before the
wait, so a screen match counts only when the pattern matches more often
than it did at the start (or at its fewest since), so text that was
already showing does not end the wait.

**When to open a terminal.** `terminal open` is for long-running processes
the user benefits from watching: dev servers, watch builds, log tails, a
REPL the user may type into. Wait for one to be ready with `terminal wait
--for regex --pattern "…"`. Anything whose output the agent needs to reason
about (tests, builds, lint, migrations, one-off commands) runs in the
agent's own shell tool, because its output then comes back to the agent
directly instead of through `read`'s screen of the last lines.

**The log of an opened terminal (`terminal log`).** Every terminal opened
with `terminal open` (`CreateOptions.Log`) writes its whole output as plain
text to `<data dir>/logs/sessions/<session id>.log` (`~/.aven/...` or
`$AVEN_HOME/...`, on the terminal's machine), so the agent searches it with
its own Read/Grep tools after the scrollback (2 MiB) has moved on or the
terminal has closed. User terminals and agent terminals keep none.

- Plain text, written as output arrives (`daemon/internal/termlog`): escape
  sequences are stripped by a streaming stripper that keeps its state
  across writes (a sequence split between two reads is still removed);
  other control characters but tab are dropped; trailing spaces trimmed;
  invalid UTF-8 replaced. A carriage return followed by more text starts
  the line over, so a progress bar redrawn thousands of times leaves its
  last state as one line. A line goes to the file when it ends (newline),
  or at 64 KiB; the line in progress is written when the terminal exits.
- Capped: once the file would pass 50 MiB it moves to `<id>.log.1`
  (replacing an older one) and a new `<id>.log` starts, so the newest 50 to
  100 MiB are kept. Directory mode 0700, files 0600.
- Kept 7 days after the last write: avend deletes older logs (with their
  `.1`) when it starts and daily, except those of running terminals.
- A hand-off (`upgrade_daemon`) carries the log with the session: the new
  daemon reopens the file and keeps appending, starting from the line the
  old one held unwritten.
- `read_session_log {session_id}` answers `session_log {path, bytes,
  rotated}`; it also finds the log of a terminal the daemon has forgotten
  (one that closed by itself).

### agent
| Command | Flags | Result |
|---|---|---|
| `agent list` | `--worktree W` `--mine` | agents (`--mine`: started by the caller) |
| `agent status` | `<agent>` | one agent |
| `agent start` | `--worktree W` (default current) `--kind K` \| `--profile P` `--prompt T` \| `--prompt-file F` `--keep` `--name N` (its title in lists and notifications) | Agent (ids of agent and session); the same limits as a worker (depth, free memory, cap). Arguments, `skip_permissions`, `instant` and `cwd` are refused: what an agent runs unattended follows the machine's Settings › Agents and the user's agents (profiles) |
| `agent stop` | `<agent>` \| `current` | stops it. Another agent's tab stays, with who stopped it (Closing); `current` closes its own. Only the caller itself and agents it or its descendants started. `current` prints "Closing this terminal". Not for finished or idle agents (Finished workers stay open) |

### orchestration
| Command | Flags | Result |
|---|---|---|
| `orchestration worker-start` | `--spec-file F` (or `--spec T`) `--task-title T` `--worktree new\|current\|<sel>` (default new) `--name N` `--base-branch B` `--project P` `--agent claude-code\|codex\|<kind>\|<profile>` (default claude-code) `--keep` | Dispatch with worktree and worker agent ids |
| `orchestration send` | `--to <dispatch\|agent\|session>` `--subject S` `--body B` | message; only to the caller's coordinator (or the agent that started it) and its workers (or the agents it started) |
| `orchestration ask` | `--question Q` | question to the caller's coordinator; the answer arrives as a notice |
| `orchestration reply` | `--id <message>` `--body B` | reply to the message's sender; only to a message sent to the caller |
| `orchestration worker-done` | `--summary S` `[--report PATH]` `[--failed]` | settles the caller's dispatch, notifies its coordinator |
| `orchestration check` | `--wait` `--timeout S` `--all` | unread messages for the caller (`--all` includes read). It reads them with `peek`, prints them, and only then marks them read (`mark_orchestration_messages_read`), so a check killed before printing loses nothing. Subject, body and report path are printed with escape sequences and C0/C1 control characters removed (newline and tab kept) |
| `orchestration list` | | dispatches the caller started (or all, from a non-agent shell) |
| `orchestration stop` | `<dispatch>` | stops the worker agent; dispatch STOPPED. Its tab stays, with who stopped it (Closing). Only dispatches the caller coordinates (or whose worker it started, or is). Not for finished or idle workers (Finished workers stay open) |

### board
What waits on the user, not on agents: docs/board.md.

| Command | Flags | Notes |
|---|---|---|
| `board list` | `--mine` `--project P` `--no-project` `--done` | open items; `--mine`: from the caller's chat or handed to it, with the user's answers |
| `board add` | `<title>` `--kind decision\|action\|question\|follow-up` `--body T` / `--body-file F` `--priority P1\|P2\|P3` `--blocking` / `--not-blocking` `--blocks T` `--project P` / `--no-project` `--duplicate-of ITEM` | linked to the caller's chat; a decision or question marks the caller as waiting unless `--not-blocking`; `--duplicate-of`: the same point as an open item, for the user to merge |
| `board close` | `<item>` `--resolution T` | items from the caller's chat, handed to it, or of agents it started |
| `board answer` | `<item>` `--text T` | the user, or for items of agents the caller started |
| `board dismiss` | `<item>` | the user only: not needed; an agent waiting for it is told to decide itself, and `board add` refuses that title from it afterwards |

### skills
`skills list`, `skills get aven` print the guide built into this avend, so
the text always matches the binary. The older names `aven-cli` and
`orchestration` print the same guide.

### access
`access status|enable|disable|pair|devices|revoke`: remote access for the
phone and web companions on the machine the command runs on, for a remote
without an Aven window: docs/remote-access.md. The calls are local only,
and `enable`, `pair` and `revoke` need a terminal on stdin, so agents
cannot run them.

### telegram
`telegram status|setup|pair|unpair|enable|disable`: the machine's Telegram
bot (docs/telegram.md). Local only; `setup`, `pair`, `unpair` and `enable`
need a terminal on stdin, so agents cannot run them.

### daemon
`daemon status|upgrade`: the machine's own avend. `status` needs nothing;
`upgrade` needs a terminal on stdin, so agents cannot run it. See "Update
a machine's daemon from a shell" below.

## Update a machine's daemon from a shell

The app updates a remote's daemon when it connects with a newer build
(an in-place hand-off when terminals run there). To update one without
waiting for the app, for example a Coder workspace, run on that machine:

```
$ aven daemon status
Version:     v0.5.54 (protocol 1, linux/arm64)
PID:         81234, up 3 h 12 min
Binary:      /home/coder/.aven/bin/avend-v0.5.54
Socket:      /home/coder/.aven/run/avend.sock
Sessions:    4 live terminals (2 running an agent)
Hand-off:    none since the daemon started

$ aven daemon upgrade --release latest
Downloading avend-linux-arm64 from v0.5.56 (17.6 MB)...
Checked against SHA256SUMS.txt; avend linux-arm64 extracted.
Installed /home/coder/.aven/bin/avend-v0.5.56
Upgrade the Aven daemon on delulu from v0.5.54 to v0.5.56:
  binary    /home/coder/.aven/bin/avend-v0.5.56
  sessions  4 live terminals (2 running an agent)
The daemon hands off in place: the same process execs the new build, so terminals are kept, with the shells and agents running in them. Clients (the app, phones, aven) reconnect by themselves.
Continue? [y/N] y
Handing off to v0.5.56 (4 live sessions carried over)
Daemon v0.5.56 is up (pid 81234, same process).
```

Without an Aven terminal there is no `aven` on PATH: run the daemon's
binary instead, `~/.aven/bin/avend-<version> daemon status` (any avend
works as the client).

- `aven daemon status [--json]`: version, protocol, OS/arch, pid, uptime
  (since the last start or hand-off), the binary it runs as, the socket,
  live terminals and the last hand-off with what it could not carry over.
- `aven daemon upgrade --binary PATH [--yes]`: runs `PATH version --json`
  and refuses a build the daemon would refuse: another OS or arch, an
  older version, an older protocol, or one that reads no hand-off state.
  It installs a copy as `<data>/bin/avend-<version>` (the app's name for
  it; kept when the same bytes are there already), prints what it is
  about to do and asks, then calls `upgrade_daemon` with that path. After
  the reply every connection drops; it polls `get_info` on fresh
  connections for up to 15 s and prints the build that answers. A daemon
  that does not come back, or comes back as the old build (the hand-off
  failed, with the reason from `last_handoff.lost`), is an error that
  names the log, `<data>/logs/avend.log`.
- `aven daemon upgrade --release vX.Y.Z|latest [--yes]`: the same with a
  binary from Aven's GitHub release (`latest`: the newest published one,
  pre-releases included). It reads the public API without a token and
  prefers the release's standalone `avend-linux-<arch>` asset (added to
  release.yml for the Linux targets); older releases, and macOS, take it
  from the smallest `Aven-<v>-mac-<arch>.zip`, at
  `Aven.app/Contents/Resources/bin/<os>-<arch>/avend`. The asset must
  match the release's `SHA256SUMS.txt`. Downloads go to a temporary
  directory under `<data>/tmp` (not /tmp, which can be small), removed
  afterwards.

Safeguards:
- `upgrade` refuses without a terminal on stdin, `--yes` included, like
  `aven access enable`: an agent's tool call has none, so no agent
  upgrades the daemon unnoticed.
- `upgrade_daemon` is local only: paired devices (phones, the web
  client) cannot call it, and the router does not forward it.
- Linux and macOS only: on a Windows host the command refuses (the app
  updates its daemon there).
- A daemon from before in-place upgrades answers UNIMPLEMENTED; the
  command says so and leaves it running. Moving it to the new build then
  means a restart, which ends its terminals: the app does that once
  nothing runs there.
- Any refusal by the daemon (a binary it will not take, terminals that
  would not pause) leaves the old build serving; the message is printed.

## Wire protocol

One new call carries every action that changes something, so policy,
limits and the action log live in one place (`daemon/internal/orchestration`):

```
agent_command(AgentCommandRequest{caller{session_id, agent_id, session_token, user}, oneof command{
  create_worktree, remove_worktree, start_agent, stop_agent,
  terminal_send, kill_session, open_terminal, add_project, worker_start, send_message,
  check_messages, list_dispatches, stop_dispatch,
  add_board_item, close_board_item, answer_board_item,
  dismiss_board_item }})
```
Answered with the existing bodies (`project`, `worktree`, `agent`, `ok`) or the new
`dispatch`, `dispatch_list`, `orchestration_message`,
`orchestration_message_list`. Reads use the existing calls (`list_projects`,
`list_worktrees`, `list_sessions`, `list_agents`, `read_session_tail`,
`attach_session` for exit).

For the UI: `list_dispatches`, `list_orchestration_messages`,
`mark_orchestration_messages_read`, `get_orchestration_settings`,
`set_orchestration_settings`, `get_agent_skills`, `install_agent_skill`
(target claude-code | codex, install or remove), and events
`dispatch_upserted`, `orchestration_message_upserted`. All additive:
`version.Protocol` stays. `set_orchestration_settings` and
`install_agent_skill` are local only (`rpc.IsLocal`), like the remote
access calls: a paired device cannot turn the switch on or install the
skill.

Shapes (protobuf JSON):
```
Dispatch { id "dsp_…", coordinatorAgentId, coordinatorSessionId, workerAgentId,
  worktreeId, taskTitle, spec, status RUNNING|DONE|FAILED|STOPPED, summary,
  reportPath, depth, createdAtUnixMs, updatedAtUnixMs }
OrchestrationMessage { id "msg_…", dispatchId, type MESSAGE|QUESTION|REPLY|
  WORKER_DONE|ESCALATION|SYSTEM, fromAgentId, fromSessionId, toAgentId,
  toSessionId, subject, body, replyTo, reportPath, read, createdAtUnixMs,
  fromUser, toUser }
```
`Agent.parent_agent_id` records which agent started an agent.
`Session.parent_session_id` records which terminal asked for a session
(`terminal open`, `agent start`, `worker-start --worktree current`): the
caller's `AVEN_SESSION_ID`, kept only when it is a live session in the
same worktree as the new one, else empty. A restarted agent's new session
has none (it takes the ended tab's place).

## Placement beside the caller

An agent's new terminal or agent appears next to the agent that asked, in
every client, without the user arranging anything. Each device applies
the rule to its own layout (`aven.layout`) the first time it sees the
session; one that already has a place in that layout keeps it, and a
session without a parent opens as a plain new tab, as before.
`placeChild` in `packages/ui/src/layout/tree.ts` implements it.

For a parent P (the tab group holding the caller's terminal):
- The first child opens in a new group to the right of P: `[P | C1]`.
- Later children stack below the previous sibling in that right column:
  `[P | (C1 / C2 / C3)]`, equal heights.
- Recursive: a child of C1 goes right of C1: `[P | ((C1 | G1) / C2)]`.
  A sibling goes below the previous sibling together with its
  descendants, also when they came first and share P's row
  (`[P | C1 | G1]` then C2 gives `[P | ((C1 | G1) / C2)]`), at every
  depth.
- Siblings the user closed or moved: the column of the first surviving
  child still beside P is used; a new sibling goes below the last child
  still in it. With none left, the child opens right of P again.
- A split that would make a group smaller than the layout minimum (160px
  wide, 96px tall) is not made: the child opens as a tab in the nearest
  child group, else in P's group.
- The new pane takes neither focus nor the keyboard; its tab gets the new
  tab emphasis and a polite announcement. On phones it is one more group
  in the group switcher.

## Closing: children close by themselves, agents close only their own

- Auto-close. A session with a parent terminal (`terminal open`, `agent
  start`, `worker-start --worktree current`) opened without `--keep` has
  `Session.auto_close`. When its process exits 0, avend forgets it 1 s
  after the exit (watchers, `terminal wait --for exit` and clients see the
  exit first) and publishes `session_removed`: its tab leaves every
  client's layout and its group collapses (`normalize`). A non-zero exit or
  a signal of its own keeps it, exit bar and code included, so the user
  sees why. Terminals the user opened have no parent and never close by
  themselves.
- Closed on purpose. A session someone closes or stops deliberately goes
  too, whatever its exit code (129 from SIGHUP included) and with or
  without `--keep`: `terminal close` on a terminal, an agent stopping
  itself, a stop from a terminal that runs no agent (the user at a shell),
  and the app's Stop (`kill_session` without forget, `stop_agent`). The
  session records it: `Session.ended_by` CLOSED (EXITED when the process
  ended on its own), and `aven terminal list` leaves such sessions out, so
  agents do not report them as left behind.
- Stopped by another agent. `agent stop`, `orchestration stop` or `terminal
  close` from one agent on another ends it the same way (`ended_by`
  CLOSED, out of `aven terminal list`), but avend keeps the session, with
  or without `auto_close`, and records `Agent.stopped_by_agent_id` and
  `stopped_at_unix_ms` (cleared on restart). Its tab stays with "Stopped by
  <agent> in <project> · <worktree>", Resume conversation, Restart and
  Close tab, so the user does not have to look for it. A second `terminal
  close` from an agent is refused with `ERROR_CODE_FAILED_PRECONDITION`;
  stopping it again does nothing. `worktree remove` stops nothing: it is
  refused while an agent or terminal runs there.
- Close yourself. `terminal close current` (or the caller's own session or
  agent id) and `agent stop current` are allowed: the daemon answers
  first and ends the terminal `SelfCloseDelay` (500 ms) later, so the
  `aven` process in it prints "Closing this terminal" and exits 0. A
  worker that stops itself before `worker-done` leaves its dispatch
  STOPPED, as `stop_agent` always did: send `worker-done` first, then
  close. The guide tells agents to do this only when the user asks.
- Close only your own. Over `agent_command` (any terminal or agent calling
  `aven`), `terminal close`, `agent stop` and `orchestration stop` succeed
  only on the caller itself and on what descends from it: a session whose
  parent terminal, agent, starting agent (`parent_agent_id`) or
  dispatch coordinator chain reaches the caller. Anything else is refused
  with `ERROR_CODE_PERMISSION_DENIED` "this terminal was not opened by you;
  close it in Aven" ("this agent was not started by you; stop it in Aven"
  for agents, "dispatch … was not started by you" for dispatches). The UI
  and paired devices use their own calls (`kill_session`, `stop_agent`,
  `stop_dispatch`) and close anything.
- Not gated by ownership yet: `terminal send` types into any terminal
  (the user's included) and `worker-start --worktree <sel>` starts a worker
  in any worktree. `orchestration send` already follows dispatch
  relations; `worktree remove` has its own guards.
- Finished workers stay open. The guide tells a coordinator never to stop a
  worker because it finished or is idle, nor to make room for another one in
  the same worktree: the user may want to read its chat or go on with it.
  It stops one only when the user asks, or when it is stuck or misbehaving
  and the user agreed, and it removes a worktree only with the user's OK.
  An agent does not close itself when its work is done either, only when the
  user asks. Helper shells it opened may still be closed.
  This is guidance; the daemon does not enforce it. The cost: an idle worker
  keeps its process and memory until the user closes it with ×.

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
4. A daemon restart ends every terminal, and `agents.New` marks the live
   agents ERROR "ended by restart" without an event. At startup
   orchestration settles each RUNNING dispatch whose worker agent is not
   live any more: FAILED, summary "Ended by restart: …", a SYSTEM message
   to the coordinator, and out of the caps. A worker that is still live
   (sessions handed over in place, should the daemon ever do that) keeps
   its dispatch RUNNING.

## Message delivery

A message is stored, published (`orchestration_message_upserted`), and the
recipient gets a notice in its terminal:

- Agent terminal (claude-code, codex, gemini, … that Aven started): when
  the agent is IDLE, avend types `You have N orchestration message(s). Run
  \`aven orchestration check\`.` (with `from the user` when the user sent
  them, above) and Enter, which starts the agent's next
  turn. While it works or waits on a permission prompt, the notice waits;
  it goes out on its next IDLE. One notice per batch: a new notice only
  after a new message arrived since the last one.
- The user's draft comes first: no notice is typed while the user typed
  into that terminal in the last 10 s, or typed text after their last
  Enter / Ctrl-C / Ctrl-U (a draft Enter would submit). The notice is
  retried later; the message is in the Inbox meanwhile.
- Codex and Gemini have no hooks: their IDLE means the output went quiet,
  which a long tool call looks like too. Their notice waits until they have
  been IDLE 5 s.
- Anything else (a plain shell, `claude` run by hand in it, an agent of
  kind shell): nothing is written into the terminal, its output included,
  since Aven does not know what program reads it. Such a coordinator waits
  with `aven orchestration check --wait`; `worker-start` says so when the
  caller is not an agent Aven started, and the Inbox shows the message.

The UI lists messages in the Inbox and shows a worktree's workers (title,
agent, status, Stop) under its row.

## Limits and policy

- Settings › Agents › "Let agents start worktrees and agents"
  (`allow_agent_actions`, per machine, kept by that machine's daemon):
  default on for the host, off for a remote daemon (`avend serve --remote`,
  which `avend proxy` starts) until the user turns it on for that machine.
  Off refuses every changing command and `send` to a worker; reads,
  `check`, `ask`, `reply`, `worker-done` and messages to the coordinator
  still work.
- Free memory, not a fixed worker count: a new worker is refused while the
  machine's available memory (MemAvailable on Linux, free + inactive +
  speculative pages on macOS, the figures of the machine stats panel) is
  below `min_free_memory_bytes`, default 2 GiB, a setting in Settings ›
  Agents. The error names both numbers: "Not starting a worker: 1.4 GB
  free, below the 2.0 GB threshold (Settings › Agents)". 0 turns the check
  off.
- `max_workers`: an optional hard cap per coordinator, unset (0) by
  default: the live agents it started (workers and `agent start`) when it
  is an agent, its RUNNING dispatches when it is a plain terminal.
- These limits apply to `worker-start` and `agent start` alike, checked
  and recorded under one lock, so concurrent starts cannot pass the cap
  together. `terminal open` has the switch and the free-memory check
  ("Not starting a terminal: …") and its own cap: at most 8 live
  terminals opened by one caller terminal, against loops that keep
  opening them.
- Depth: the number of agents above an agent along `parent_agent_id` (0
  for one the user started); a new agent's is its starter's + 1, at most 2.
  Following the agents, not the dispatches, means `agent start` cannot
  nest past it either.
- Messages follow dispatch relations: an agent messages its coordinator
  (or the agent that started it) and its workers (or the agents it
  started), never any other agent. With the switch off, messages that
  direct a worker (`send` to a worker) are refused like other changes;
  `ask`, `reply`, `worker-done` and messages to the coordinator go on.
- `worktree remove` never removes the caller's or its coordinator's
  worktree, nor one where a terminal is open or an agent runs, even with
  --force.
- Every agent command is logged (slog and the `agent_actions` table: time,
  caller, command, target, result; `caller_user` marks the user's).
- Remote coordinators drive their own machine only; cross-machine dispatch
  is not in this version.

## Skill install

`install_agent_skill` writes, only when the user clicks it in Settings ›
Agents:
- Claude Code: `~/.claude/skills/aven/SKILL.md`, a short stub that says to
  run `aven skills get aven`. Refuses to overwrite a SKILL.md Aven did not
  write (no Aven marker line). Install and remove also delete the two skills
  it replaced, `aven-cli` and `aven-orchestration`, if they carry the marker.
- Codex: a block between `<!-- aven:begin -->` and `<!-- aven:end -->` in
  `~/.codex/AGENTS.md` (created if missing); the rest of the file is kept
  byte for byte. When Aven creates the file, the block records it
  (`<!-- aven:created-file -->`). Remove deletes only that block, and the
  file only when Aven created it and nothing but whitespace is left; a
  user's file, whitespace-only or not, stays.
- A symlinked target (dotfiles) is followed: the link's target is written
  and the link stays. A link that does not resolve is refused.

`get_agent_skills` reports a skill from another build, or the two older
skills, as `outdated`; Settings then offers **Update**. When the daemon
starts (also after an upgrade) it updates outdated skills itself, and never
installs one that is missing. A daemon with `AVEN_HOME` set skips this.
Agent profiles that name an older skill read as `aven`.

The stub's description says which work calls for the skill (work in another
repo or worktree, splitting work, handing a task to another agent), because
an agent decides from it alone whether to read the guide.

Nothing else is written; agents are the user's CLIs, no model API calls.

## Agent sandboxes and permissions

- Codex runs commands in a sandbox. Its default `workspace-write` sandbox
  turns network access off, which may also block `aven`'s connection to
  the daemon's socket (`cannot reach the Aven daemon`). To allow it, set
  `network_access = true` under `[sandbox_workspace_write]` in
  `~/.codex/config.toml`, or approve the command when Codex asks to run it
  outside the sandbox. Aven does not change Codex's settings.
- Allowlisting `aven *` (or `Bash(aven:*)`) in an agent's permission
  settings lets that agent create and remove worktrees, start agents and
  type into terminals without asking the user each time. The switch,
  limits and guards above still apply, but nothing else stops it: allow
  only the read commands (`aven worktree list`, `aven terminal read`,
  `aven orchestration check`, …) unless you want that.

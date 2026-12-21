# Agent chat view

Status: 2026-12-21. An agent session shown as a conversation instead of a
terminal, for Claude Code and Codex agents. Built for the phone (the web
client over Tailscale), where driving a TUI is hard, and the default view of
those agents on every device since.

## Chat or terminal

- An agent tab opens as the chat on desktop and phone. One toggle button at
  the right end of the pane's tab strip (`chat/ViewToggle.tsx`) shows the
  other view: "Terminal" in the chat, "Chat" in the terminal; on phones the
  icon alone, 44px wide, named "Show <tab> as a terminal". Plain shells and
  other kinds have no chat and no toggle. A bot's head carries the same
  button.
- The choice is per session and per device: a tab switched to the terminal
  stays the terminal across reloads (localStorage `aven.agentViews`, only
  terminal choices are kept). A worktree view drops the entries of its
  sessions that are gone; past 200 entries the oldest go.
- Both views stay mounted: the terminal keeps its stream while the chat
  shows. Hidden, it sends no size, so it never takes the PTY; shown again it
  claims the PTY at its own size, as any shown terminal does.
- Focus follows the switch: the chat's composer (not on touch screens,
  where focus opens the keyboard) or the terminal. A chat shown counts as
  watching the agent, like its terminal, so notices skip it.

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
- **Images** pasted, dropped or picked in the composer are scaled in the
  renderer (long edge at most 2000 px, under about 5 MB, PNG or JPEG), then
  `attach_chat_image` writes each to
  `~/.aven/attachments/<session>/<random>.<ext>` on the agent's machine
  (0600, directory 0700, 8 MB each, at most 8 a message, PNG/JPEG/GIF/WebP by
  their first bytes). `send_agent_chat` then types each path as a bracketed
  paste (`ESC[200~<path>ESC[201~`), a short pause after each (the CLI reads
  the file and shows "[Image #1]"), then the text and Enter as `Submit` does.
  Only paths in that session's attachment folder are accepted. Files older
  than 7 days are removed daily. Tested live with Claude Code; Codex accepts
  pasted image paths the same way but is untested.
- **Model, effort, permissions** come from the transcript: Claude Code's
  `api-request` records of the main thread (`params.model`,
  `output_config.effort`) and its `permission-mode` records; Codex's
  `turn_context` (model, effort). `set_agent_chat_mode` changes them for
  Claude Code only, while it is idle with no prompt and no draft: it types
  `/model <name>` and `/effort <level>`, and presses Shift+Tab, reading the
  screen's mode line after each press, until the asked mode shows. Claude Code
  saves `/model` and `/effort` as its default for new sessions (the popover
  says so). Claude Code 2.1.353 cycles manual → accept edits → auto; plan is
  not in that cycle and is refused with a message. Codex shows its values,
  read-only.
- **Questions and permission prompts**: while the agent needs input
  (`Agent.status` NEEDS_INPUT from its hooks), the daemon reads the
  terminal's screen for the prompt's numbered choices (the same parser the
  Telegram bridge uses). Pressing one types its number. The hooks then
  move the agent on, and every client's buttons go away.

## What the chat shows

- **Menus without numbers** (Claude Code's "Trust this folder?"): a cursor
  line, its siblings at the same column and an "enter to confirm" hint
  under them read as a menu. Number keys do nothing there, so each option
  carries the keys that pick it (`ChatOption.keys`: arrows from the cursor,
  then Enter); the chat and Telegram type those.
- The user's messages are bubbles on the right; the agent's prose runs full
  width in a 760px column. Thinking is not shown.
- Consecutive tool calls are one card: "Worked for 1m 12s · 6 steps" with
  counts per kind ("Read 2 · Searched 1 · Edited 2 · Ran 1"). The newest
  card is open on desktop; older cards and every card on phones fold to the
  header, a failed step staying in view. A row opens to its detail: a
  coloured diff with +/− counts (Edit, Write, MultiEdit, Codex
  `apply_patch`), the command and its output cut to 10 lines with "Show
  all" (Bash, Codex `exec_command`), an image thumbnail (an image result).
  A sub-agent (Task/Agent) is a row with a bot mark and its own step count
  and run time.
- While the agent works, a status line under the log says what it does now
  ("Running pnpm test · 0:24"); the step running is not also a row.
- A question or permission prompt docks above the composer, its choices in
  the CLI's own words; a tap types the number. Typing a message picks the
  choice that takes words ("No, and tell Claude what to do differently")
  first.
- Notices Claude Code wrote as user turns (a background task finished, an
  automatic continuation, a slash command) are one quiet centred line,
  never the user's bubble.
- Scrolling follows the output only while the reader is at the end; scrolled
  up, a "Jump to latest" (or "New messages") pill shows.

## The composer

- Desktop: Enter sends, Shift+Enter is a new line, Esc stops while the agent
  works. Touch screens: Return is a new line, the Send button sends.
- While the agent works and nothing is typed, Send is Stop (tooltip
  "Stop (Esc)"), which types Escape.
- Images: paste, drag and drop, or the attach button (phones: the photo
  picker). The renderer cuts each to a 2000px long edge and under ~5 MB
  (`chat/chatImages.ts`), shows them as removable thumbnails, and sends the
  bytes through the client (the preload bridge on desktop); at most 8 per
  message.
- Under the text, "Opus 5.5 · Medium" (model and effort; the word "effort"
  is only in its accessible name) opens a popover: Model (Opus, Sonnet,
  Haiku), Effort (Low to Max) and Permissions (Ask, Edits, Auto, Plan).
  Disabled while the agent works or a prompt is open; applies from the next
  message. Codex shows its model and reasoning effort read-only.

## Images

- Transcript images (a Claude Code tool result or user message image block;
  Codex `input_image` and `view_image`) stream as references
  (`ChatImage`: part, media type, decoded size, pixel size from the header).
  The bytes stay in the transcript: `read_chat_image` reads that line again
  and decodes the part. The UI fetches an image when its thumbnail shows,
  and a click opens it full size (Esc closes; Open original, Save).
- Sending: `attach_chat_image` writes each image on the agent's machine to
  `~/.aven/attachments/<session>/<random>.<ext>` (0600; PNG, JPEG, GIF or
  WebP by magic bytes; at most 8 MB). `send_agent_chat` then pastes each path
  as its own bracketed paste (`ESC[200~<path>ESC[201~`) followed by
  `Submit`'s pause, then the text and Enter. Claude Code 2.1.348 turns a
  pasted image path into "[Image #1]" (verified). Codex does the same per its
  source (`normalize_pasted_path`); untested live. The daemon removes
  attachment folders older than 7 days.

## Model, effort and permission mode

- Read from the transcript: Claude Code's main-thread `api-request` records
  (`params.model`, `params.output_config.effort`) and its permission-mode
  records; Codex's `turn_context` (model, reasoning effort).
- `set_agent_chat_mode` (Claude Code only) types `/model <name>` and
  `/effort <level>` into the terminal, and presses Shift+Tab (`ESC[Z`) while
  reading the status line until it shows the wanted permission mode;
  FAILED_PRECONDITION when the mode is not in that CLI's cycle (plan or auto
  may be off). bypassPermissions is "Skip permissions": in Claude Code's
  cycle only when it was started with `--dangerously-skip-permissions` (Aven's
  default) or `--allow-dangerously-skip-permissions`; `AgentChatState.
  skip_permissions_unavailable` says when it is not, from the agent's skip
  flag and argv (a profile's `extra_args` are not checked), and the picker
  shows it disabled with that reason. A change shows at once and holds until the transcript records
  its own values. Refused while the agent works or needs input.

## Daemon calls (proto/aven/v1/chat.proto)

| Call | Answer |
|---|---|
| `watch_agent_chat{agent_id, limit}` | stream of `agent_chat`: the newest `limit` messages (default 200) and the state, then the messages added or changed and the state when it changed |
| `read_agent_chat{agent_id, before_index, limit}` | `agent_chat` with older messages |
| `read_chat_image{agent_id, index, part}` | `chat_image_data{media_type, data}`: an image's bytes, read again from its transcript line (at most 12 MB) |
| `attach_chat_image{agent_id, data}` | `chat_attachment{path, media_type}`: the file written for the next message |
| `send_agent_chat{agent_id, text, attachments}` | ok: pastes the attachment paths, then the text and Enter |
| `set_agent_chat_mode{agent_id, model, effort, permission_mode}` | ok, or FAILED_PRECONDITION with the reason (working, a prompt open, a draft, a mode not in the cycle) |
| `read_chat_image{agent_id, index, part}` | `chat_image_data`: media type and bytes; NOT_FOUND when gone |
| `attach_chat_image{agent_id, data}` | `chat_attachment`: the saved file's absolute path on the agent's machine |
| `send_agent_chat{agent_id, text, attachments}` | empty; pastes the attachments' paths, then the text and Enter |
| `set_agent_chat_mode{agent_id, model, effort, permission_mode}` | empty; drives the CLI (Claude Code only) |

Messages have an index; a later frame with the same index replaces the
message (a tool's result arrived, another text block of the same reply).
`replace` says the agent moved to another transcript (Claude Code `/clear`,
a restart): drop what you hold. The state carries the status and its
detail, the terminal session, the running step (the last tool call
without a result), the prompt's options, `draft` (text typed into the
terminal and not sent, from the input clients sent) and the sub-agent
count, and the model, effort and permission mode. Agents of other kinds answer FAILED_PRECONDITION. The calls are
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
  commands show as "/model opus", `!` commands as "!ls", as system lines.
- Claude Code user records with `promptSource: "system"` or an `origin.kind`
  (task notifications) are `CHAT_ROLE_SYSTEM`: "Background command "Watch
  CI" completed (exit code 0)".
- A compaction is one `CHAT_ROLE_SYSTEM` message with `compaction` set
  (trigger, tokens before and after, summary), shown as a divider
  ("Conversation compacted · 369k → 23k tokens") with the summary behind
  "Show summary". Claude Code writes a `system` record with subtype
  `compact_boundary` and `compactMetadata` (trigger, preTokens, postTokens),
  then the summary as a `user` record with `isCompactSummary` (checked with
  2.1.335); the summary loses its opening line, system-reminder blocks and
  the instructions to the model after it. Codex: a `compacted` rollout item
  with `message` (UNVERIFIED: from Codex's sources, no rollout with one on
  hand).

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
  shows. Hidden, it sends no size, so it never takes the PTY, and keeps
  xterm at the PTY's own size (`Session.cols`/`rows`, from the first byte
  replayed on): the program draws for that size, and at another its cursor
  moves would land in wrong cells. Shown again it claims the PTY at its own
  size, as any shown terminal does; at an unchanged size the agent gets no
  resize and redraws nothing.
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
  A transcript is read whole once, then only what is added
  (`chat/reader.go`; the first read decodes on every core with image data
  cut out, `chat/decode.go`). The daemon keeps it for 2 h after the last
  client stops watching (16 transcripts at most), so a chat shown again or a
  machine that reconnects gets its first frame at once. One frame holds at
  most 4 MB of messages.
- **What the chat has later than the terminal**, by the CLI's design: a
  reply shows when Claude Code writes the finished block, not as it streams;
  a message queued while it works shows when the turn takes it in.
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
- **Claude Code's questions** (AskUserQuestion, one to four in a call): the
  status detail holds only the first question, so `daemon/internal/chat/ask.go`
  matches the screen with the call still open in the transcript. Under the
  line of tabs ("Ask  Word ✔   Agent   Submit"), the question and its
  options say which one is on, or that it is the review page. Words and
  descriptions come from the call, since the screen wraps them; marks, the
  cursor and the review's answers come from the screen
  (`AgentChatState.question`). With the cursor in "Type something else" a
  digit is a letter, so options then carry arrow keys. In a multi-select a
  digit checks an option and `next_keys` go on. The screen is read again
  right after a key. Screens recorded from 2.1.358 are in
  `daemon/internal/chat/testdata/ask`.
- **A digit is not a draft**: picking a choice types a digit without Enter,
  which counted as unsent text. While a question is up `draft` is true only
  for words waiting in its free-text choice, and after a prompt the flag is
  cleared when the input line was empty before it.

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
  first. A call with several questions shows the one the terminal is on,
  its place ("Question 2 of 3 · Agent") and what was answered. The terminal
  shows answers only on its review page: until then an answer given in this
  client is named ("Word: Dismiss"), any other reads "Word: answered".
- Notices Claude Code wrote as user turns (a background task finished, an
  automatic continuation) are one quiet centred line, never the user's
  bubble. A slash command the CLI ran is a command row: the command line,
  then its output on a faint panel (see "Slash commands").
- Scrolling follows the output only while the reader is at the end; scrolled
  up, a "Jump to latest" (or "New messages") pill shows.

File paths in the conversation are links when the file exists on the agent's machine: in what
the agent and the user wrote, and in the Read, Edited and Wrote rows. The app sends the paths it
finds to the worktree's daemon (`resolve_paths` in `proto/aven/v1/files.proto`), which looks from
the agent's folder, then the worktree's root, then for the one file with that name. Relative paths
never leave the worktree; an absolute path may, as in the Files tab. A daemon without the call
gives no links. See DESIGN.md, File links.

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
  is only in its accessible name) opens a popover: Model (the CLI's own
  list, see "The model list"), Effort (Low to Max) and Permissions (Ask, Edits, Auto, Plan).
  Disabled while the agent works or a prompt is open; applies from the next
  message. Codex shows its model and reasoning effort read-only.
- **"/" menu**: "/" at the start of the text lists the agent's slash commands
  above the composer (`list_chat_commands`, asked once per chat): name,
  description, and where it comes from ("skill", "plugin", "project",
  "user", "claude.ai", Codex "prompt"; nothing for built-ins). Filtered as
  you type like the CLI: a name that starts with the text first, then a word
  of the name ("review" finds `/security-review`), then the description.
  Up/Down move, Enter or Tab picks, Esc closes it until the word changes,
  a click picks; rows are 44px on phones. A pick leaves "/name " in the
  text and Enter sends it, with or without arguments.
- **"@" picker**: "@" anywhere opens the agent folder's files and folders
  (`find_files` under `Agent.cwd`, the same search as "Go to file…"), a
  folder whose name starts with the text first. A pick inserts `@path `
  (`@"a b/c.md" ` when it has spaces), which Claude Code and Codex read as
  a file reference.
- **Context ring** beside Send: an arc for the share of the context window
  in use (`AgentChatState.context_tokens` of `context_window`), grey, then
  warning from 70%, danger within 10 points of the auto-compact point
  (window less `autocompact_buffer`) or from 90%. Accessible name "Context
  41% used". Hover (desktop, 250 ms) or a click or tap opens a popover:
  tokens used of the window, free, where it auto-compacts, the model, and
  the plan's 5-hour and weekly use with reset times (`get_usage`, the
  status bar's figures, for this agent's CLI). "Compact now" asks first,
  then sends `/compact`; "Open /usage" copies Claude Code's `/usage` panel
  into the chat (see "Panels in the chat"). Both are disabled while the agent works, a prompt is
  open or the terminal holds a draft. Before the first reply it says
  "Context use shows after the agent's next reply."
- **A draft in the terminal** is known from what was typed there. Text
  deleted again leaves no trace in that, so while Claude Code's draft is
  pending the daemon looks at its input line on screen; empty twice in a row
  (1 s apart, nothing typed since) means no draft.

### Footer items

After the model, the composer shows what Claude Code's footer shows, each
only when it exists (`chat/ComposerStatus.tsx`; `footer.go`, `shells.go`):

- **PR #193** opens the pull request on GitHub, coloured by its state when
  Aven tracks it for the worktree. The URL is the transcript's `pr-link`
  record, else the page of that number in the `origin` repository.
- **● 2 shells** lists the shells running in the background: command,
  description, how long, the last line of output. **Output** shows the end
  of the file Claude Code writes it to (64 KB, read every 2 s while it runs).
- **9 artifacts** lists the claude.ai artifacts this conversation published,
  newest first, with Open.

The counts come from the footer (the agent's screen, read every couple of
seconds; no model request), the details from the transcript. A footer cut
by a narrow terminal keeps what was last known of the part cut off. A shell the
transcript says ended is gone at once, whatever the footer still says. What the
footer counts and the transcript does not name is said as "1 more, listed
only in the terminal". Claude Code's ⧉ N counts the distinct artifacts published since
its process started, so after a resume the chat, which lists the whole
conversation's, can show more. Codex shows none of these.

**Stop** asks, then drives Claude Code's own list as "↓ to manage" does:
Down, Enter, to the shell's row, its page (checked against the command
before `x`), Esc to close. It works while the agent works, and starts no
turn; killing the process would, as Claude Code then tells the model that it
failed. It refuses, typing nothing, when the terminal has unsent text, a
prompt or a panel open, and presses no `x` when the list does not have the
shell. Of shells with the same command it tells which by their order; two started
together (parallel calls) cannot be told apart there, so either may be the
one that stops, and the list then shows the one still running.
Checked with Claude Code 2.1.358 (`TestRealClaudeStopShell`, run by hand
with `AVEN_REAL_CLAUDE_DIR`).

## Slash commands

Claude Code runs slash commands itself; what they leave in the transcript
differs, so the chat handles them by kind (`ChatCommandInfo.kind`, from the
daemon's built-in table checked against Claude Code 2.1.353's own "/" list;
custom commands and skills are prompts):

| Kind | Commands (examples) | Transcript | In the chat |
|---|---|---|---|
| Prompt | skills, custom commands, `/init`, `/code-review`, `/goal` | the command line, then a turn | sent; a command row, then the agent's reply |
| Output | `/context`, `/add-dir`, `/diff`, `/copy`, `/rename`, `/recap` | a `local_command` record and its stdout | sent; a command row with the output (`/context`: its markdown tables, details folded) |
| Panel, read-only (`snapshot`) | `/usage`, `/cost`, `/status`, `/stats`, `/help` | nothing: a panel on the terminal screen waits for keys | not sent as text: the daemon opens it, copies it from the screen and closes it (`run_agent_chat_panel`); a command row with the panel's text (see "Panels in the chat") |
| Panel, interactive | `/config`, `/mcp`, `/permissions`, `/hooks`, `/memory`, `/login`, `/plugin`, `/agents`, `/resume` without a session | nothing: an interactive panel on the terminal screen waits for keys | sent, then the pane switches to the terminal, and the chat says "/config opened in the terminal · Esc there closes it" with Show terminal and Dismiss |
| Session | `/clear`, `/compact`, `/exit`, `/branch`, `/fork` | `/clear` starts a new transcript (the SessionStart hook moves the agent to it, or the next prompt's when that one was lost, the chat follows with `replace`); `/compact` writes a compaction | sent; `/compact` shows as the compaction divider |

Aven answers two itself instead of typing them (Claude Code agents):
`/model` and `/effort` without arguments open the model and effort popover
(the CLI's picker would wait for keys). With an argument (`/model sonnet`)
they are sent.

`/doctor` is a prompt in Claude Code 2.1.353 (it starts a turn), not a
panel. `/cost` and `/stats` are not in its "/" menu but run: `/cost` opens
the Usage tab with the session's cost first, `/stats` the Stats tab.

A panel command given arguments that it takes (`/autocompact 300k`) is
sent without switching. A slash command does not show a "Sent" bubble:
its command row appears once the CLI records it; only a failure to type it
shows ("Not sent").

## Panels in the chat

Claude Code's panels draw over its prompt: a rule of `▔`, often a tab
header ("Settings  Status   Config   Usage   Stats"), the body, then key
hints ending "esc to close". They record nothing in the transcript, and
text typed while one is open goes to the panel and is lost.

- **Copying a read-only panel** (`run_agent_chat_panel {agent_id, command}`
  → `ChatPanel {command, text, cut, at_unix_ms}`; only commands the list
  marks `snapshot`): the daemon types the command, reads the screen every
  `ModeStep` (400 ms) until the panel shows, has finished loading ("✢
  Loading your Claude Code stats…", "✻ Scanning local sessions…") and
  reads the same twice (at most 25 reads), copies it, presses Esc and waits
  for the prompt (a second Esc if the panel stays). The text runs from the
  line under the `▔` rule (the tab header is kept) to the line above the
  hints (left out); trailing blanks, the common indent and the `↑`/`↓`
  scroll marks are removed. A panel taller than the terminal (no hints on
  the screen; `/usage` at 120x40) is read in pages: Page Down until the
  hints show (at most 12), each page joined where it repeats the end of
  the last (figures that tick between reads, "4m 27s", are matched as
  numbers). If paging does not reach the end, `cut` is set and the row
  says "Cut: taller than the terminal." with Show terminal. Refused while
  the agent works or asks, when the terminal holds unsent text, and for
  Codex.
- **In the chat**: a command row (`CommandRow.tsx`): the command, "From the
  terminal · 3:04 PM", and the text in the code font so the bars (`█▌┃`)
  and columns line up, cut to 10 lines with "Show all". While it is read
  the row says "Reading it from the terminal…"; a refusal says "Not shown:
  …" with Show terminal and Dismiss.
- **Kept**: the daemon keeps the last 20 panels per agent in memory and
  sends them with `watch_agent_chat` (`AgentChat.panels`: all of them on
  the first frame, with `replace`, and when one is added). The chat places
  each panel before the first transcript item written after it, so the
  rows survive switching tabs and reloading the view; a daemon restart
  drops them.
- **Never typing into an open panel**: `send_agent_chat` (every chat
  message goes through it, with or without images) and
  `set_agent_chat_mode` read the screen first. A panel (the `▔` rule below
  the last input line, or a last line holding "esc to close" / "esc to go
  back") is closed with Esc and the prompt waited for (about 1 s, then a
  second Esc for a settings page); if it stays, the call fails with
  FAILED_PRECONDITION "a panel is open in the terminal; close it there
  (Esc)", and the chat shows "Not sent: …". Prompts the chat answers are
  left alone: nothing is checked while the agent needs input, and the trust
  and permission menus ("enter to confirm · esc to cancel", "Esc to cancel
  · Tab to amend") are not panels. Option buttons type their keys
  directly, as before.
- **A message not recorded**: a sent message the transcript has not
  recorded after 15 s, while the agent is not working, shows "Not recorded
  yet · it may be waiting in the terminal" with Show terminal instead of
  "Sent · waiting for the agent to record it". The chat does not read the
  screen for this (a queued message while the agent works is normal and
  gets no hint).

Screens recorded from Claude Code 2.1.353 at 120x40 and 100x30 are in
`daemon/internal/chat/testdata/panels`; `TestRealClaudePanels` drives the
installed CLI when `AVEN_REAL_CLAUDE_DIR` names a folder it trusts.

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

### The model list

The picker names no version of its own: `AgentChatState.models` carries what
Claude Code offers (`daemon/internal/chat/models.go`).

- **Source**: Claude Code draws its `/model` menu from a catalog it fetches
  for the logged-in account, refreshes about hourly while used, and keeps in
  `<config dir>/cache/model-catalog/<organization>-<hash>-cc.json` (seen on
  2.1.354; the menu's rows, order and notes are the catalog's `section:
  "main"`). The daemon reads that file at most every 5 s while a chat is
  watched: nothing is typed into the terminal, no request is made, and an
  update shows in open chats by itself.
- **Rows**: one per alias, in the menu's order: the model
  `provider_alias_targets` says the alias picks now (`opus` → "Opus 5.6"),
  with the CLI's description, or its condition when it has one (Fable:
  "Requires usage credits"). The older versions the menu also lists are left
  out.
- **Picking a row** (`setmodel.go`) gives the model it names on every CLI
  version. What an alias picks is built into each version, not read from the
  catalog: `/model opus` is Opus 5.6 on 2.1.354 and Opus 5.5 on 2.1.348 and
  older. Every version tried (2.1.328 to 2.1.354) takes the full id. The
  daemon types the alias, which the CLI saves as a default that follows new
  versions, and when the answer names another model it types the full id
  (`/model claude-opus-5-6`; Claude Code checks the id with a request of its
  own). It remembers per CLI version (the transcript's `version`) what an
  alias picked, so later picks type the id at once. The id is then the CLI's
  saved default.
- **The answer** is read from the transcript, else from the screen under the
  command just typed. "Set model to …" is the model shown from then on, also
  when the user typed `/model` in the terminal. A refusal ("Model … not
  found") or a question of the CLI's (Fable's usage credits) is
  FAILED_PRECONDITION with the reason, and the label stays what runs.
- **The current model** always has a ticked row with its exact version. A
  session on an older version ("Opus 5.5" from before an update) gets its
  own row under its family's newest, which can then be picked.
- **Not known**: plain "Opus", "Sonnet", "Haiku" without versions, but for
  the current model's. That is when there is no catalog for the logged-in
  organization, it was not refreshed for 7 days, the daemon's environment or
  `settings.json` `env` names another provider, a gateway, an API key or a
  pinned model, or the daemon is older than this field.
- **Codex**: no list; its model comes from the transcript and is read-only.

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
| `take_back_agent_chat{agent_id}` | `chat_taken_back`: the text of a message taken back, cleared from the terminal's input line |
| `read_agent_shell{agent_id, shell_id, max_bytes}` | `chat_shell_output{text, size, cut}`: the end of a background shell's output as plain text (at most 64 KB); NOT_FOUND when the shell or its file is gone |
| `stop_agent_shell{agent_id, shell_id}` | empty once Claude Code says it stopped; FAILED_PRECONDITION with the reason when the terminal cannot take the keys or the list does not have it |
| `set_agent_chat_mode{agent_id, model, effort, permission_mode}` | empty; drives the CLI (Claude Code only) |
| `list_chat_commands{agent_id}` | `chat_commands`: the CLI's slash commands (name, description, source, kind, args) for the "/" menu. Claude Code: built-ins, custom commands (`<cwd>/.claude/commands`, then `~/.claude/commands`, subfolders as `dir:name`, frontmatter `description`, else the first line), skills (`<cwd>/.claude/skills`, `~/.claude/skills`, claude.ai synced skills, installed plugins' skills as `plugin:skill`). Codex: built-ins and `~/.codex/prompts` |

Messages have an index; a later frame with the same index replaces the
message (a tool's result arrived, another text block of the same reply).
`replace` says the agent moved to another transcript (Claude Code `/clear`,
a restart) or messages were taken back: drop what you hold. The state carries the status and its
detail, the terminal session, the running step (the last tool call
without a result), the prompt's options, `draft` (text typed into the
terminal and not sent, from the input clients sent) and the sub-agent
count, the model, effort and permission mode, and the context figures:
`context_tokens` (the last main-thread reply's input, cache read, cache
write and output tokens, or the last `/context` figure), `context_window`
(`/context`'s window, else the window the statusLine reported for the
session capped at Claude Code's 400k auto-compact window, else 200k; Codex:
`token_count` events, unverified live) and `autocompact_buffer` (33k unless
`/context` said otherwise). Agents of other kinds answer FAILED_PRECONDITION. The calls are
routed by `ClientFrame.machine` like every other call, so a remote
machine's daemon reads its own transcripts. Paired devices may use them:
they read an agent's output and lead to input, which a paired device's
terminal already does.

## Reading transcripts

- Incremental: the daemon keeps the offset of the last complete line and
  reads only what was appended; a partial last line is read again once it
  ends. A file replaced or cut shorter is read again from the start.
- **Messages sent while Claude Code works**: taken into the running turn, one
  is written as an `attachment` record of type `queued_command`, never as a
  user record (none of 262 such records on hand had one). With `commandMode`
  "prompt" and `origin.kind` "human" it is the user's message, at the place
  the turn took it in, with the time it was sent; `prompt` is a string, or
  text and image blocks. Task notifications and other agents' messages
  (`origin.kind` "task-notification", "peer") of that type are skipped. A
  message still queued when the turn ends becomes a user record
  (`promptSource: "queued"`) and no attachment.
- **Messages taken back are dropped** (`branches.go`). Claude Code never
  removes a record: after Esc before the reply, or `/rewind`, the next
  message is written with the same `parentUuid` as the one it replaces (null
  when it was the first). The reader keeps the records as a tree; when a
  prompt or slash command arrives beside an older child of the same record,
  the older child and all that followed it (partial replies, tool calls) go.
  Indexes close up and the stream sends the chat again with `replace`. Until
  that next message is written the file says nothing, but the agent turns
  idle at once with the detail "Interrupted", from Claude Code's session file
  (PLAN.md, the hooks table). A transcript that then ends with the user's
  message means it was taken back: `taken_back_index` names it and clients
  leave it out (`takeback.go`). Claude Code puts its text back in its input
  line, so `draft` is set and `taken_back_input` says what the screen shows:
  exactly the text, or a stand-in ("[Pasted text #1 +11 lines]", "[Image
  #1]"). For the text, `take_back_agent_chat` clears the line with Esc Esc
  (Ctrl-U clears one row of it; on an empty line Esc Esc opens the rewind
  list) and answers the text. The chat calls it by itself after its own Stop
  while its composer is empty, else from "Move it here". A stand-in stays in
  the terminal.
- **A stop after the reply began** leaves the message where it is and writes
  "[Request interrupted by user]" ("… for tool use]") as the user: read as
  the notice "You stopped Claude Code", and the tool calls it cut off get
  `stopped` instead of `failed`. Claude Code 2.1.357 may write it only with
  the next message; the chat shows the same from the status until then.
- Branches, checked with Claude Code 2.1.354:
  - Esc after part of the reply takes nothing back: the reply stays, then
    the interrupt record, and the next message follows that.
  - Parallel tool calls, their results and hook records are siblings too;
    they never drop anything.
  - A compaction drops nothing. Its `compact_boundary` has a null
    `parentUuid` and names the record before it in `logicalParentUuid`; the
    next message follows the summary. "Summarize from here" and "Summarize
    up to here" write the same. When the newest messages were kept
    (`compactMetadata.preservedSegment`), rewinding to one of them keeps the
    divider; rewinding to an older message drops the divider too.
  - Sub-agent (`isSidechain`) records are not in the tree.
- Watches of one transcript share a reader (the phone and the Mac read it
  once). Each watch checks the file's size every 300 ms (a stat) and
  follows the agent's events at once.
- Unknown record types and lines that do not parse are skipped. Lines over
  1 MB are decoded only when they can hold a message.
- Tool calls become one line each ("Edited remote.go", "Ran go test ./...",
  "Ran a sub-agent: Find callers", "Used create_pull_request (github)"),
  with the call and its result (8 KB each) for the expanded view.
- Skipped: thinking, sub-agent sidechains, meta records and the context
  Codex injects (environment, AGENTS.md). `!` commands show as "!ls", a
  system line.
- A slash command the CLI ran is one `CHAT_ROLE_COMMAND` message
  (`command`: name, args, output, markdown), from either shape Claude Code
  writes (both seen across 2.1.346 to 2.1.353): `system` records with
  subtype `local_command` (the `<command-name>` text, then
  `<local-command-stdout>`, named by `commandRun` when alone), or `user`
  records holding the same tags. Colour codes are removed; output is cut
  to 8 KB. The `isMeta` user record after `/context` (its markdown) is the
  command's `markdown`, not a bubble, and gives the context figures. A
  skill's body (an `isMeta` record) is not shown.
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

# Spec: Telegram bridge

Status: approved direction, 2026-12-11. Decisions by the owner: the bridge works while the Mac
(host) is off, so it runs inside any avend (host or an always-on remote); notifications,
reply-to-agent, Ask Aven and per-project topics ship together.

## 1. What it is

A Telegram bot that one person pairs with one Aven daemon. Through it they:

- get a message when an agent on that machine needs input, finishes its turn, or fails;
- reply to that message to type into the agent's terminal, or tap a button for a permission
  prompt's choice;
- run a few commands (`/agents`, `/worktrees`, `/read`, `/stop`, `/new`);
- ask the Aven assistant in plain text and confirm its action cards with Run / Dismiss.

The bridge controls the machine its daemon runs on. On the host that machine is the Mac; a
remote's avend keeps running when the Mac is off, so a bridge set up there works without it.
One bot per daemon: Telegram lets one process poll a bot token (`getUpdates` answers 409 to the
second), so each machine gets its own bot, e.g. `@yourname_devbox_bot`.

## 2. Shape

`daemon/internal/telegram`, started by every avend:

- **Bot API client** (`api.go`): plain `net/http` + `encoding/json` against
  `https://api.telegram.org/bot<token>/<method>` (`AVEN_TELEGRAM_API` overrides the base for
  tests). Long-poll `getUpdates` (offset, 25 s timeout, `allowed_updates` message and
  callback_query); no inbound port, no webhook. Errors back off 1 s → 60 s; a 429 waits its
  `retry_after`. The token never appears in errors or logs (it is cut out of every error string).
- **409 conflict:** the poller stops, the status says "This bot is polled elsewhere" with
  Telegram's text, and nothing retries until the user saves the settings again.
- **Calls into Aven** go through the daemon's own RPC handlers in-process (`rpc.Server.CallAs`)
  with origin `{Remote: true, DeviceID: "telegram"}`: every handler that refuses a paired phone
  refuses Telegram too. On top of that the bridge only makes a fixed list of calls (below).
- **Assistant:** one place (`ask.go`) calls the local assistant service's `Send` and
  `resolve_assistant_action`.

## 3. Setup and pairing

| Where | How |
|---|---|
| Desktop | Settings › Telegram, for the host daemon or a connected machine (machine picker; the calls are routed like the other per-machine settings). Paste the token from @BotFather, Save, then **Pair Telegram**: a one-time code (5 minutes), a `t.me/<bot>?start=<code>` link and its QR code. |
| Shell (remotes) | `aven telegram setup` (asks for the token, no echo), `pair`, `status`, `unpair <user>`, `disable`, `enable`. `setup`, `pair` and `unpair` need a terminal on stdin, like `aven access`. |

- Calls: `get_telegram`, `set_telegram_token`, `set_telegram_settings`,
  `create_telegram_pairing`, `cancel_telegram_pairing`, `unpair_telegram`; event
  `telegram_updated`. All local socket only, and the RPC server refuses to forward them to
  another machine for a paired device, so neither a phone nor Telegram can change them.
- **Token:** macOS Keychain (`security`, read through stdin so it never shows in `ps`) when
  available, else `<data dir>/telegram/token` (0600). Checked with `getMe` before it is
  stored. Clients only see whether one is set and the bot's username.
- **Pairing:** `/start <code>` in a private chat with the bot binds that Telegram user id (one
  user per daemon; pairing again replaces them) and remembers the chat. Updates from any other
  user get no answer and are logged at debug. Wrong codes count toward the inbound rate limit.
- **Group with topics:** the user creates a group, turns on Topics, adds the bot and makes it
  admin (needed to create topics and to see plain messages), then sends `/bind` there. Only the
  paired user's `/bind` counts; a group without Topics is refused with what to do.

## 4. Topics

- In the bound group the bridge creates one forum topic per project of this machine the first
  time it has something to say there, named like the project, and keeps `topic id ↔ project id`.
  A send that fails because the topic is gone drops the mapping, makes a new topic and sends
  again once. The General topic is for machine-wide Ask Aven.
- Without a group everything goes to the private chat, each message prefixed with the project.
- A message in a project topic gives Ask Aven that project as context; replying to an agent's
  message there adds its worktree and agent.

## 5. Notifications and reply-to-agent

- On `agent_upserted`, a change into needs input, idle after work ("Finished"), done or
  error is held for 1.5 s (a quick flap back to working sends nothing), then sent to the
  project's topic: state, the agent's title (Agent.title, else profile or kind), worktree,
  status detail (what it asks, the first sentence of its reply, the error) and, for a finished
  turn, the CLI's reply (Agent.last_message) in an expandable quote; without a reply, the last
  lines of the terminal (20 for needs input in `<pre>`, 10 collapsed in an expandable quote
  for done), ANSI stripped and secrets scrubbed with the log scrubber's patterns plus bot
  tokens.
- Not sent, as in the app's notifications: an end someone caused on purpose
  (Agent.ended_on_purpose), an exit right after a finished turn, and a finished turn or exit
  of an agent another agent started (parent_agent_id): its parent handles that. Claude Code's
  idle reminder does not change an idle agent's status, so it sends nothing.
- One message per agent per state change. A change within a minute of the agent's last message
  edits that message instead of sending another.
- Buttons on needs input: **Show more** (60 lines), one button per option when the prompt is a
  numbered list (`1. Yes / 2. Yes, and don't ask again / 3. No`), which types that digit, and
  **Open in Aven** when remote access listens (its URL).
- A Telegram reply to an agent's message types the text into its terminal: text, then Enter
  as a write of its own after a pause (`sessions.EnterDelay`, done by the daemon that owns the
  terminal). `message_id → agent, session` is kept in SQLite.
- Commands: `/agents`, `/worktrees [project]`, `/read <agent> [lines]`, `/stop <agent>` (asks
  with a button), `/new <project> <name> [prompt]` (a card: Run makes the worktree and starts
  Claude Code in it), `/clear` (new assistant thread here), `/help`. An agent is named by its
  id, the end of its id, its worktree, or its profile/kind when that is unique.
- `/agents`: needs input first, then running, idle, and those finished in the last 6 hours
  (not ones ended on purpose). Each entry: **title** · worktree · age, the short id as a code
  tag for commands, then its state and status detail ("Needs input: Allow Bash: pnpm test").
  Agents another agent started fold into it ("+3 sessions it opened"); with nothing live it
  says "Nothing running." and how many finished today.

## 6. Ask Aven

- Plain text (not a command, not a reply to an agent message) is an assistant turn on this
  daemon. One assistant thread per chat and topic (stored).
- The bridge sends "…" and edits it as text arrives, at most once a second; text is converted
  from markdown to Telegram HTML with escaping; past 4096 characters it continues in a new
  message.
- An action card becomes a message with its title, machine and every parameter, and buttons
  Run / Dismiss → `resolve_assistant_action` as the Telegram origin. Theme cards (they need a
  window) show no buttons.

## 7. Security

- **Not end-to-end encrypted.** Bot messages pass through Telegram's servers readable by
  Telegram. Settings and docs say so. Terminal output is scrubbed of the usual secret patterns,
  but anything else an agent prints reaches Telegram.
- **Notifications only** switch: no reply-to-agent, no commands but `/help`, no option buttons,
  no Run on cards. Ask Aven still answers (read only).
- **Send notifications** switch (`notifications_off`, default sending): off, the notifier
  sends no agent notice and edits none it sent before; the bot keeps polling and answering.
  With Notifications only as well the bot sends nothing of its own and answers only `/start`
  and `/help`; that pair is allowed (it keeps the pairing and the poll loop) and Settings says
  so under the switch. There is no `/notify` command: turning notices on or off is a
  Telegram setting, and Telegram changes no settings.
- **Send agent replies to the chat they came from** switch (`replies_off`, default sending):
  when Run on a `send_agent_input` card resolves done (an agent of this machine) or a reply
  to an agent's message is typed in, the notifier keeps a watch {agent, session, the card or
  the owner's message, start time}; a newer watch for the agent replaces the older one. It
  fires once the agent, seen working since the start (or changing status or last message
  within 5 s of it, for replies too fast to show working), holds idle, needs input, done or
  error for the notices' Settle time: a reply to that message with "<title> replied / needs
  input / finished / failed · <worktree>", then `Agent.last_message` through
  `markdownChunks` (split past the limit), else the last 20 screen lines in `<pre>`; needs
  input adds the question and the notice's option buttons. All of it through `scrub()`.
  After 30 minutes it sends "Still working after 30 min; stopped watching. /read <agent>
  shows its screen." once. An end on purpose or the agent's removal drops the watch
  silently. While a watch waits, the notice for that agent is skipped (one message, not
  two). Replies are sent with notices off; they are not sent in Notifications only (nothing
  is typed into agents there). Watches are in memory: a daemon restart drops them.
- Telegram is a client with a paired phone's restrictions or stricter: it can never change
  settings, remote access, Telegram itself, delete worktrees or projects. The bridge's calls:
  `list_agents`, `list_projects`, `list_worktrees`, `read_session_tail`, `write_session`,
  `stop_agent`, `create_worktree`, `start_agent`, `resolve_assistant_action`, and the
  assistant's own send.
- Every action is behind a button or an explicit reply from the paired user; every
  callback checks `callback_query.from.id`. Inbound is limited to 30 updates a minute.
- Audit: each action from Telegram is logged (`telegram action`, user id, what, target).

## 8. Storage

SQLite: `telegram_settings` (key/value: enabled, notifications only, notifications off, replies off, bot id and username,
paired user, private chat, group, update offset), `telegram_topics`, `telegram_messages`
(chat, message → agent, session, kind), `telegram_threads` (chat, topic → assistant thread),
`telegram_callbacks` (short token → button action, so `callback_data` stays under 64 bytes).

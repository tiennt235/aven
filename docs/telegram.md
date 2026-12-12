# Aven on Telegram

Status: 2026-12-12. A Telegram bot of your own tells you when an agent needs
you, finishes or fails, lets you answer it from your phone, and answers
questions as Ask Aven. The bot runs inside a machine's daemon (avend), so a
remote's bot keeps working while your Mac is off. Design: docs/specs/telegram.md.

**Telegram bot messages are not end-to-end encrypted.** Telegram's servers can
read everything the bot sends and receives, including the terminal lines in
notifications (Aven removes tokens and keys it recognises, but not every
secret has a recognisable shape). Use **Notifications only** if replies and
commands from Telegram are more than you want.

## 1. Make a bot

1. In Telegram, open a chat with **@BotFather** and send `/newbot`.
2. Pick a name and a username ending in `bot`. BotFather replies with a token
   like `123456789:AAH…`.
3. Use a new bot for each machine. Telegram delivers a bot's messages to one
   reader: when two daemons use the same token, the second stops and says
   "this bot is polled elsewhere".
4. Optional, the bot's picture: send `/setuserpic` to @BotFather, pick the bot,
   then send `brand/aven-telegram-512.png` from this repository as a photo
   (512x512, the Aven mark on its dark field inside the circle Telegram crops
   to). Aven never sets it through the Bot API; BotFather is the only place.

## 2. Give the token to Aven

- **This computer:** Settings › Telegram › Bot token, then Save. Aven checks
  the token with Telegram and shows the bot's @username; the token itself is
  never shown again.
- **A remote** (a Linux box or Coder workspace): SSH to it and run
  `aven telegram setup`. It asks for the token without echoing it. Settings ›
  Telegram can also pick a connected machine.

The token is kept in the macOS Keychain, elsewhere in
`~/.aven/telegram/token` (mode 0600). It is never logged and never sent to
the app or a phone.

## 3. Pair your Telegram account

Click **Pair Telegram** (or run `aven telegram pair` on the machine). Scan the
QR code with your phone's camera, or open the link, and tap **Start**; or send
the bot `/start CODE` yourself. The code works once, for 5 minutes.

The bot then answers only you. Messages from anyone else get no reply.

## 4. Optional: a topic per project

Notifications go to your private chat with the bot, each starting with the
project's name. For one topic per project instead:

1. Make a Telegram group and turn on **Topics** in its settings.
2. Add your bot to the group and make it an **admin** (it needs to create
   topics and read messages).
3. Send `/bind` in the group.

Aven makes a topic for each project the first time it has something to say
about it, and makes it again if you delete it. Asking a question in a
project's topic gives Ask Aven that project as context.

## Using it

- **Notifications:** an agent that needs input, finishes its turn or errors
  sends a message with its last terminal lines. A newer state within a minute
  edits the same message. Buttons: Show more, the choices of a Claude Code
  permission prompt, Open in Aven (when remote access is on).
- **Turn notifications off** (Settings › Telegram › Send notifications, or
  `aven telegram notifications off`): the bot sends no more agent messages and
  does not edit earlier ones, but stays on: replies, commands and Ask Aven keep
  working. Turn them on again the same way. With **Notifications only** also
  on, the bot sends nothing and answers only `/help`; Settings says so under
  the switch.
- **Answer an agent:** reply to its message. Aven types your text into the
  agent and presses Enter.
- **Ask Aven:** send any other message. The answer streams in; an action it
  proposes comes as a card with **Run** and **Dismiss**.
- **The agent's reply comes back:** after you type into an agent from
  Telegram (Run on an Ask Aven "Send input" card, or a reply to an agent's
  message), Aven posts the agent's answer as a reply to that card or
  message, in the same chat and topic, once the agent settles: "Fix login
  replied · auth-fix" (or needs input, finished, failed), then the CLI's
  last message rendered from markdown, or its last 20 screen lines when the
  CLI does not report one. Needs input carries the question and the option
  buttons. A brief flap back to work sends nothing. If the agent still works
  after 30 minutes, one message says so and points at `/read`; an agent
  stopped or removed on purpose ends the wait silently. Typing into the same
  agent again replaces the wait. While Aven waits, the ordinary notice for
  that agent is not sent, so you get one message, not two. These replies
  are sent even with notifications off; switch them with Settings ›
  Telegram › Send agent replies to the chat they came from, or
  `aven telegram replies off`. The waits live in the daemon's memory: a
  daemon restart drops them (the ordinary notice then applies).
- **Commands:** `/agents`, `/worktrees [project]`, `/read <agent> [lines]`,
  `/stop <agent>` (asks first), `/new <project> <name> [prompt]` (a card:
  Run makes the worktree and starts Claude Code), `/clear` (a new Ask Aven
  thread here), `/help`.

From Telegram, Aven does what a paired phone may do, never more: no
settings, no remote access or Telegram changes, no deleting worktrees. So
there is no `/notify` command: notifications and agent replies are switched
in Aven or with `aven telegram notifications` and `aven telegram replies`.
Every change waits for a button press, at most 30 messages a minute are
handled, and each action is written to the daemon's log.

## From a shell

`aven telegram` works on the machine it runs on, through the local socket
only; `setup`, `pair`, `unpair`, `enable`, `notifications on` and
`replies on` need a terminal.

| Command | Result |
|---|---|
| `aven telegram status` | bot, state, notifications and agent replies on or off, paired user, group (`--json` too) |
| `aven telegram setup [--notifications-only]` | asks for the token, checks it, turns the bot on |
| `aven telegram pair` | prints the link, the code and a QR code, waits until you pair (exit 2 when the code expires) |
| `aven telegram unpair <user> [--yes]` | `<user>` is the Telegram user id or @username; forgets the group too |
| `aven telegram enable [--notifications-only \| --full]` | turns the bot on, optionally switching the mode |
| `aven telegram disable` | stops the bot; the token and pairing stay |
| `aven telegram notifications off` | stops agent notifications; the bot keeps answering |
| `aven telegram notifications on` | sends agent notifications again |
| `aven telegram replies off` | stops posting an agent's reply to the chat that typed into it |
| `aven telegram replies on` | posts them again (the default) |

## When something is wrong

- **Stopped: this bot is polled elsewhere.** Another daemon or program uses
  the same token, or a webhook is set on it. Give each machine its own bot,
  then Try again (or `aven telegram enable`).
- **Stopped: Telegram refused the token.** The bot was deleted or its token
  revoked in @BotFather. Replace the token.
- **Can't reach Telegram, retrying.** The machine is offline or
  api.telegram.org is blocked; the bot retries by itself.

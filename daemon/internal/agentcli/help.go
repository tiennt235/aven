package agentcli

import "encoding/json"

func jsonStd(v any) ([]byte, error) { return json.MarshalIndent(v, "", "  ") }

// closingSelf is what terminal close and agent stop print when the caller
// closes its own terminal: the daemon ends it just after this reply.
const closingSelf = "Closing this terminal"

const helpText = `aven: drive Aven from an agent's terminal (projects, worktrees, terminals, agents, workers).

Usage: aven <group> <command> [flags] [--json]

  project        list | add
  worktree       list | create | remove
  terminal       list | open | read | log | send | wait | close
  agent          list | status | start | stop
  orchestration  worker-start | send | ask | reply | worker-done | check | list | stop
  board          list | add | close | answer | dismiss   (what waits on the user)
  skills         list | get aven   (the guide for agents)
  access         status | enable | disable | pair | devices | revoke   (remote access for phones)
  telegram       status | setup | pair | unpair | enable | disable | notifications | replies   (the Telegram bot)
  daemon         status | upgrade   (this machine's avend)

Run ` + "`aven <group> --help`" + ` for a group's flags, and ` + "`aven skills get aven`" + ` for the guide.
--json prints the answer as JSON on stdout; errors go to stderr with exit status 1.
Outside an Aven terminal aven acts as you: it may message agents (orchestration
send --to <agent|terminal|dispatch>, reply, check, list), read, and use your
board, nothing more.
`

var groupHelp = map[string]string{
	"project": `aven project list
aven project add <path> [--name N]
  list prints name, id and path. add makes the git repository containing
  path a project (--name: default its directory name); one that already is
  a project is printed as it is. A path outside a git repository is refused.
  A project (--project P elsewhere) is an id, a name or an absolute path in it.
`,
	"worktree": `aven worktree list [--project P]
aven worktree create --name N [--project P] [--branch B] [--base REF] [--no-setup]
aven worktree remove <worktree> [--force] [--delete-branch]
  A worktree is an id, directory name, branch or a path inside it; "current" is yours.
  create only prepares the folder; no agent runs in it. To have work done
  there, start a worker: aven orchestration worker-start --worktree <worktree>
  (or --worktree new, which creates it too).
  remove refuses your own worktree, one with an open terminal or a running
  agent, and without --force one with uncommitted changes or commits not in
  the project's base branch. Ask the user before removing one.
`,
	"terminal": `aven terminal list [--worktree W]
aven terminal open [--worktree current] [--cmd C] [--title T] [--cwd DIR] [--keep]
aven terminal read <terminal> [--lines 50] [--raw]
aven terminal log <terminal>
aven terminal send <terminal> --text T [--no-enter]
aven terminal wait <terminal> --for exit|quiet|regex [--pattern RE] [--quiet-ms 3000] [--timeout 600]
aven terminal close <terminal>
  A terminal is a session id, an agent id (its terminal) or "current".
  read shows the screen as the user sees it (--raw: the raw output with
  escape codes removed). wait follows output from now on (a regex also
  matches text newly drawn on the screen); exit status 2 on timeout.
  open starts a shell (typing --cmd into it) and opens it beside your
  terminal in Aven: your first one to the right, later ones stacked below
  it. --cwd stays inside the worktree. At most 8 open per terminal.
  It closes by itself when its shell exits with status 0; a failure keeps
  it open for the user to read. --keep keeps it open regardless.
  Its whole output is kept as plain text: log prints the file's path
  (--json: path, bytes, rotated) for your own search tools. Past 50 MiB
  the older half moves to <path>.1; logs go 7 days after the last line.
  Open terminals only for long-running processes the user benefits from
  watching (dev servers, watch builds, log tails); run tests, builds and
  one-off commands in your own shell, where their output comes back to you.
  close works on your own terminal ("current") and on terminals you or
  your children opened; others are the user's to close. An agent closes
  its own only when the user asks, not because its work is done.
`,
	"agent": `aven agent list [--worktree W] [--mine]
aven agent status <agent>
aven agent start [--worktree current] [--kind claude-code|codex|gemini | --profile P] [--prompt T | --prompt-file F] [--keep] [--name N]
aven agent stop <agent|current>
  An agent started in your own worktree opens beside your terminal, like
  terminal open, and closes by itself when it exits with status 0
  (--keep keeps it). stop works on yourself ("current") and on agents you
  or your children started. Another agent's tab stays, with "Stopped by ..."
  and Resume conversation; "current" closes your own. Leave finished and
  idle agents open for the user, yourself included; stop one only when the
  user asks or agrees.
`,
	"orchestration": `aven orchestration worker-start --task-title T (--spec-file F | --spec T) [--worktree new|current|<sel>]
    [--name N] [--base-branch B] [--project P] [--agent claude-code|codex|<profile>] [--keep]
  --project starts the worker's new worktree in another project (id, name or
  absolute path); a repository that is none yet: aven project add <path> first.
aven orchestration send --to <dispatch|agent|terminal> [--subject S] --body B [--type message|question|escalation]
aven orchestration ask --question Q          (worker → its coordinator)
aven orchestration reply --id <message> --body B
aven orchestration worker-done --summary S [--report PATH] [--failed]
aven orchestration check [--wait] [--timeout 600] [--all]
aven orchestration list [--all]
aven orchestration stop <dispatch>          (dispatches you coordinate)
  Messages arrive as a notice typed into your terminal when you are idle:
  "You have 1 orchestration message. Run ` + "`aven orchestration check`" + `."
  stop ends the worker; its tab stays, with "Stopped by ..." and Resume
  conversation. Leave finished and idle workers open for the user; stop one
  only when the user asks, or when it is stuck or misbehaving and the user
  agreed.
`,
	"board": `aven board list [--mine] [--project P | --no-project] [--done]
aven board add <title> --kind decision|action|question|follow-up [--body T | --body-file F]
    [--priority P1|P2|P3] [--blocking | --not-blocking] [--blocks "who or what"] [--project P | --no-project]
    [--duplicate-of ITEM]
aven board close <item> [--resolution T]
aven board answer <item> --text T
aven board dismiss <item>
  The user's board: what only they can decide, answer or do. One per
  project; items of no project have their own. add links the item to your
  chat. A decision or a question marks you as waiting unless
  --not-blocking; an action or a follow-up only with --blocking. --blocks
  names something else that waits ("the v0.6 release"). Only items that
  block show on the user's Home. A title you already have open is not
  added twice. --duplicate-of: the same point as an open item from another
  chat; the user merges the two or keeps both. list --mine: the open items from your chat, with the user's
  answers. An answer also arrives in your chat as a message; close the
  item once you have handled it (--resolution: what was decided; default
  the answer). You may close items from your chat, ones handed to you and
  those of agents you started. answer is for the user, and for items of
  agents you started. dismiss is for the user: the item is not needed. An
  agent that waits for it is told to decide itself, and cannot add that
  title again.
`,
	"access": `aven access status
aven access enable [--address A] [--port 7420] [--allow-non-tailscale]
aven access disable
aven access pair [--name N]
aven access devices
aven access revoke <device> [--yes]
  Remote access for the web and phone companions on this machine, like
  Settings › Remote access (docs/remote-access.md). enable picks this
  machine's Tailscale IPv4 address unless --address; a non-Tailscale
  address needs --allow-non-tailscale (plain HTTP, unencrypted).
  pair prints a link, a code and a QR code, then waits until a device
  pairs or the offer expires (exit status 2; Ctrl+C withdraws it).
  A device is an id or a name. enable, pair and revoke need a terminal:
  run them yourself, not through an agent.
`,
	"telegram": `aven telegram status
aven telegram setup [--notifications-only]
aven telegram pair
aven telegram unpair <user> [--yes]
aven telegram enable [--notifications-only | --full]
aven telegram disable
aven telegram notifications on|off
aven telegram replies on|off
  The Telegram bridge of this machine's daemon, like Settings › Telegram
  (docs/telegram.md). setup asks for the bot token from @BotFather (not
  echoed); use one bot per machine. pair prints a t.me link, the
  /start code and a QR code, then waits until you send it (exit status 2
  when the code expires; Ctrl+C withdraws it). A user is the paired
  user's id, @username or name. notifications off stops the agent
  notices (needs input, finished, failed) while the bot keeps answering;
  on sends them again. replies off stops posting an agent's reply to the
  chat that typed into it (Run on an Ask Aven card, a reply to an agent's
  message); it is independent of notifications. setup, pair, unpair,
  enable, notifications on and replies on need a terminal: run them
  yourself, not through an agent. Telegram bot messages are not
  end-to-end encrypted.
`,
	"daemon": `aven daemon status
aven daemon upgrade --binary PATH [--yes]
aven daemon upgrade --release vX.Y.Z|latest [--yes]
  This machine's Aven daemon (docs/agent-cli.md, "Update a machine's
  daemon from a shell"). status: version, protocol, pid, uptime, binary,
  live terminals and the last hand-off. upgrade checks the new avend
  (same or newer version and protocol, this OS and arch, able to take
  over), installs it as <data>/bin/avend-<version>, and asks the daemon
  to hand off to it in place: terminals and agents keep running. Then it
  waits up to 15 s for the new build to answer. --release downloads it
  from Aven's GitHub release and checks it against SHA256SUMS.txt.
  --yes skips the confirmation. upgrade needs a terminal: run it
  yourself, not through an agent. Linux and macOS only.
`,
	"skills": `aven skills list
aven skills get aven
  Prints the guide to everything here. The older names aven-cli and
  orchestration print the same guide.
`,
}

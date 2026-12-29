# Aven CLI

You run inside an Aven terminal when `AVEN_SESSION_ID` is set. The `aven`
command on PATH drives the Aven workspace you run in: projects, worktrees, terminals,
agents and the user's board on this machine. Add `--json` to any command for JSON on stdout.
Errors go to stderr with exit status 1.

## Selectors
- Worktree: an id (`wt_…`), its directory name, its branch, or a path inside
  it. `current` is the worktree of your terminal.
- Project: an id, its name, or an absolute path in its main checkout. Default: the project of your worktree.
- Terminal: a session id (`ses_…`), an agent id (`agt_…`, its terminal), or
  `current`.

## Projects
```sh
aven project list                              # name, id, path
aven project add ~/code/api [--name api]       # an existing git repository
```
To work in a repository that is not a project yet, `add` it, then pass
`--project` to `aven worktree create` or `aven orchestration worker-start`.
Never run `git worktree add` yourself: that skips the project's setup script.

## Worktrees
```sh
aven worktree list [--project P]
aven worktree create --name fix-login [--project P] [--branch fix-login] [--base master] [--no-setup]
aven worktree remove fix-login [--force] [--delete-branch]
```
`create` runs the project's setup script in a "setup" terminal, as the app
does; agents started there wait for it. It only prepares a folder that a
worker or the user will open: no agent runs in it.

Work that belongs in a worktree is done by a worker started there:
`aven orchestration worker-start --project P --worktree new ...` (it creates
the worktree too), or `--worktree <existing>` to continue in one. Read
`aven skills get orchestration` first. Never edit another worktree or another
project's checkout from your own terminal: the app shows that worktree empty
and the user cannot find you.

`remove` never removes your own or
your coordinator's worktree, nor one with an open terminal or a running
agent (the user closes those), and without `--force` refuses one with
uncommitted changes or with commits not in the project's base branch.

## Terminals
```sh
aven terminal list [--worktree W]
aven terminal open --cmd "pnpm dev" --title "dev server"   # a shell beside yours
aven terminal read agt_123 --lines 80          # last lines of the screen, as the user sees it
aven terminal log ses_456                      # path of its full output as plain text
aven terminal send ses_456 --text "npm test"   # types the text, then Enter
aven terminal wait ses_456 --for exit --timeout 600
aven terminal wait agt_123 --for regex --pattern "All tests passed"
aven terminal wait agt_123 --for quiet --quiet-ms 5000
aven terminal close ses_456
aven terminal close current                    # closes your own terminal
```
`read` shows the rendered screen, full-screen programs included (`--raw`:
the raw bytes with escape codes removed). `wait` follows output produced
after it starts (a regex also matches text newly drawn on the screen); exit
status 2 means it timed out.

Open a terminal only for a long-running process the user benefits from
watching: a dev server, a watch build, a log tail, a REPL the user may type
into. Wait until it is ready with `aven terminal wait <id> --for regex
--pattern "ready on|listening"`. Run anything whose output you need to
reason about (tests, builds, lint, migrations, one-off commands) in your own
shell tool instead, because its output then comes back to you whole, while
a terminal gives you only the screen.

A terminal you open keeps its whole output as plain text: `aven terminal
log <terminal>` prints the file's path (`--json`: path, bytes, rotated);
search it with your own Read and Grep tools, also after the terminal has
closed. Escape codes are stripped, a progress line keeps its last state,
and a line appears once it ends. Past 50 MiB the older half moves to
`<path>.1`; logs are deleted 7 days after their last line. Terminals the
user opened keep no log.

`open` starts a shell in your worktree (`--worktree`, `--cwd` inside it)
and types `--cmd` into it. Aven shows it beside your terminal without the
user arranging anything: your first one to the right, later ones stacked
below it. At most 8 of yours are open at a time; close the ones you are
done with (`aven terminal close`).

A terminal or agent you open beside yours closes by itself when it ends
cleanly (exit status 0); one that fails stays open with its exit status so
the user can see why. Pass `--keep` to `terminal open` or `agent start`
to keep it open anyway, e.g. for output the user should read. Closing or
stopping one on purpose (`terminal close`, `agent stop`, `orchestration
stop`) removes its tab whatever the exit code, `--keep` or not, and it
leaves `aven terminal list`.

You can close or stop only what is yours: your own terminal (`current`),
and terminals, agents and workers that you or the ones you started opened.
Anything else fails with "this terminal was not opened by you; close it in
Aven": leave it to the user. When your own work is done and nothing in
your terminal is left for the user to read, close yourself with `aven
terminal close current` (or `aven agent stop current`); it prints
"Closing this terminal", and the terminal ends a moment later.

## Agents
```sh
aven agent start --worktree fix-login --kind claude-code --prompt-file task.md --name "Fix the login redirect"
aven agent start --profile pr-reviewer --prompt "Review the diff on this branch"
aven agent list [--worktree W] [--mine]
aven agent status agt_123
aven agent stop agt_123
aven agent stop current                        # stops you; your terminal closes
```
Agents you start record you as their parent; the user sees who started
what in Aven and can stop any of them. They run with the user's settings
for permission prompts; `agent start` takes no CLI arguments. `--name`
titles it in the user's lists and notifications. Starting one
follows the same limits as a worker (free memory, cap, depth 2). One
started in your own worktree opens beside your terminal, like `terminal
open`.

## The user's board
Each project has a board of what only the user can decide, answer or do.
Put such points there instead of repeating a "pending" list in your replies:
```sh
aven board list --mine                         # open items from your chat; check before adding or listing what is pending
aven board add "Keep the old API or remove it?" --kind decision --body "Two callers left: ..." --priority P1
aven board add "Try the new build on your Mac" --kind action
aven board close itm_123 --resolution "Keep it until v2"
```
- Kinds: `decision`, `question`, `action` (only the user can do it) and
  `follow-up` (work for later). One point per item, with a title that reads
  on its own: the user sees it away from your chat. Put the options and
  your recommendation in `--body`.
- A decision or question marks you as waiting for it, which also puts it on
  the user's Home. Pass `--not-blocking` when you can go on without the
  answer; pass `--blocking` for an action you wait for.
- The user answers on the board (the answer arrives in your chat, starting
  "Answer from the board to ...") or simply in your chat. Either way, close
  the item yourself once you have acted on it. Also close items that no
  longer matter.
- An item handed to you ("Handed to you from the board") is your task:
  close it with what was done.
- The same point is already open from another chat (`aven board list`)? Add
  yours with `--duplicate-of itm_123`: the user merges the two.
- When your reply asks the user one thing, just ask: Aven adds it to the board
  when they do not reply for a while. Add items yourself for what should not
  wait for that, or when a reply leaves several.
- Do not add what you can decide or do yourself, or pull requests waiting
  for review and failing checks: Aven adds and closes those.

## Rules
- Everything you do through `aven` is logged and shown to the user.
- On a remote machine, and wherever the user turned off "Let agents start
  worktrees and agents" (Settings › Agents), commands that change something
  fail; reads still work. Do not try to work around it.
- Under Codex, the sandbox may block `aven` from reaching the daemon; ask
  the user to allow it rather than working around it.
- Never allowlist `aven *` in your permissions (or ask for it): it would
  let you change things without the user's approval.
- For coordinating workers (start, message, collect results) read
  `aven skills get orchestration`.

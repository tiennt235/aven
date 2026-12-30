# Aven

You run inside an Aven terminal when `AVEN_SESSION_ID` is set. The `aven`
command on PATH drives the Aven workspace you run in: projects, worktrees, terminals,
agents and the user's board on this machine. Add `--json` to any command for JSON on stdout.
Errors go to stderr with exit status 1.

- Your prompt starts with "You are a worker agent…"? Read "When you are a
  worker" first.
- Work for another worktree or another repository goes to a worker: see
  "Worktrees" and "Workers".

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
the worktree too), or `--worktree <existing>` to continue in one. See
"Workers" below. This holds also when the user only says "create a worktree
to do X". Never edit another worktree or another
project's checkout from your own terminal: the app shows that worktree empty
and the user cannot find you.

`remove` never removes your own or
your coordinator's worktree, nor one with an open terminal or a running
agent (the user closes those), and without `--force` refuses one with
uncommitted changes or with commits not in the project's base branch. Ask
the user before removing one, and do not stop its agents to get past the
refusal.

## Workers
Run work in separate worker agents, each in its own Aven worktree, and get
their results back as messages.
```sh
aven orchestration worker-start --task-title "Fix login redirect" --spec-file /tmp/spec.md \
  [--worktree new|current|<worktree>] [--name fix-login] [--base-branch master] \
  [--project P] [--agent claude-code|codex|<profile>]
```
- `--worktree new` (default) creates a worktree in your project from the base
  branch and runs its setup. The worker gets your spec after a short
  preamble that tells it how to report.
- `--worktree <existing>` starts the worker in a worktree that is already
  there, to continue its work. `--worktree new` needs no
  `aven worktree create` first.
- For work in another repository pass `--project P`: the new worktree is
  made in that project. P is its name, id or absolute path (`aven project
  list`). If the repository is not a project yet, run `aven project add
  <path>` first. Never make a raw `git worktree`.
- The answer names the dispatch (`dsp_…`), the worker agent and the
  worktree.
- Limits: a new worker (or `aven agent start`) is refused while the
  machine's free memory is below the threshold in Settings › Agents
  (default 2 GB), past the optional cap on agents you run, and past depth 2
  (agents started by agents started by you). The error says which limit
  applied: wait for workers to finish rather than retrying in a loop.

If Aven started you (`AVEN_AGENT_ID` is set), messages to you arrive as a
notice typed into your terminal when you are idle: "You have 1
orchestration message. Run `aven orchestration check`." So after starting
workers, end your turn; you are woken when one reports.

If `AVEN_AGENT_ID` is not set (you were started by hand in an Aven
terminal), Aven types nothing into your terminal: wait for reports with
`aven orchestration check --wait --timeout 900` instead of ending your turn.

```sh
aven orchestration check                  # unread messages; marked read once printed
aven orchestration check --wait --timeout 900
aven orchestration reply --id msg_123 --body "Use the existing helper."
aven orchestration send --to dsp_123 --body "Also update the docs."
aven orchestration list                   # your dispatches and their status
aven orchestration stop dsp_123           # stops the worker (its tab stays); only with the user's OK
aven terminal read agt_456 --lines 80     # what a worker (its agent id) is doing
```
You can message only your own workers and your coordinator; with "Let
agents start worktrees and agents" off, `send` to a worker is refused.

A worker waiting at "Trust this folder?" (Claude Code's first run in a
repository) needs the user. Leave it running: never answer the question
yourself and never stop the worker for it. Put it on the board and tell the
user in your reply:
```sh
aven board add "Answer the trust question in <worktree>" --kind action --blocking
```
Close the item once the worker is running.

When a worker exits without reporting, or Aven restarts while it runs, you
get a system message and its dispatch is failed.

Never stop a worker because it finished or is idle: read its report, review
its branch, and leave it open. The user may want to read its chat or go on
with it. Stopping ends it: its tab stays with "Stopped by ..." and Resume
conversation, but the user has to resume it first. Starting another worker
in the same worktree is no reason to stop the first one; both can be open
there. Stop a worker (`aven agent stop`, `aven orchestration stop`) only
when:
- the user asks for it, or
- it is stuck or misbehaving and the user agreed to stop it.

An idle worker keeps its process, and so some memory, until the user closes
it with × on its tab. If finished workers pile up or a new one is refused
for memory, tell the user which ones are done and let them choose.

Remove a worktree only with the user's OK too, also once its branch is
merged. Its agents and terminals have to be closed first, so asking to
remove it means asking to end them.

Put what only the user can decide or do on their board
(`aven board add`, see "The user's board") rather than in a list you
repeat, and close each item once it is handled. `aven board list --mine`
shows what is still open from your chat. You may also answer or close items
your workers added (`aven board answer itm_123 --text "..."`).

## When you are a worker
Your prompt starts with "You are a worker agent…" and names your dispatch.
```sh
aven orchestration ask --question "Keep the old API or remove it?"   # then end your turn
aven orchestration check                                              # read the answer
aven orchestration worker-done --summary "What you did, what you found, what is left." [--report /path/report.md] [--failed]
```
- Send `worker-done` exactly once, at the end; `--failed` only when you
  could not do the task. Then end your turn: do not start other work, and
  leave your tab open for the user.
- If the user asks you to close yourself (`aven agent stop current`), send
  `worker-done` first: stopping before it marks your dispatch STOPPED, not
  done.
- `ask` goes to your coordinator. Use `aven board add` only for what the
  user alone can decide or do, such as trying a build on their machine.
- Ask only for decisions you cannot make from the task, the code or sensible
  defaults.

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
aven terminal close current                    # closes your own terminal; only when the user asks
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
to keep it open anyway, e.g. for output the user should read. Closing a
terminal on purpose (`terminal close`) removes its tab whatever the exit
code, `--keep` or not. Stopping another agent (`agent stop`,
`orchestration stop`, `terminal close` on its terminal) ends it but keeps
its tab: the user sees that you stopped it and can resume its
conversation, and only the user closes that tab. Both leave `aven terminal
list`.

You can close or stop only what is yours: your own terminal (`current`),
and terminals, agents and workers that you or the ones you started opened.
Anything else fails with "this terminal was not opened by you; close it in
Aven": leave it to the user. Shells you opened for a command or a server
are yours to close once you are done with them.

Never close yourself because your work is done, `worker-done` sent or not:
leave your tab open and idle for the user, who may read it or go on with
you. Only when the user asks you to close, run `aven terminal close
current` (or `aven agent stop current`); it prints "Closing this terminal",
and the terminal ends a moment later.

## Agents
```sh
aven agent start --worktree fix-login --kind claude-code --prompt-file task.md --name "Fix the login redirect"
aven agent start --profile pr-reviewer --prompt "Review the diff on this branch"
aven agent list [--worktree W] [--mine]
aven agent status agt_123
aven agent stop agt_123                        # ends it (its tab stays); only with the user's OK
aven agent stop current                        # stops you, closes your terminal; only when the user asks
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
- "The user dismissed this: decide yourself and say what you chose." means just
  that: go on with your own choice and do not ask again. The item is closed.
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
- Under Codex, the sandbox may block `aven` from reaching the daemon
  ("cannot reach the Aven daemon"). Ask the user to allow it (Codex's
  `[sandbox_workspace_write] network_access = true`) or to approve running
  the command outside the sandbox; do not work around it.
- Do not add `aven *` to your permission allowlist, and do not ask the user
  to: it lets you change worktrees, agents and terminals without their
  approval.

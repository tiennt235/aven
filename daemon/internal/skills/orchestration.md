# Aven orchestration

Run work in separate worker agents, each in its own Aven worktree, and get
their results back as messages. Read `aven skills get aven-cli` for the
underlying commands.

Work that belongs in a worktree is done by a worker started there, also when
the user only says "create a worktree to do X". Never edit another worktree
or another project's checkout from your own terminal: the app shows that
worktree empty and the user cannot find you.

## Coordinator
```sh
aven orchestration worker-start --task-title "Fix login redirect" --spec-file /tmp/spec.md \
  [--worktree new|current|<worktree>] [--name fix-login] [--base-branch master] \
  [--project P] [--agent claude-code|codex|<profile>]
```
- `--worktree new` (default) creates a worktree in your project from the base
  branch and runs its setup. The worker gets your spec after a short
  preamble that tells it how to report.
- `--worktree <existing>` starts the worker in a worktree that is already
  there, to continue its work. `aven worktree create` only prepares a folder
  for a worker or the user to open; `--worktree new` needs no such step.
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
aven orchestration stop dsp_123           # stops the worker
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

Stop a worker only after reading its report: review its branch, then stop it
(`aven agent stop`) and remove its worktree once merged.

Put what only the user can decide or do on their board
(`aven board add`, see `aven skills get aven-cli`) rather than in a list you
repeat, and close each item once it is handled. `aven board list --mine`
shows what is still open from your chat. You may also answer or close items
your workers added (`aven board answer itm_123 --text "..."`).

## Worker
Your prompt starts with "You are a worker agent…" and names your dispatch.
```sh
aven orchestration ask --question "Keep the old API or remove it?"   # then end your turn
aven orchestration check                                              # read the answer
aven orchestration worker-done --summary "What you did, what you found, what is left." [--report /path/report.md] [--failed]
```
- Send `worker-done` exactly once, at the end; `--failed` only when you
  could not do the task. Then stop: do not start other work.
- If you close yourself (`aven agent stop current`), send `worker-done`
  first: stopping before it marks your dispatch STOPPED, not done.
- `ask` goes to your coordinator. Use `aven board add` only for what the
  user alone can decide or do, such as trying a build on their machine.
- Ask only for decisions you cannot make from the task, the code or sensible
  defaults.

## Sandboxes and permissions
- Under Codex, the sandbox may block `aven` from reaching the daemon
  ("cannot reach the Aven daemon"). Ask the user to allow it (Codex's
  `[sandbox_workspace_write] network_access = true`) or to approve running
  the command outside the sandbox; do not work around it.
- Do not add `aven *` to your permission allowlist, and do not ask the user
  to: it lets you change worktrees, agents and terminals without their
  approval.

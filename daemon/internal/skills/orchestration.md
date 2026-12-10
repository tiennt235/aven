# Aven orchestration

Run work in separate worker agents, each in its own Aven worktree, and get
their results back as messages. Read `aven skills get aven-cli` for the
underlying commands.

## Coordinator
```sh
aven orchestration worker-start --task-title "Fix login redirect" --spec-file /tmp/spec.md \
  [--worktree new|current|<worktree>] [--name fix-login] [--base-branch master] \
  [--agent claude-code|codex|<profile>]
```
- `--worktree new` (default) creates a worktree in your project from the base
  branch and runs its setup. The worker gets your spec after a short
  preamble that tells it how to report.
- The answer names the dispatch (`dsp_…`), the worker agent and the
  worktree.
- Limits: a new worker is refused while the machine's free memory is below
  the threshold in Settings › Agents (default 2 GB); workers nest at most 2
  deep. The error says which limit applied: wait for workers to finish
  rather than retrying in a loop.

Messages to you arrive as a notice typed into your terminal when you are
idle: "You have 1 orchestration message. Run `aven orchestration check`."
So after starting workers, end your turn; you are woken when one reports.

```sh
aven orchestration check                  # unread messages, marks them read
aven orchestration check --wait --timeout 900
aven orchestration reply --id msg_123 --body "Use the existing helper."
aven orchestration send --to dsp_123 --body "Also update the docs."
aven orchestration list                   # your dispatches and their status
aven orchestration stop dsp_123           # stops the worker
aven terminal read agt_456 --lines 80     # what a worker (its agent id) is doing
```
When a worker exits without reporting, you get a system message and its
dispatch is failed. When it has reported, review its branch, then stop it
(`aven agent stop`) and remove its worktree once merged.

## Worker
Your prompt starts with "You are a worker agent…" and names your dispatch.
```sh
aven orchestration ask --question "Keep the old API or remove it?"   # then end your turn
aven orchestration check                                              # read the answer
aven orchestration worker-done --summary "What you did, what you found, what is left." [--report /path/report.md] [--failed]
```
- Send `worker-done` exactly once, at the end; `--failed` only when you
  could not do the task. Then stop: do not start other work.
- Ask only for decisions you cannot make from the task, the code or sensible
  defaults.

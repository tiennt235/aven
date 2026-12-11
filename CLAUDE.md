# Aven: notes for agents

Read docs/PLAN.md for architecture and the milestone list before starting work.

- Protocol changes: edit `proto/aven/v1/*.proto`, run `pnpm gen`, commit the generated
  files (`daemon/gen`, `packages/protocol/src/gen`). CI fails if they are stale.
  Bump `version.Protocol` in `daemon/internal/version` on incompatible changes.
- Every new daemon call needs: a Go handler test in `daemon/internal/rpc`, and a case
  in `packages/protocol/src/daemon.integration.test.ts` when the TS side uses it.
- The renderer never talks to Node or the network directly: frames go through the
  preload bridge (`apps/desktop/src/shared/bridge.ts`) to the main process.
- No Anthropic/OpenAI API calls or model keys in the product. Agents and distill run
  the user's own CLIs (`claude`, `codex`, ...). The one exception is opt-in live
  subscription usage (`daemon/internal/usage/live.go`, docs/usage.md): the usage
  endpoint only, with the CLI's saved login, never stored or logged.
- Remote targets are Linux and macOS only; Windows is a desktop host target.
- Run `pnpm typecheck && pnpm test` before committing.
- No two files whose names differ only by case (`ProjectIcon.tsx` and `projectIcon.ts`): macOS and
  Windows CI fail on them while Linux passes.

## UI changes: impeccable review

Every change a user can see ends with an impeccable step (the `impeccable` skill), scaled
to the change:

| Change | Step |
|---|---|
| New screen, redesign, new component or theme | Full impeccable process: direction, build, critique, polish, update DESIGN.md |
| Visible change to an existing screen (a button, row, dialog, menu) | Final review only: check the change against DESIGN.md and the screens around it, fix what it flags, record any new pattern in DESIGN.md |
| Animation added or changed | Also the motion review (reduced motion included) |
| Copy-only change, invisible fix, logic only | Skip |

Put the review's findings in the PR body or the worker report: what it flagged, what was
fixed, what was left and why. A UI change without that section is not done.

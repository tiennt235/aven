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
  the user's own CLIs (`claude`, `codex`, ...).
- Remote targets are Linux and macOS only; Windows is a desktop host target.
- Run `pnpm typecheck && pnpm test` before committing.

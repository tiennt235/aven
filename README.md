# Aven

An agent workspace: run Claude Code, Codex, Gemini and other coding agents
across git worktrees, on your machine or on remote SSH hosts and Coder
workspaces, with terminals, PR tracking, port forwarding, a file explorer,
and a knowledge base you distill from agent conversations into your own
Obsidian vault.

Status: early development (milestone M0, skeleton). See [docs/PLAN.md](docs/PLAN.md)
for the design and roadmap.

## Layout

| Path | What |
|---|---|
| `daemon/` | `avend`, the Go daemon that runs on the host and every remote machine |
| `proto/` | Wire protocol (protobuf), source of generated Go and TS code |
| `packages/protocol/` | TypeScript client for the daemon |
| `packages/ui/` | Shared React UI used by desktop, web and mobile |
| `apps/desktop/` | Electron shell |

## Develop

Requirements: Go 1.26+, Node 24+, pnpm 12+.

```sh
pnpm install
pnpm dev          # builds avend, opens the desktop app (which starts avend)
pnpm test         # Go tests, TS unit tests, TS client against a real avend
pnpm gen          # regenerate code after editing proto/
pnpm --filter @aven/ui harness   # UI against an in-memory fake daemon with sample data (http://localhost:5199)
```

The daemon keeps state in `~/.aven` (override with `AVEN_HOME`) and listens
on `~/.aven/run/avend.sock`. It keeps running after the app closes, so
terminals and agents survive; stop it with `pkill avend`.

## License

[Apache-2.0](LICENSE)

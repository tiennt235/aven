# Product

<!-- impeccable:product-schema 1 -->

<!-- Facts below come from the maintainer's design brief and docs/PLAN.md. -->

## Platform

web

The UI is one React bundle (`packages/ui`) shipped in three shells: the Electron desktop app (macOS, Linux, Windows host), the web client served by the daemon, and the same web client installed as a PWA on a phone.

## Users

One developer, alone, running many coding agents at once: Claude Code, Codex, Gemini, plain shells and any CLI. The agents work in parallel git worktrees on the developer's own machine, on SSH remotes and on Coder workspaces. The developer starts work, leaves agents running, and comes back to answer questions, review diffs, watch CI and merge.

There is no team and no admin: every screen is for the person who owns all the machines.

## Product Purpose

Aven is an open-source workspace that keeps every agent, terminal, worktree, pull request, port and file on every machine in one place, so the developer can see at a glance which agent needs them and get to its terminal in one step.

Success: the developer never loses track of an agent that is waiting for input, and never has to open a separate SSH session, browser tab or Git client to finish a task.

## Positioning

- Agents run as the CLIs the developer already pays for and is logged in to. Aven makes no model API calls and holds no API keys.
- One Go daemon (`avend`) per machine owns the PTYs, so sessions survive app restarts and can be reattached from desktop, web or phone.
- Remotes are first-class: SSH hosts and Coder workspaces get the same worktree, agent, file and port views as the local machine.

## Operating Context

- Desktop first. A long-running window beside the editor, often on a second display, opened many times an hour.
- Web and phone are remote controls over the developer's VPN (Tailscale or similar): check status, answer an agent, read output. Not full editing.
- Terminals are the main content. Everything else (status, PR state, ports) is chrome around them and must not crowd them.
- Keyboard first: the developer moves between worktrees, tabs and agents without the mouse.
- Long sessions in both light and dark environments; the app follows the OS theme.
- Works offline: no network fonts, no CDN assets. A laptop on a plane must render the same UI.

## Capabilities and Constraints

- Projects and git worktrees per machine; persistent terminal sessions; agents with status (starting, working, needs input, idle, done, error).
- GitHub pull request state per worktree: checks, reviews, mergeability.
- Ports on host and remotes, forwarding, an embedded browser pane.
- File explorer and editor, transfers between machines.
- Bots: agents that run machine-wide from a template, one per template on each machine; a template is a reusable definition per machine, with soul, prompt, skills, MCP servers, memory and permission.
- Knowledge: distill transcripts and terminal output into notes, review them, commit to the user's Obsidian vault.
- Instant sessions: a floating window for a terminal or agent with no project.
- Remote targets are Linux and macOS only; Windows is a desktop host target.
- Open source, Apache-2.0. Third-party assets must be freely licensed and bundled.

## Owner Decisions

Settled with the maintainer during the 2026 redesign; change them only with the maintainer.

- Four destinations: Home, Projects, Bots, Knowledge. Machines and Bots sit under Home in the sidebar (Bots opens the Bots page: the running bots and their templates, not past runs); Settings is the gear in its bottom-left corner, beside the workspace menu (the machine switcher).
- The sidebar shows the selected machine's projects and worktrees as a tree in the style of Orca: worktrees are named by their directory, with the branch in the tooltip.
- One sans family, Inter, for every UI role, with JetBrains Mono for code; both bundled.
- The app follows the OS theme (`prefers-color-scheme`); there is no theme switch. Dark is the reference theme; both meet WCAG AA.
- Knowledge candidates (distilled drafts waiting for review) are kept on the device that distilled them, in local storage per vault; they do not sync between devices until approved into the vault.
- Notifications are kept in memory for the running app only; nothing about them is stored or sent anywhere.
- No model API calls or keys in the product: agents and distill run the user's own CLIs.

## Brand Commitments

- Name: Aven. The mark is the owner's logo (brand/aven-logo.png, vector in brand/aven-mark.svg): app icons, favicons and a small mark beside the name in the app. No wordmark beyond the name in Inter.
- No marketing surfaces inside the product: no upsell, no onboarding carousel, no promotional copy.

## Evidence on Hand

- Product plan: `docs/PLAN.md`.
- UI harness with sample data: `pnpm --filter @aven/ui harness` (fake daemon, `packages/ui/src/test/sample.ts`).
- No users, testimonials or metrics exist yet; do not invent any.

## Product Principles

1. Status first: an agent that needs the developer is visible from every screen within a second, without reading.
2. Terminals own the space; chrome stays thin and quiet.
3. Dense but calm: many rows on screen, low visual noise, color reserved for state.
4. Same view on every machine: local, SSH and Coder look and behave alike.
5. Keyboard reachable, mouse optional; the phone is a remote control, not a second desktop.

## Accessibility & Inclusion

- WCAG 2.1 AA text contrast in light and dark themes.
- Agent and machine states must be readable without color: each state has its own shape and a text label or tooltip.
- Respect `prefers-reduced-motion` and the OS color scheme.
- UI text may be English or Vietnamese (the maintainer's language): bundled fonts must cover Vietnamese.

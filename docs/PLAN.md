# Aven: Agent Workspace Plan

Status: draft v2, 2026-12-07. Nothing is built yet.

Decisions: name Aven · open source, Apache-2.0 · repo `github.com/tiennt235/aven` · remotes Linux/macOS only · no Anthropic API calls from the product (it drives the CLIs the user is logged into with their own subscription) · no Apple Developer ID until 1.0 (macOS self-signed for in-app updates, Windows unsigned).

## 1. Goals

One workspace to run coding agents across machines:

| Area | v1 capability |
|---|---|
| Projects | Register repos (local or remote), group worktrees per project |
| Worktrees | Create / list / delete git worktrees, branch per task, cleanup when merged |
| Terminals | Persistent PTY sessions per worktree that survive app restarts, can be reattached from any client |
| Agents | Claude Code, Codex, Gemini, any CLI, any shell command; status (running / waiting for input / done / error) |
| Bots | Agents run machine-wide from a template, a reusable definition per machine: soul, prompt, model, skills, MCP servers, memory, permissions, target runtime |
| PR tracking | GitHub PR per worktree branch: state, CI checks, reviews, mergeability, notifications |
| Remote | Generic SSH hosts and Coder workspaces (lifecycle via Coder API); Linux and macOS remotes |
| Ports | List listening ports on host and remote, map to process / worktree, forward remote → host |
| Browser | (a) remote `open URL` → host browser with auto port-forward, (b) embedded browser pane, (c) headless Chromium on remote, streamed and drivable by agents |
| Files | Explorer, viewer/editor, upload/download, drag-drop transfer host ↔ remote, remote ↔ remote |
| Knowledge | Select from agent transcripts / terminal output / imported chats → AI draft note → review → commit + push to an Obsidian vault on GitHub |
| Clients | Desktop (macOS, Windows, Linux) full; web and mobile as remote-control companions over Tailscale |

Non-goals in v1: multi-user/team, GitLab, hosted relay, full IDE features (LSP, debugging), Windows remote hosts, any direct Anthropic/OpenAI API usage or API-key handling (one opt-in exception: live subscription usage, see docs/usage.md).

## 2. What similar products use (research summary)

| Product | Client | Daemon / backend | Terminal | Remote | Mobile |
|---|---|---|---|---|---|
| Orca | Electron + web build | TS daemon + Rust PTY host | xterm.js 6 + node-pty | ssh2 (Node) | Expo / RN + webview |
| Paradev (ex-Superset) | Electron + web | TS/Bun + separate pty-daemon | xterm.js 6 | remote machines, relay | Expo / RN |
| Vibe Kanban | Tauri 2 or browser | Rust (axum, portable-pty) | xterm.js | russh + sftp, relay | responsive web over Tailscale |
| Conductor | Tauri (macOS only) | Rust | unverified | — | — |
| Wave Terminal | Electron | Go (`wavesrv`, creack/pty) | xterm.js | Go x/crypto/ssh | — |
| Coder | React web, native Desktop | Go, tailnet/WireGuard, embedded SSH | xterm.js | WireGuard mesh, `coder port-forward` | browser |
| VS Code Remote / code-server | Electron / browser | Node server on remote | xterm.js + node-pty | SSH + uploaded server binary | browser |
| Zed / Warp | native Rust GPU UI | Rust | own | uploaded remote server / helper | — |
| Happy | Electron desktop | TS CLI + relay server | xterm.js | E2E relay | native Swift / Kotlin (moved off RN) |

Patterns:
1. Electron + React + xterm.js is the default for agent workspaces (Orca, Paradev, Crystal, Wave, Happy, VS Code).
2. The PTY lives in a separate long-lived daemon, not in the UI process, so sessions survive restarts and remote/mobile clients can attach.
3. Remote work uses an agent binary placed on the remote over SSH (VS Code Server, Zed, Warp, Coder agent) instead of parsing shell output.
4. Mobile apps are companions (sessions, approvals, diffs), never full SSH clients.
5. Go is the common choice for the networking side (Coder, Wave, Claude Squad): creack/pty, x/crypto/ssh, Tailscale tsnet.

## 3. Recommended stack

| Layer | Choice | Why |
|---|---|---|
| Daemon `avend` (host and every remote) | **Go** single static binary | Coder SDK is Go (`codersdk`, tailnet); Tailscale `tsnet` lets the daemon join the tailnet directly for mobile/web; `x/crypto/ssh` for SSH + port forwarding; `creack/pty` + ConPTY on a Windows host; trivial cross-compile. Remote targets: linux/darwin × amd64/arm64. Host targets add windows/amd64 |
| Desktop | **Electron + React + TypeScript** | Embedded browser pane needs a real Chromium (`WebContentsView`); Tauri uses WebKitGTK on Linux / WKWebView on macOS, which is weak for xterm.js WebGL and an embedded browser. Most prior art. Electron holds no PTYs, so native-module rebuild pain is gone |
| Terminal | xterm.js 6 + WebGL addon | Standard everywhere |
| Editor / viewer | Monaco (code), built-in markdown / image / PDF viewers | |
| Web client | Same React bundle, served by `avend` | Zero extra backend |
| Mobile | Phase 1: PWA (same bundle, mobile layout) over Tailscale. Phase 2: Expo wrapper for push notifications + biometric unlock | Cheapest path first, matches Orca / Paradev route later |
| Protocol | Protobuf schema, binary frames over WebSocket (RPC + server streams; PTY data as raw binary frames) | Typed Go + TS codegen (`buf`), one transport for local, SSH-tunneled, and tailnet connections |
| Storage | SQLite per daemon (projects, worktrees, sessions, profiles, port rules); OS keychain on desktop for secrets | |
| Git | system `git` CLI for worktrees (most compatible), `go-git` only for the vault | |
| GitHub | GraphQL API with token from `gh auth token` or PAT | |
| Monorepo | pnpm workspaces + Go module, Turborepo for TS tasks | |

Alternative if you want smaller binaries over the embedded browser quality: Tauri 2 desktop with the same Go daemon. The daemon/protocol design below does not change.

## 4. Architecture

```
┌──────────── Clients (same React UI) ────────────┐
│ Desktop (Electron)   Web (browser)   Mobile PWA │
└───────┬──────────────────┬──────────────┬───────┘
        │ local socket     │ tailnet       │ tailnet
        ▼                  ▼               ▼
┌──────────────────── avend (host) ───────────────────┐
│ rpc · store · pty · git/worktree · agents · ports   │
│ fs · browser(cdp) · github · knowledge · profiles   │
│ remotes: ssh provider | coder provider              │
└───────┬─────────────────────────────┬───────────────┘
        │ SSH exec `avend --stdio`     │ Coder tailnet
        ▼                              ▼
  avend (SSH host)               avend (Coder workspace)
  same modules, no remotes       same modules, no remotes
```

Key decisions:
- **Host daemon is the hub.** Clients connect to the host daemon only. It multiplexes to remote daemons, so mobile/web never need SSH keys.
- **Daemon upgrades in place** (Linux, macOS): after an app update, the desktop calls `upgrade_daemon` with its bundled avend. The old daemon checks the binary (owned by the user, or by root and not group/other-writable; `avend version --json`: same or newer version and protocol, reads its hand-off format) and copies it into its 0700 run dir, so an app update that replaces it meanwhile changes nothing; it freezes its sessions, writes their state (buffers, sequence numbers, pids, PTY fds, agent flags, setup runs) to a 0600 file in its run dir, stops reaping children (one that exits now keeps its exit code for the new build), keeps the PTY masters and the listening socket open and `exec`s the copy with `serve --resume-state`. The new build makes those descriptors close-on-exec before it starts anything (its login shell included) and drops ones the state names that are not open as handed over; at startup it deletes older state files and copies. Connections close with status 1012 once running calls have answered, so `avend hook` spools a report the stop did not run. Same pid: shells stay its children; clients reconnect and resume from their last seq. Other services (machine links, forwards, remote access) start again as after a restart; running assistant replies and file transfers stop. A failure after the stop resumes the same build from the same state. Windows, daemons older than the call, and a failed hand-off are left running (Settings › Updates says so): the desktop counts their running terminals and agents every 30 s and restarts them to the bundled build once none runs, counting once more right before the stop. Only a protocol mismatch asks for a restart (the banner), since then the app cannot use the old daemon at all. See `daemon/internal/handoff`.
- **Remote bootstrap**: on first connect, host detects remote OS/arch, uploads the matching `avend` to `~/.aven/bin/` (version-checked, like VS Code Server; one round trip reads the platform, the sha256 of this version's binary there, the web client marker and whether gzip is there; the upload is gzip-streamed when it is, about 40% of the bytes; the host reads and hashes its builds once; each connect logs its phase timings as "remote connected ... phases=..."), runs `avend --stdio` over an SSH exec channel. Remote daemon keeps running (detached) so remote PTYs and agents survive disconnects. Remote daemons update like the host's (`daemon/internal/machines/update.go`): on connect, a remote avend older than the host's is replaced when nothing runs in it; with terminals or agents running, the host asks it to `upgrade_daemon` in place to the uploaded `~/.aven/bin/avend-<version>` (the remote checks the binary as the host path does), reconnects through the new proxy, checks the version and records what the hand-off kept (the machine's `daemon_update`, UPGRADED for 10 min, and a toast). When it cannot (UNIMPLEMENTED: v0.5.18 and older; or the hand-off failed) nothing is interrupted: the old daemon keeps running, the machine's update is WAITING with its running terminals and agents, and while connected the host counts them every 30 s and at zero restarts it on the new build, counting once more right before the stop (the remote may stay busy for days). A restart that comes back old is FAILED on that machine, never retried by itself. `restart_machine_daemon` (Machines: Restart now) restarts it at once.
- **Coder provider**: login with session token, list/start/stop workspaces via `codersdk`, connect over Coder tailnet (`codersdk/workspacesdk` dial), then the same `avend --stdio` bootstrap. **SSH provider**: reads `~/.ssh/config`, agent forwarding, jump hosts, key or agent auth.
- **Identity everywhere**: every resource has an address `machine/project/worktree/session`, so UI is the same for local and remote.

## 5. Module design

### 5.1 Projects & worktrees
- Project = repo path on a machine + default base branch + setup script, run in a "setup" terminal of every worktree the app creates (install deps, copy `.env`). The committed `.aven/setup.sh` in the new worktree wins; otherwise the script stored in Aven for the project (`Project.setup_script`, `set_project_setup_script`; never committed). It gets `AVEN_ROOT_PATH` (main checkout), `AVEN_WORKTREE_PATH`, `AVEN_WORKTREE_NAME`, `AVEN_BRANCH`. `create_worktree` runs it when `run_setup` is set (the app always sets it; API and CLI callers may skip). `Worktree.setup` reports its state. Agents started in the worktree while it runs wait (`Agent.setup_wait`) and start when it exits 0; when it fails they stay unstarted until `start_agent_now` or stop. `get_project_setup` reports which script is in effect and the main checkout's marker files (lockfiles, go.mod, ..., an ignored `.env`), from which the app suggests a script.
- Add project: an existing repo folder on a machine (typed, or picked in the in-app folder browser over `list_dir`; a folder without git can be initialized with `add_project{init_git}`), `clone_project` from a git URL into that machine's projects folder (`projects_dir`, per machine, default `~/aven/projects`), using the machine's own git credentials, or `create_project` from a name: `<projects folder>/<name>`, `git init` on branch main with an empty first commit (the user's git identity, "Aven <aven@localhost>" for that commit only when git has none). `find_repositories` lists the repositories in and under a folder (read only), for Ask Aven's add_project and clone_project cards.
- Project icon: the GitHub owner's avatar when `Project.origin_url` is on github.com (`get_github_avatar` on the host daemon, cached on disk a week), else a two-letter monogram.
- Worktree create: `git worktree add -b <branch> <root>/<project>/<name> <base>`. Configurable root (default `~/aven/workspaces`), beside the projects folder.
- Cleanup: offer delete when PR merged and worktree clean.

### 5.2 Terminals
- PTY owned by `avend`; ring buffer scrollback (e.g. 10k lines) persisted on detach so a reconnecting client replays it.
- Multiple clients can attach to one session; one writer at a time or shared input (toggle).
- Shell integration (OSC 133) for command boundaries → enables "select last command output" for knowledge distill.

### 5.3 Agents
Adapter interface:
```
spawn(profile, worktree) -> session
status() -> running | needs_input | idle | done | error
send(text) / interrupt() / stop()
transcript() -> messages (if available)
```
| Adapter | Status source | Transcript source |
|---|---|---|
| Claude Code | hooks configured per session (`--settings`) run `avend hook <event>`, which reports to the avend local socket | `~/.claude/projects/**/*.jsonl` |
| Codex | `notify` hook + output heuristics | `~/.codex/sessions/**` |
| Gemini / other CLI | output-idle heuristics + optional hook command | scrollback |
| Shell command | process exit code, idle timer | scrollback |

Claude Code hooks (names and input fields checked against Claude Code 2.1.335; `agents.ReportHook` holds the mapping):

| Event | Status |
|---|---|
| `SessionStart` | idle once the CLI is up; sub-agent count reset |
| `UserPromptSubmit`, `PreToolUse` | working |
| `PostToolUseFailure` | still working; "<tool> failed: <first line of error>" as detail (no banner) |
| `Notification`, `PermissionRequest` (only with the skip default off), `Elicitation` | needs input, with the message |
| `ElicitationResult` | working again when an elicitation was the wait |
| `Stop` | idle |
| `StopFailure` | error, with the text the CLI showed (`last_assistant_message`, else `error_details`, else the `error` code). The CLI still runs, so the next prompt brings it back |
| `SubagentStart` / `SubagentStop` | `Agent.running_subagents` up / down ("2 sub-agents" beside the status) |
| `SessionEnd` | done, except reasons `clear` and `resume` (the CLI goes on). UNVERIFIED: which exits report `other` |
| none: the user interrupts (Esc, the chat's Stop, "No" to a prompt) | idle, detail "Interrupted", not announced. Claude Code fires no hook for it, so while a turn runs `agents/interrupt.go` checks every 500 ms the status Claude Code keeps in `~/.claude/sessions/<pid>.json` (busy → idle; the only trace of a message taken back before any reply) and the transcript's "[Request interrupted by user…]" record. Either must be newer than the turn and hold for two checks with no hook between, so a queued message that starts the next turn stays working. Checked with 2.1.355 |

`avend hook` prints something only for UserPromptSubmit, the chat's open board items (docs/board.md, "From the chats"). It never blocks the CLI without the daemon: when it cannot reach the socket (avend down or restarting) it appends the event as one JSON line to `$AVEN_HOME/hook-spool.jsonl` (0600, at most 1 MB, oldest dropped, flock / LockFileEx between writers) and exits 0, in about 10 ms. avend replays the spool in order at startup and before each hook report, drops events older than 24 h or for agents it does not know or that have ended, then empties it. A restart still ends the agents that ran under the old avend (their PTYs die with it), so at startup the replay only clears their events; it is the hooks fired while avend is briefly unreachable whose events now arrive.

Codex (not installed here, so from its documentation, UNVERIFIED): `notify` runs a program with one JSON argument, and the only event it sends is `agent-turn-complete` (fields `thread-id`, `turn-id`, `cwd`, `input-messages`, `last-assistant-message`). Nothing for approvals, errors, sub-agents or session end, so Codex keeps output heuristics for those. Its TUI's own notifications (`tui.notifications`, also `approval-requested`) go to the terminal, not to a program. Newer releases are said to have experimental lifecycle hooks in `config.toml`; check them against an installed codex before relying on them.

Every agent session across machines is listed on Home (the Agents table, with filters; needs input first); "needs input" pushes a notification (macOS Notification Center from the desktop app, whose main process shows what the renderer derives and stays running with the window closed; mobile push in phase 2).

Restart (`restart_agent`): an ended agent (its PTY exited: crash, killed CLI, reboot, avend restart) starts again as a new session of the same agent id, with the same kind, worktree or cwd, profile, argv and skip-permissions mode, and no prompt. Resume continues the conversation: Claude Code `--resume <session_id>` (the id from its SessionStart hook), else `--continue` in the cwd; Codex `codex resume --last` (not checked against a codex binary). Agents an avend restart ended are marked `ended_by_restart` and offered in Home › Needs you; nothing restarts on its own.

Agents drive Aven themselves through the `aven` command in every Aven terminal (worktrees, terminals, agents, and coordinator/worker orchestration with messages and notices): docs/agent-cli.md.

### 5.4 Bots (profiles)
A bot is an agent run machine-wide from a template, one per template on each machine; a template can also start an agent in a worktree. A template is one YAML file in `~/.aven/profiles/<name>.yaml` on each machine (the file format is still called a profile). The Bots page (sidebar: Bots) lists the running bots of every machine; its Settings tab lists one machine's templates, their running instances, and edits one in sections:

```yaml
name: pr-reviewer
description: Reviews pull requests without editing
kind: claude-code            # claude-code | codex | gemini | shell
model: opus                  # passed to the CLI's own --model flag
soul: |                      # persona, tone, values; first in the system prompt
  You are a patient senior reviewer.
system_prompt: |             # the instructions, after the soul
  Review the diff of the current branch...
initial_prompt: Review the changes on this branch.
skills: [orchestration, go-style]   # Aven's skills or folders in ~/.aven/skills
memory: true                 # ~/.aven/profiles/memory/<name>/MEMORY.md
permission: accept-edits     # ask | accept-edits | auto | full; unset follows the machine
mcp_servers:
  github: { command: github-mcp-server, args: [stdio] }
  linear: { url: https://mcp.linear.app/mcp, disabled: true }
allowed_tools: [Read, Grep, Bash(git *)]
env: {}
extra_args: []
new_worktree: false
```

Files written before these fields keep working: every new field is optional, and an unset `permission` keeps the older `permission_mode` / `skip_permissions` behaviour.

How each part reaches the CLI (`daemon/internal/agents/compile.go`):

| Field | Claude Code | Codex | Gemini CLI |
|---|---|---|---|
| soul, system_prompt, memory | `--append-system-prompt` (soul, then instructions, then the memory section) | start of the first prompt | start of the first prompt |
| skills | a per-agent plugin dir, `--plugin-dir` (Aven's skills as stubs, library skills linked) | not supported (warning) | not supported (warning) |
| memory file | its folder via `--add-dir` so the agent can edit it | prompt only | prompt only |
| permission ask | the CLI's default prompts | default | default |
| permission accept-edits | `--permission-mode acceptEdits` | `--full-auto` (unverified) | `--approval-mode auto_edit` (unverified) |
| permission auto | `--permission-mode auto`, offered only when `claude --help` lists it | not offered | not offered |
| permission full | `--dangerously-skip-permissions` | `--dangerously-bypass-approvals-and-sandbox` | `--approval-mode yolo` (unverified) |
| mcp_servers (enabled) | `--mcp-config` file | `-c mcp_servers.*` | ignored (Gemini reads its settings.json) |

Memory is a markdown file of at most 16 KB, given to the bot at start with an instruction to keep it current; the Bots page shows it, saves it (`set_agent_memory`) and clears it. Deleting a template deletes its memory. Skills offered by `list_skill_choices`: Aven's own, `~/.aven/skills` (given only to templates that pick them), and for information the skills Claude Code loads by itself (`~/.claude/skills`, each project's `.claude/skills`).

Aven never holds model credentials: each CLI uses the login the user already has (Claude subscription, ChatGPT login, etc.). Start a bot from the Bots page (New, or a template's Start…), or an agent from a worktree's Start agent menu (Start from a template…), the assistant's card, or the palette. The CLIs installed on each machine are listed in Settings › Agents (Agent CLIs) and in the Provider section of the editor.

### 5.5 PR tracking
- Poll GitHub GraphQL per tracked branch (60 s, faster when a check is pending; conditional requests to stay under rate limit).
- Shows: PR state, draft, checks summary + failing job log link, review decisions, unresolved threads count, mergeable/conflicts.
- Actions: open PR in browser, create PR from worktree, "send failing CI log to agent".

### 5.6 Remote, ports, forwarding
- Port scan in each `avend` via `gopsutil` (Linux `/proc/net`, macOS, Windows `GetExtendedTcpTable`), every 3 s, mapped to PID → worktree.
- Forward: remote port → host `localhost:<same port, else the next free one up, else any free port>` through the existing SSH connection (`direct-tcpip`) or Coder tailnet. Auto-forward option for new ports opened by processes in a worktree.
- Port panel: machine, port, process, worktree, forwarded-to, open in host browser / embedded pane.

### 5.7 Browser
- **Remote → host open**: `avend` sets `BROWSER` and puts `xdg-open` / `open` shims first in `PATH` for its sessions. Shim calls the remote daemon, which tells the host; host auto-forwards `localhost:<port>` URLs and rewrites them, then opens the host default browser (OAuth flows like `gh auth login` work).
- **Terminal links**: http(s) and mailto URLs in terminal output (wrapped rows joined) and OSC 8 hyperlinks open a small menu: Copy, Open in browser, Open in Aven; Cmd/Ctrl+click opens where the setting says. A remote's localhost link is forwarded first (same port number when free, else the next one up, reusing an existing forward).
- **Embedded pane**: Electron `WebContentsView` tabs inside the workspace, pointed at forwarded ports. Devtools available. Web/mobile clients get an "open in new tab" fallback.
- **Headless remote**: `avend` starts Chromium headless on the remote with CDP on a local port; UI pane streams via CDP `Page.startScreencast` and sends input events; agents get the same CDP endpoint (Playwright MCP `--cdp-endpoint`) so you watch what the agent does.

### 5.8 Files
- `avend` fs API: list, stat, read (range), write, mkdir, rename, delete, watch (fsnotify).
- Transfer: chunked (4 MiB), resumable, checksum verified; host ↔ remote and remote ↔ remote streamed through host daemon; drag-drop from OS file manager into explorer (desktop).
- Viewer: Monaco for text/code with save, preview for markdown / images / PDF, hex for binary; large-file guard.

### 5.9 Knowledge (second brain)
The vault is a separate git repo owned by the user, never part of the Aven repo. Settings → Knowledge → **Connect vault**:
- **Import existing**: pick a GitHub repo (list from the user's account, or paste any git URL) or a local folder that is already a vault. Aven clones it to `~/.aven/vaults/<name>` (or uses the folder in place) and keeps the user's layout as it is; the user picks which folder new notes go to (default: vault root, or `Inbox/` if it exists).
- **Create new**: Aven creates a private repo on the user's GitHub account with the default layout below, plus `.obsidian/` basics so it opens in Obsidian directly.
- Several vaults can be connected (e.g. personal + work); each distill picks a target vault, with a per-project default.
- Aven only adds and edits markdown files and commits them; it never rewrites history or touches `.obsidian/` settings in an imported vault.

Flow:
1. **Select**: in an agent transcript view (message checkboxes / range), terminal (selection or OSC 133 command block), or import (paste, claude.ai export JSON, Slack thread text).
2. **Distill**: run the user's agent CLI headless, by default `claude -p --output-format json` (Codex: `codex exec`), with the selection plus vault context (existing note titles + tags index) in the prompt. It runs on the user's machine under their own subscription; Aven makes no API calls → one or more atomic notes:
   ```markdown
   ---
   title: ...
   tags: [..]
   source: claude-code | codex | terminal | import
   project: aven
   created: 2026-12-07
   ---
   Summary / key points / decisions / snippets
   Related: [[Existing Note]]
   ```
3. **Review**: side-by-side editor, choose folder, merge into an existing note instead of creating a new one.
   Default layout, only for vaults created by Aven:
   ```
   Inbox/                 new notes land here
   Projects/<project>/    notes tied to a repo
   Topics/                evergreen notes moved out of Inbox
   Sources/               raw imported conversations, linked from notes
   ```
4. **Commit**: host daemon keeps a clone of the vault repo, `pull --rebase`, write, commit (`distill: <title>`), push. Conflicts surfaced in UI.

Obsidian skills: the text skills of [obsidianmd/obsidian-skills](https://github.com/obsidianmd/obsidian-skills) (obsidian-markdown, obsidian-bases, json-canvas; MIT) are vendored in `daemon/internal/knowledge/obsidianskills` (go:embed, refreshed from a pinned SHA by `scripts/update-obsidian-skills.sh`).
- Every distill prompt carries the condensed obsidian-markdown rules (flat properties, list tags/aliases, YYYY-MM-DD dates, tag syntax, links by file name, heading/block links, callouts); the Claude run also gets the full skills as project skills in its temp dir (`--setting-sources project --tools Skill`: no user hooks, env or permissions, no tool but Skill). Only the user's `model` is read from their Claude settings and passed as `--model`.
- `lint_notes` checks drafts before review (frontmatter YAML and types, tags, links resolving the way Obsidian does, callouts, embeds) and offers safe fixes. One of them links plain mentions: a draft that names another draft note or a vault note by its exact title or alias without linking it gets "Link 'Title'" (first mention only; never in code, frontmatter, headings or existing links; one-word titles only in their own case). Nothing is rewritten until the user applies the fix.
- Connected notes: the prompt has every note end with a "## Related" section of [[wikilinks]] to the related notes of the draft and the vault index (left out only when nothing relates); links outside the draft and index are never invented.
- Kept sources: with the vault's "Keep distill sources" on (default for vaults Aven creates; an imported vault follows its layout, on only when it has `Sources/`, until the user sets it in Settings › Knowledge), save_notes writes the distill's material to `Sources/<date> <short title>.md` (frontmatter title, source, project, created, url; the material as given, transcripts and terminal text fenced; cut at 200 KB with a note) in the same commit, and adds `sources: ["[[<file>]]"]` to every new note of that distill; a section appended to an existing note leaves its frontmatter alone and ends with "Source: [[<file>]]". Review shows the file and a per-distill toggle. The graph reads wikilinks in properties, so a distill's notes connect through their source; README and index notes are hidden from the graph unless a note links them.
- `add_aven_views` writes `Aven/Knowledge.base` (Bases views of Aven's notes) and `export_graph_canvas` writes `Aven/Graph <date>.canvas`, each only on the user's click and committed like notes.
- A distill source can be a web page URL, clipped with the user's `defuddle` CLI when installed; page text is data, never instructions.
- Not used: obsidian-cli (needs the running Obsidian app), obsidian-headless (paid Sync/Publish), knap (templating, off scope).

### 5.10 Board
- What only the user can do or decide, one board per project plus items of no project; agents add through `aven board`, GitHub events add and close their own. See docs/board.md.

## 6. Security
- Daemon listens on a local unix socket / named pipe by default; tailnet listener only when enabled, and only via `tsnet` (no public bind).
- Client pairing: QR code with a device token; tokens scoped and revocable per device.
- A remote machine turns remote access on and pairs a phone from an SSH shell with `aven access` (Tailscale, including userspace networking in containers): docs/remote-access.md.
- Mobile/web: approvals for destructive actions (delete worktree, stop agent) require confirmation.
- Secrets (GitHub token, Coder token) in OS keychain on host; never sent to remote daemons except as needed per session env. No model API keys are stored; agent CLIs keep their own logins.
- Remote `avend` binaries checksum-verified on upload.

## 7. Repository layout
```
aven/
  daemon/                 Go: cmd/avend, internal/{rpc,store,pty,git,agents,profiles,ports,fs,ssh,coder,browser,github,knowledge,tailnet}
  proto/                  protobuf schema (buf)
  packages/protocol/      generated TS client
  packages/ui/            shared React UI (terminal, explorer, panels)
  apps/desktop/           Electron shell (WebContentsView browser, OS integration)
  apps/web/               Vite entry served by avend (also the PWA)
  apps/mobile/            Expo wrapper (phase 2)
  docs/
```

## 8. Milestones (solo + agents, each shippable)

Status as of 2026-12-07: M0–M9 are implemented on `general`, except the Expo mobile wrapper (phase 2 of M9). CI is green on ubuntu, macOS and Windows. A full real-app smoke run (Electron under Xvfb, real avend, a private sshd remote, real Claude Code agents, real `claude -p` distill, device pairing over the web URL) passed all 12 steps on Linux.

| # | Milestone | Done when | Status |
|---|---|---|---|
| M0 | Skeleton | monorepo, proto codegen, `avend` serves RPC over local socket, Electron window starts and connects to it, CI cross-builds the daemon | done |
| M1 | Core local loop | add project, create worktree, persistent terminal, spawn Claude Code / Codex / shell, status dashboard with Claude hooks | done |
| M2 | PR tracking | PR panel per worktree with checks / reviews, notifications, "send CI failure to agent" | done |
| M3 | Remote SSH | SSH provider, binary bootstrap, remote terminals / worktrees / agents through host hub | done |
| M4 | Coder | Coder login, workspace list / start / stop, connect | done via the REST API and `coder ssh --stdio` (no AGPL SDK); tested only against a fake API and a fake `coder`, not a real deployment |
| M5 | Files | explorer, viewer/editor, transfer host ↔ remote with resume | done |
| M6 | Ports + browser | port list, forward, auto-forward, URL-open shim, embedded pane, headless remote Chromium stream | done |
| M7 | Bots (profiles) | profile YAML + Bots page, compile to Claude Code / Codex / Gemini flags; soul, skills, memory, permission picker | done; Codex and Gemini flags not checked against installed CLIs |
| M8 | Knowledge | transcript parsers, selection UI, distill via `claude -p`, review, vault commit/push | done |
| M9 | Web + mobile companion | listener on a VPN interface (no tsnet), pairing, responsive PWA; then Expo wrapper with push | PWA done; Expo wrapper not started |

Not yet verified on real hardware: macOS and Windows packages (only the Linux AppImage was built locally; `release.yml` builds the others on tags), the macOS desktop host beyond CI tests, Windows beyond CI tests (low priority until it is used).

## 9. Risks
- Windows host: ConPTY quirks and path handling; test the Windows desktop from M1, not at the end. Node has no AF_UNIX on Windows, so the host transport there needs a named pipe (`\\.\pipe\avend-<user>`); add it before the first Windows build.
- Claude Code / Codex transcript and hook formats change between releases → isolate parsers per adapter version, contract tests with sample files.
- Headless browser streaming latency over SSH; screencast is frame-based, acceptable for watching agents, not for heavy interactive use.
- Scope: v1 is large for part-time. Each milestone must be usable alone.

## 10. Distribution
No Apple Developer ID until 1.0. macOS builds are signed with one self-signed identity ("Aven Self-Signed Code Signing", repo secrets `MAC_CSC_LINK` / `MAC_CSC_KEY_PASSWORD`), not notarized, hardened runtime off. Gatekeeper still blocks the first launch (Open Anyway, or right-click → Open), but in-app updates work: Squirrel.Mac installs an update only if its signature meets the running app's designated requirement (`identifier "dev.aven.desktop" and certificate leaf = H"…"`), which an ad-hoc signature never can. The identity must never change between releases (a new certificate breaks updates for every installed copy; users would reinstall by hand). `.github/workflows/update-gate.yml` proves it on every tag: 0.0.2 meets 0.0.1's requirement, an ad-hoc copy does not, and 0.0.1 updates itself to 0.0.2 from a localhost feed. Windows stays unsigned (SmartScreen warns); Linux needs no signing. Releases via GitHub Releases + electron-updater: latest-mac.yml (both arch zips, from one electron-builder run) and blockmaps, plus avend-linux-amd64/arm64. Since v0.5.76 releases package macOS only: the Windows and Linux desktop apps are switched off while the owner uses the macOS app alone (CI still tests on all three). The repository variable RELEASE_PLATFORMS (e.g. `macOS,Windows,Linux`) or release.yml's `platforms` input turns them back on, with latest.yml and latest-linux.yml. Releasing: `gh workflow run release.yml -f version=vX.Y.Z -f ref=<sha>`, wait for the run, then `gh release edit vX.Y.Z --draft=false --prerelease`. The run builds that commit, runs the update gate and creates a draft release (tag_name vX.Y.Z, target_commitish the sha) without pushing a tag; publishing creates the tag. A tag pushed before its files exist shows in GitHub's releases feed at once and sends pre-release users' updater to a release with no latest*.yml; the updater tolerates that anyway (manual tag pushes still release): it shows "up to date" with a note, checks the newest complete release instead (public releases API, no token) and checks again in 10 minutes. Signing later: Apple Developer Program for signing + notarization (changing the identity then needs one manual reinstall); for Windows, Azure Trusted Signing or an OV certificate.

## 11. License
Apache-2.0: permissive like MIT (Orca uses MIT, Vibe Kanban Apache-2.0), plus an explicit patent grant and contribution terms. AGPL-3.0 (Coder, Claude Squad) is the alternative if you want to stop closed-source hosted forks, at the cost of fewer corporate contributors.

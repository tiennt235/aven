import { AgentStatus } from "@aven/protocol";
import { FakeDaemon } from "./fakeDaemon.js";

const esc = "\x1b[";
const green = (s: string) => `${esc}32m${s}${esc}0m`;
const dim = (s: string) => `${esc}2m${s}${esc}0m`;
const bold = (s: string) => `${esc}1m${s}${esc}0m`;
const yellow = (s: string) => `${esc}33m${s}${esc}0m`;
const prompt = (dir: string, branch: string) => `${green(dir)} ${dim(`(${branch})`)} $ `;

/** A daemon with a few projects, worktrees, shells and agents, for the harness and screenshots. */
export function sampleDaemon(latencyMs = 15): FakeDaemon {
  const d = new FakeDaemon({ latencyMs });
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" },
    { id: "codex", displayName: "Codex", command: "codex", installed: true, version: "0.98.0" },
    { id: "gemini", displayName: "Gemini CLI", command: "gemini", installed: false },
  ]);

  const aven = d.addProject({ path: "/home/dev/src/aven" });
  const main = [...d.worktrees.values()].find((w) => w.projectId === aven.id)!;
  const login = d.addWorktree({ projectId: aven.id, path: "/home/dev/aven/workspaces/aven/fix-login", branch: "fix-login", dirty: true });
  const prs = d.addWorktree({ projectId: aven.id, path: "/home/dev/aven/workspaces/aven/pr-tracking", branch: "pr-tracking" });
  const docs = d.addWorktree({ projectId: aven.id, path: "/home/dev/aven/workspaces/aven/docs-refresh", branch: "docs-refresh", dirty: true });
  const dots = d.addProject({ path: "/home/dev/src/dotfiles" });

  d.addSession(
    { worktreeId: main.id },
    `${prompt("~/src/aven", "main")}git log --oneline -3\r\n` +
      `${yellow("b1fa4b6")} M1 foundation: protocol contract, handler registry, store, events\r\n` +
      `${yellow("eb3bc0f")} CI: disable setup-node package cache in cross-build job\r\n` +
      `${yellow("bd9e222")} M0: daemon, protocol, desktop shell skeleton\r\n${prompt("~/src/aven", "main")}`,
  );

  d.addAgent(
    { worktreeId: login.id, kind: "claude-code", prompt: "Fix the login redirect loop", status: AgentStatus.NEEDS_INPUT, statusDetail: "Allow Bash(pnpm test --filter auth)?" },
    `${bold("✻ Claude Code")} ${dim("v2.1.4")}\r\n\r\n` +
      `${dim(">")} Fix the login redirect loop\r\n\r\n` +
      `● Reading ${bold("src/auth/session.ts")}\r\n` +
      `● The redirect loops because ${yellow("refreshToken()")} runs before the cookie is written.\r\n` +
      `● Edited src/auth/session.ts ${green("+12")} ${esc}31m-4${esc}0m\r\n\r\n` +
      `  ⎿  ✓ 12 passed  ✗ 0 failed  → next: ${dim("⏺ ◆ ★ ⚠ ✻ …")}\r\n` +
      `╭──────────────╮  \ue0b0 \ue0a0 main \ue0b2\r\n│ box drawing  │  ▁▂▃▄▅▆▇█\r\n╰──────────────╯\r\n\r\n` +
      `${yellow("?")} Allow ${bold("Bash(pnpm test --filter auth)")}?  ${dim("[y/n]")} `,
  );
  d.addSession({ worktreeId: login.id }, `${prompt("fix-login", "fix-login")}git status -s\r\n M src/auth/session.ts\r\n${prompt("fix-login", "fix-login")}`);

  d.addAgent(
    { worktreeId: prs.id, kind: "codex", prompt: "Poll GitHub GraphQL for PR checks", status: AgentStatus.WORKING },
    `${bold("codex")} ${dim("0.98.0")}\r\n> Poll GitHub GraphQL for PR checks\r\n\r\n• Planning changes to daemon/internal/github\r\n• Running ${bold("go test ./internal/github/...")}\r\n`,
  );
  const shell = d.addSession({ worktreeId: prs.id }, `${prompt("pr-tracking", "pr-tracking")}make lint\r\nok\r\n${prompt("pr-tracking", "pr-tracking")}exit 1\r\n`);
  d.exitSession(shell.id, 1);

  d.addAgent(
    { worktreeId: docs.id, kind: "claude-code", prompt: "Update README for M1", status: AgentStatus.IDLE },
    `${bold("✻ Claude Code")}\r\n> Update README for M1\r\n● Done. README now covers projects and worktrees.\r\n`,
  );
  const failed = d.addAgent({ worktreeId: docs.id, kind: "codex", prompt: "Regenerate screenshots", status: AgentStatus.ERROR, statusDetail: "exit status 2" });
  d.exitSession(failed.sessionId, 2);

  void dots;
  return d;
}

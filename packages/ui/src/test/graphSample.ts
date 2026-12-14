import { AgentStatus, DispatchStatus, InteractionSource, InteractionVerb, OrchestrationMessageType, type Agent, type Project, type Session, type Worktree } from "@aven/protocol";
import type { FakeDaemon } from "./fakeDaemon.js";

const esc = "\x1b[";
const green = (s: string) => `${esc}32m${s}${esc}0m`;
const dim = (s: string) => `${esc}2m${s}${esc}0m`;
const bold = (s: string) => `${esc}1m${s}${esc}0m`;
const yellow = (s: string) => `${esc}33m${s}${esc}0m`;
const red = (s: string) => `${esc}31m${s}${esc}0m`;

export interface GraphSample {
  project: Project;
  main: Worktree;
  coord: Agent;
  workers: Agent[];
  dev: Session;
  tests: Session;
  /** Plays one of the sample's interactions (a pulse in the graph); call it on a timer. */
  tick: () => void;
}

/**
 * A project run by a coordinator agent (sample data, for the harness's
 * ?graph and the graph's tests): three workers in their own worktrees, each
 * with a terminal it opened, a dev server and a test watcher beside the
 * coordinator, a Telegram reply, Ask Aven reading a failed worker's screen,
 * one worker waiting for input and one failed, a worker of a worker that
 * reported done, and a worktree with nothing running.
 */
export function addGraphSample(d: FakeDaemon): GraphSample {
  const min = 60_000;
  const at = (ago: number) => BigInt(Date.now() - ago * min);
  const project = d.addProject({ path: "/home/dev/src/shop-api", originUrl: "git@github.com:acme-labs/shop-api.git" });
  const main = [...d.worktrees.values()].find((w) => w.projectId === project.id)!;
  const wt = (name: string) => d.addWorktree({ projectId: project.id, path: `/home/dev/aven/workspaces/shop-api/${name}`, branch: name });
  const oauth = wt("feat-oauth");
  const migrate = wt("session-migrate");
  const e2e = wt("fix-e2e");

  const coord = d.addAgent(
    { worktreeId: main.id, kind: "claude-code", prompt: "Plan the auth refactor across three workers", status: AgentStatus.WORKING, startedAtUnixMs: at(42) },
    `${bold("✻ Claude Code")} ${dim("v2.1.4")}\r\n\r\n${dim(">")} Plan the auth refactor across three workers\r\n\r\n` +
      `● Started 3 workers: feat-oauth, session-migrate, fix-e2e\r\n● Opened pnpm dev and vitest --watch beside this terminal\r\n● Waiting for reports…\r\n\r\n` +
      `  ${yellow("feat-oauth asks:")} run the full auth suite?\r\n  ${green("→ replied:")} yes, then report back\r\n`,
  );
  const dev = d.addSession(
    { worktreeId: main.id, title: "pnpm dev", argv: ["pnpm", "dev"], parentSessionId: coord.sessionId, autoClose: true, createdAtUnixMs: at(40) },
    `${dim("$")} pnpm dev\r\n\r\n  ${green("VITE v7.1.3")}  ready in 412 ms\r\n\r\n  ➜  Local:   http://localhost:5173/\r\n  ➜  press h + enter to show help\r\n`,
  );
  const tests = d.addSession(
    { worktreeId: main.id, title: "vitest --watch", argv: ["pnpm", "vitest", "--watch"], parentSessionId: coord.sessionId, autoClose: true, createdAtUnixMs: at(39) },
    `${dim("$")} pnpm vitest --watch\r\n\r\n ${green("✓")} src/session.test.ts (18)\r\n ${green("✓")} src/oauth/state.test.ts (6)\r\n\r\n Test Files  2 passed (2)\r\n      Tests  24 passed (24)\r\n\r\n ${dim("Waiting for file changes…")}\r\n`,
  );

  const worker = (w: Worktree, title: string, status: AgentStatus, detail: string, ago: number, out: string) => {
    const a = d.addAgent({ worktreeId: w.id, kind: "claude-code", prompt: title, status, statusDetail: detail, parentAgentId: coord.id, startedAtUnixMs: at(ago) }, out);
    const disp = d.addDispatch({
      coordinatorAgentId: coord.id, coordinatorSessionId: coord.sessionId, workerAgentId: a.id, worktreeId: w.id, taskTitle: title,
      status: status === AgentStatus.ERROR ? DispatchStatus.FAILED : DispatchStatus.RUNNING,
      summary: status === AgentStatus.ERROR ? "Exited without reporting (exit code 1)" : "",
      createdAtUnixMs: at(ago), updatedAtUnixMs: at(ago / 2),
    });
    return { a, disp };
  };
  const w1 = worker(oauth, "Add OAuth callback", AgentStatus.NEEDS_INPUT, "Allow Bash(pnpm test --filter auth)?", 36,
    `${bold("✻ Claude Code")}\r\n\r\n● Added src/oauth/callback.ts ${green("+84")}\r\n● Started the OAuth mock server on :9000\r\n\r\n${yellow("?")} Allow ${bold("Bash(pnpm test --filter auth)")}?  ${dim("[y/n]")} `);
  const w2 = worker(migrate, "Migrate session table", AgentStatus.WORKING, "", 35,
    `${bold("✻ Claude Code")}\r\n\r\n● Writing migration 0042_sessions.sql\r\n● Running ${bold("psql -f 0042_sessions.sql")}\r\n`);
  const w3 = worker(e2e, "Fix flaky e2e", AgentStatus.ERROR, "e2e/login.spec.ts timed out after 30 s; exited with code 1", 34,
    `${bold("✻ Claude Code")}\r\n\r\n● Running ${bold("playwright test e2e/login.spec.ts")}\r\n${red("✗ login › redirects after sign-in (30.0 s)")}\r\n${red("Error: exited with code 1")}\r\n`);

  d.addSession({ worktreeId: oauth.id, title: "oauth mock server", argv: ["node", "mock/oauth.js"], parentSessionId: w1.a.sessionId, autoClose: true, createdAtUnixMs: at(30) },
    `${dim("$")} node mock/oauth.js\r\nOAuth mock listening on :9000\r\n`);
  d.addSession({ worktreeId: migrate.id, title: "psql shop_dev", argv: ["psql", "shop_dev"], parentSessionId: w2.a.sessionId, autoClose: true, createdAtUnixMs: at(28) },
    `psql (16.4)\r\nshop_dev=# \\d sessions\r\n`);
  const pw = d.addSession({ worktreeId: e2e.id, title: "playwright test", argv: ["pnpm", "playwright", "test"], parentSessionId: w3.a.sessionId, createdAtUnixMs: at(27) },
    `${dim("$")} pnpm playwright test\r\n${red("1 failed")}\r\n`);
  d.exitSession(pw.id, 1);

  const backfill = wt("session-backfill");
  const w4a = d.addAgent({ worktreeId: backfill.id, kind: "codex", prompt: "Backfill old sessions", status: AgentStatus.IDLE, parentAgentId: w2.a.id, startedAtUnixMs: at(20) },
    `● Reading 0042_sessions.sql\r\n● Writing scripts/backfill.ts\r\n`);
  const w4 = d.addDispatch({ coordinatorAgentId: w2.a.id, coordinatorSessionId: w2.a.sessionId, workerAgentId: w4a.id, worktreeId: backfill.id, taskTitle: "Backfill old sessions", depth: 2, status: DispatchStatus.DONE, summary: "Backfill script ready", createdAtUnixMs: at(20), updatedAtUnixMs: at(10) });
  d.addMessage({ dispatchId: w4.id, type: OrchestrationMessageType.WORKER_DONE, subject: "Backfill script ready, 3 tests", body: "", fromAgentId: w4a.id, fromSessionId: w4a.sessionId, toAgentId: w2.a.id, toSessionId: w2.a.sessionId, createdAtUnixMs: at(2) });
  d.addWorktree({ projectId: project.id, path: "/home/dev/aven/workspaces/shop-api/docs-typos", branch: "docs-typos" });

  const msg = (from: Agent, to: Agent, type: OrchestrationMessageType, subject: string, dispatchId: string, ago: number) =>
    d.addMessage({ dispatchId, type, subject, body: subject, fromAgentId: from.id, fromSessionId: from.sessionId, toAgentId: to.id, toSessionId: to.sessionId, createdAtUnixMs: at(ago) });
  msg(w1.a, coord, OrchestrationMessageType.QUESTION, "Run the full auth suite?", w1.disp.id, 9);
  msg(coord, w1.a, OrchestrationMessageType.REPLY, "Yes, then report back", w1.disp.id, 8);
  msg(w2.a, coord, OrchestrationMessageType.MESSAGE, "Migration written; running it on shop_dev", w2.disp.id, 5);

  const it = (i: Parameters<FakeDaemon["addInteraction"]>[0], ago: number) => d.addInteraction({ ...i, atUnixMs: at(ago) });
  it({ source: InteractionSource.TELEGRAM, verb: InteractionVerb.TYPED, targetAgentId: w1.a.id, targetSessionId: w1.a.sessionId, targetWorktreeId: oauth.id, projectId: project.id }, 6);
  it({ source: InteractionSource.ASSISTANT, verb: InteractionVerb.READ_SCREEN, targetAgentId: w3.a.id, targetSessionId: w3.a.sessionId, targetWorktreeId: e2e.id, projectId: project.id }, 3);

  // What plays on a timer: the same kinds of events, live.
  const live = (from: Agent, to: Agent, type: OrchestrationMessageType, subject: string, dispatchId: string) => () =>
    void d.addMessage({ dispatchId, type, subject, body: subject, fromAgentId: from.id, fromSessionId: from.sessionId, toAgentId: to.id, toSessionId: to.sessionId });
  const plays: (() => void)[] = [
    live(w1.a, coord, OrchestrationMessageType.QUESTION, "Keep the old /login route?", w1.disp.id),
    live(coord, w1.a, OrchestrationMessageType.REPLY, "Keep it, redirect to /auth", w1.disp.id),
    live(w2.a, coord, OrchestrationMessageType.MESSAGE, "Migration ran on shop_dev", w2.disp.id),
    () => d.addInteraction({ source: InteractionSource.TELEGRAM, verb: InteractionVerb.TYPED, targetAgentId: w1.a.id, targetSessionId: w1.a.sessionId, projectId: project.id }),
  ];
  let n = 0;
  return { project, main, coord, workers: [w1.a, w2.a, w3.a], dev, tests, tick: () => plays[n++ % plays.length]!() };
}

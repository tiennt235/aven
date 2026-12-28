// Dev harness, not shipped: the real UI against the in-memory fake daemon.
// Run: pnpm --filter @aven/ui harness
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { AgentStatus } from "@aven/protocol";
import { App } from "../../index.js";
import type { OsNotificationEvent, OsNotificationsHost } from "../../osNotify/index.js";
import type { DaemonHost, DaemonNotice, UpdatesHost, UpdateState, UpdateView } from "../../updates/index.js";
import "../../styles.css";
import { fakeConnection } from "../fakeDaemon.js";
import { sampleDaemon } from "../sample.js";
import { iframeBrowserHost, paintedCdpBrowser } from "./shell.js";

const params = new URLSearchParams(location.search);
const daemon = params.has("empty") ? new (await import("../fakeDaemon.js")).FakeDaemon() : sampleDaemon();
// ?bigvault: a generated 5k-note vault in place of the sample one (graph performance).
if (params.has("bigvault")) {
  const { generateVault } = await import("../graphFixture.js");
  const v = [...daemon.vaults.values()][0];
  if (v) daemon.setVaultGraph(v.id, generateVault(Number(params.get("bigvault")) || 5000));
}
if (params.has("noauth")) {
  daemon.github = { ...daemon.github, authenticated: false, login: "", source: "", error: "gh: not logged in to any GitHub hosts" };
}
// ?board: a filled board on aven (every kind of card), one item of no project, history past the first page.
if (params.has("board")) (await import("./board.js")).seedBoard(daemon);
// ?workers: an agent that started three workers through `aven orchestration worker-start` (nested worktrees, tabs beside it, inbox).
if (params.has("workers")) {
  const { DispatchStatus, OrchestrationMessageType } = await import("@aven/protocol");
  const wts = [...daemon.worktrees.values()];
  const home = wts.find((w) => !w.isMain) ?? wts[0]!;
  const coord = [...daemon.agents.values()].find((a) => a.worktreeId === home.id) ?? daemon.addAgent({ worktreeId: home.id, kind: "claude-code", status: AgentStatus.IDLE });
  const spawn = (name: string, status: AgentStatus) => {
    const wt = daemon.addWorktree({ projectId: home.projectId, path: `/home/dev/aven/workspaces/aven/${name}`, branch: name });
    return { wt, a: daemon.addAgent({ worktreeId: wt.id, kind: "claude-code", status, parentAgentId: coord.id }, "", coord.sessionId) };
  };
  const w1 = spawn("redirect-tests-k3fx", AgentStatus.WORKING);
  const w2 = spawn("login-copy-9q2m", AgentStatus.IDLE);
  const w3 = spawn("oauth-retry-p7dd", AgentStatus.NEEDS_INPUT);
  const base = { coordinatorAgentId: coord.id, coordinatorSessionId: coord.sessionId };
  daemon.addDispatch({ ...base, workerAgentId: w2.a.id, worktreeId: w2.wt.id, taskTitle: "Fix the login page copy", status: DispatchStatus.DONE, summary: "Copy fixed in three places; tests pass." });
  const d3 = daemon.addDispatch({ ...base, workerAgentId: w3.a.id, worktreeId: w3.wt.id, taskTitle: "Retry OAuth token refresh with backoff" });
  daemon.addDispatch({ ...base, workerAgentId: w1.a.id, worktreeId: w1.wt.id, taskTitle: "Add redirect tests for the login flow" });
  setTimeout(() => {
    daemon.addMessage({ dispatchId: d3.id, type: OrchestrationMessageType.QUESTION, subject: "Keep the old refresh endpoint?", body: "Keep the old refresh endpoint?", toAgentId: coord.id });
    daemon.addMessage({ type: OrchestrationMessageType.WORKER_DONE, dispatchId: [...daemon.dispatches.values()][0]!.id, subject: "Done: Fix the login page copy", body: "Copy fixed in three places; tests pass.", toAgentId: coord.id });
  }, 2500);
}
// ?notices: after load, a realistic mix of agent, PR and worker events for the notifications
// inbox, noise included (a stop on purpose, an agent-opened session finishing, Claude Code's
// idle reminder). ?notices=many repeats it for a long, scrolling list.
if (params.has("notices")) {
  const wts = [...daemon.worktrees.values()];
  const pick = (i: number) => wts[i % wts.length]!;
  const set = (id: string, st: AgentStatus, detail: string, more: object = {}) => daemon.setAgentStatus(id, st, detail, more as never);
  const rounds = params.get("notices") === "many" ? 4 : 1;
  const agents = Array.from({ length: rounds }, (_, r) => {
    const mk = (i: number, title: string, extra: object = {}) => {
      const a = daemon.addAgent({ worktreeId: pick(i + r).id, kind: "claude-code", status: AgentStatus.WORKING, ...extra } as never);
      return { a, t: { title: r ? `${title} (${r + 1})` : title } };
    };
    return {
      loop: mk(0, "Fix the login redirect loop"),
      notif: mk(1, "Notifications that say something"),
      cache: mk(2, "Pick a cache for the usage poller"),
      docs: mk(3, "Regenerate the docs screenshots", { kind: "codex" }),
      stop: mk(4, "Spike: xterm WebGL on low-DPI screens"),
      child: mk(0, "Add redirect tests for the login flow", { parentAgentId: "agt_coordinator" }),
      idle: mk(1, "Review PR #131"),
      long: mk(2, "Telegram /agents grouping"),
    };
  });
  setTimeout(() => {
    for (const x of agents) {
      set(x.loop.a.id, AgentStatus.NEEDS_INPUT, "Allow Bash: pnpm test --filter @aven/ui -- notifications", x.loop.t);
      set(x.loop.a.id, AgentStatus.WORKING, "", x.loop.t);
      set(x.loop.a.id, AgentStatus.IDLE, "Fixed the loop: the session cookie was set on /auth instead of /, so every request bounced back to /login.", x.loop.t);
      set(x.notif.a.id, AgentStatus.NEEDS_INPUT, "Allow Edit: packages/ui/src/notifications.ts", x.notif.t);
      set(x.cache.a.id, AgentStatus.NEEDS_INPUT, "Which cache should the usage poller use: an in-memory LRU, or SQLite so it survives a daemon restart?", x.cache.t);
      set(x.docs.a.id, AgentStatus.ERROR, "API Error: Rate limit reached", x.docs.t);
      set(x.stop.a.id, AgentStatus.DONE, "stopped", { ...x.stop.t, endedOnPurpose: true });
      set(x.child.a.id, AgentStatus.IDLE, "Added 6 redirect tests; all pass.", x.child.t);
      set(x.idle.a.id, AgentStatus.IDLE, "Reviewed #131: two comments on the polling interval.", x.idle.t);
      set(x.idle.a.id, AgentStatus.NEEDS_INPUT, "Claude is waiting for your input", x.idle.t);
      set(
        x.long.a.id,
        AgentStatus.IDLE,
        "Grouped /agents by state: needs input first, then running, idle and the ones finished in the last six hours, with agent-opened sessions folded into their parent as a count.",
        x.long.t,
      );
    }
    const prWt = [...daemon.prs.entries()].find(([, p]) => p.pullRequest?.number === 131)?.[0];
    if (prWt) daemon.setPr(prWt, { ...daemon.prs.get(prWt)!.pullRequest!, checksState: 3 /* SUCCESS */, checksPassed: 6, checksPending: 0 } as never);
  }, 2500);
}
// ?assistant=projects: add_project and clone_project cards (pending, cloning, done, failed)
if (params.get("assistant") === "projects") {
  const { AssistantActionStatus } = await import("@aven/protocol");
  const th = daemon.assistant.addThread("Add the eva-be folders as projects", [
    { role: "user", text: "Add the eva-be folders as projects" },
    { role: "assistant", text: "I proposed two repositories and a clone. `eva-be-core` is a project already." },
  ]);
  const clone = (name: string) => JSON.stringify({ url: `https://github.com/me/${name}.git`, dir: "/home/dev/aven/projects", name, destination: `/home/dev/aven/projects/${name}` });
  const on = { machineName: "devbox" };
  daemon.assistant.addAction(th.id, 2, { ...on, tool: "add_project", title: "Add project eva-be-api", paramsJson: JSON.stringify({ path: "/home/dev/src/eva-be-api", name: "eva-be-api", origin: "https://github.com/me/eva-be-api.git" }) });
  daemon.assistant.addAction(th.id, 2, { ...on, tool: "add_project", title: "Add project eva-be-jobs", paramsJson: JSON.stringify({ path: "/home/dev/src/eva-be-jobs", name: "eva-be-jobs", folder: "/home/dev/src/worktrees/eva-be-jobs-retry-budget", origin: "git@github.com:me/eva-be-jobs.git" }) });
  const running = daemon.assistant.addAction(th.id, 2, { ...on, tool: "clone_project", title: "Clone eva-docs as a project", status: AssistantActionStatus.RUNNING, paramsJson: clone("eva-docs") });
  setInterval(() => daemon.assistant.progressAction(running.id, "Receiving objects", 40), 500);
  daemon.assistant.addAction(th.id, 2, { ...on, tool: "clone_project", title: "Clone eva-web as a project", status: AssistantActionStatus.DONE, resultJson: JSON.stringify({ summary: "Cloned and added project eva-web", link: "aven://project/prj_1" }), paramsJson: clone("eva-web") });
  daemon.assistant.addAction(th.id, 2, { ...on, tool: "clone_project", title: "Clone eva-secret as a project", status: AssistantActionStatus.FAILED, error: "remote: Repository not found.\nfatal: repository 'https://github.com/me/eva-secret.git/' not found", paramsJson: clone("eva-secret") });
  localStorage.setItem("aven.assistant", JSON.stringify({ width: 400, threadId: th.id }));
}
// ?assistant=commands: command lines, run_command cards in every state, and Auto-run on
if (params.get("assistant") === "commands") {
  const { AssistantActionStatus } = await import("@aven/protocol");
  daemon.assistant.setSettings("claude-code", "", { commandMode: "auto" });
  const df = "Filesystem      Size  Used Avail Use% Mounted on\n/dev/nvme0n1p1  200G  151G   49G  76% /\ntmpfs           7.7G  1.2M  7.7G   1% /tmp\n";
  const th = daemon.assistant.addThread("Why is the build slow?", [
    { role: "user", text: "Is the disk full? Then run the tests." },
    {
      role: "assistant",
      text: "The disk is at 76%. One test fails.",
      tools: [
        { name: "list_projects", summary: "Read 1 project" },
        { name: "run_command", command: { command: "df -h", machineName: "devbox", cwd: "/home/dev", reason: "read_only", result: { output: df } } },
        { name: "run_command", command: { command: "pnpm test --filter @aven/ui -- --reporter=dot && echo done", machineName: "devbox", cwd: "/home/dev/src/aven", reason: "auto", result: { output: "ok store\n".repeat(20) + "FAIL cards.test.tsx\n", exitCode: 1, truncated: true } } },
        { name: "run_command", isError: true, command: { command: "sleep 600", machineName: "devbox", cwd: "~", reason: "auto", error: "Stopped before it finished." } },
      ],
    },
  ]);
  const cmd = { tool: "run_command", title: "Run a command", machineName: "devbox" };
  const p = (command: string, cwd = "~/src/aven") => JSON.stringify({ command, cwd });
  daemon.assistant.addAction(th.id, 2, { ...cmd, paramsJson: p("rm -rf node_modules && pnpm install --frozen-lockfile | tail -n 20", "~") });
  daemon.assistant.addAction(th.id, 2, { ...cmd, status: AssistantActionStatus.RUNNING, paramsJson: p("make build") });
  daemon.assistant.addAction(th.id, 2, { ...cmd, status: AssistantActionStatus.DONE, paramsJson: p("make lint"), resultJson: JSON.stringify({ summary: "Exit code 0", exit_code: 0, output: "" }) });
  daemon.assistant.addAction(th.id, 2, { ...cmd, status: AssistantActionStatus.DONE, paramsJson: p("make test"), resultJson: JSON.stringify({ summary: "Exit code 2", exit_code: 2, output: "--- FAIL: TestClone (0.02s)\nmake: *** [test] Error 1\n" }) });
  localStorage.setItem("aven.assistant", JSON.stringify({ width: 400, threadId: th.id }));
}
// ?assistant=web: a thread with every web_fetch card state (pending with a long URL, allowed, timed out, blocked)
// and two allowed sites in Settings › Assistant. Open Ask Aven to see it.
if (params.get("assistant") === "web") {
  const { AssistantActionStatus } = await import("@aven/protocol");
  daemon.assistant.setSettings("claude-code", "", { fetchAllowedHosts: { hosts: ["docs.python.org", "pkg.go.dev"] } });
  const th = daemon.assistant.addThread("How do I install uv on Linux?", [
    { role: "user", text: "How do I install uv on Linux?" },
    { role: "assistant", text: "The install page has the current steps. I asked to open it; the card below waits for you." },
  ]);
  const long = "https://docs.astral.sh/uv/getting-started/installation/?platform=linux&method=standalone-installer&shell=bash#installing-uv";
  daemon.assistant.addAction(th.id, 2, { tool: "web_fetch", title: "Open docs.astral.sh/uv/getting-started/installation/?", paramsJson: JSON.stringify({ url: long, host: "docs.astral.sh", reason: "The current install command for Linux and how to update uv afterwards." }) });
  daemon.assistant.addAction(th.id, 2, { tool: "web_fetch", title: "Open github.com/astral-sh/uv/releases?", status: AssistantActionStatus.DONE, resultJson: JSON.stringify({ summary: "Allowed. github.com opens without asking from now on", always: true }), paramsJson: JSON.stringify({ url: "https://github.com/astral-sh/uv/releases", host: "github.com", reason: "The latest release number." }) });
  daemon.assistant.addAction(th.id, 2, { tool: "web_fetch", title: "Open pypi.org/project/uv/?", status: AssistantActionStatus.DISMISSED, error: "No answer within 5 minutes, so the page was not opened.", paramsJson: JSON.stringify({ url: "https://pypi.org/project/uv/", host: "pypi.org" }) });
  daemon.assistant.addAction(th.id, 2, { tool: "web_fetch", title: "Blocked: 169.254.169.254/latest/meta-data/iam/", status: AssistantActionStatus.FAILED, error: "Blocked without asking: it points at a private or local address (169.254.169.254).", paramsJson: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data/iam/", host: "169.254.169.254" }) });
  localStorage.setItem("aven.assistant", JSON.stringify({ width: 420, threadId: th.id }));
}
// ?chat=working|ask|question|draft|commands|panels: the fix-login Claude Code agent as a chat (chatSample.ts), its tab open; ?chat=...,term shows
// it switched to the terminal (the pane's Chat | Terminal switch).
const chatParam = params.get("chat");
if (chatParam !== null) {
  const { addChatSample } = await import("../chatSample.js");
  const [mode = "working", view] = chatParam.split(",");
  const sid = await addChatSample(daemon, mode);
  const login = [...daemon.worktrees.values()].find((w) => w.branch === "fix-login");
  if (sid && login) localStorage.setItem("aven.nav.place", JSON.stringify({ machine: "", view: { kind: "worktree", worktreeId: login.id }, tabs: { [`/${login.id}`]: sid }, lastWorktree: {} }));
  if (sid && view === "term") (await import("../../chat/viewMode.js")).setAgentView(sid, "terminal");
  if (view === "fail") daemon.panelFail = "a panel is open in the terminal; close it there (Esc)";
}
// ?graph: a project run by a coordinator with three workers (graph/), opened in its main checkout;
// ?graph=graph opens the project graph instead; ?graph=graph,list its list view; ?graph=live (or graph=graph,live) also plays an interaction every 2.5 s.
const graphParam = params.get("graph");
if (graphParam !== null) {
  const { addGraphSample } = await import("../graphSample.js");
  const g = addGraphSample(daemon);
  const flags = graphParam.split(",");
  const view = flags.includes("graph") ? { kind: "graph", projectId: g.project.id } : { kind: "worktree", worktreeId: g.main.id };
  localStorage.setItem("aven.nav.place", JSON.stringify({ machine: "", view, tabs: { [`/${g.main.id}`]: g.coord.sessionId }, lastWorktree: { "": g.main.id } }));
  localStorage.setItem("aven.graphView", JSON.stringify({ [`/${g.project.id}`]: { list: flags.includes("list"), closed: [] } }));
  if (flags.includes("live")) setInterval(g.tick, 2500);
  // For captures: the sample and the fake daemon behind it.
  Object.assign(window, { graphSample: g, graphDaemon: daemon });
}
// ?machine-update=waiting|waiting-error|failed|upgraded|restarted: build-01's avend is older than the host's in that state.
const machineUpdate = params.get("machine-update");
if (machineUpdate) {
  const { RemoteDaemonUpdateState } = await import("@aven/protocol");
  const m = [...daemon.machines.values()].find((x) => x.name === "build-01")!;
  const base = { fromVersion: "v0.5.7", toVersion: "v0.5.24", atUnixMs: BigInt(Date.now()) };
  const waiting = { ...base, state: RemoteDaemonUpdateState.WAITING, terminals: 2, agents: 1 };
  const updates = {
    waiting,
    "waiting-error": { ...waiting, error: "cannot pause the terminals for the upgrade: session s_4 did not stop in 5s" },
    failed: { ...base, state: RemoteDaemonUpdateState.FAILED, error: "it is still v0.5.7 after a restart" },
    upgraded: { ...base, state: RemoteDaemonUpdateState.UPGRADED, kept: true, lost: ["port forward 3000: listener re-created"] },
    restarted: { ...base, state: RemoteDaemonUpdateState.UPGRADED, kept: false },
  };
  const u = (updates as Record<string, (typeof updates)[keyof typeof updates]>)[machineUpdate];
  if (u) daemon.setMachineUpdate(m.id, u.state === RemoteDaemonUpdateState.UPGRADED ? "v0.5.24" : "v0.5.7", u);
}
// ?usage=live|stale|error|accounts: the status bar's Claude Code usage in that state (live on, reported 37 min ago
// with live off, live failing, two machines on one account).
const usageParam = params.get("usage");
if (usageParam) {
  const { create } = await import("@bufbuild/protobuf");
  const { UsageSnapshotSchema } = await import("@aven/protocol");
  const now = Date.now();
  const hour = 3_600_000;
  const windows = (five: number, week: number) => [
    { id: "five_hour", windowMinutes: 300, usedPercent: five, resetsAtUnixMs: BigInt(now + 3.2 * hour) },
    { id: "seven_day", windowMinutes: 10080, usedPercent: week, resetsAtUnixMs: BigInt(now + 52 * hour) },
  ];
  const build = [...daemon.remotes.values()].find((r) => r.hostname === "build-01");
  const live = usageParam !== "stale";
  daemon.usageSettings.liveClaude = live;
  const host = {
    cli: "claude-code",
    accountKey: "acct-a",
    ...(usageParam === "live"
      ? { source: "live", liveEnabled: true, observedAtUnixMs: BigInt(now - 15_000), windows: windows(61, 79) }
      : usageParam === "stale"
        ? { source: "statusline", model: "Opus 5.5", observedAtUnixMs: BigInt(now - 37 * 60_000), windows: windows(9, 70) }
        : usageParam === "error"
          ? { source: "live", liveEnabled: true, liveError: "Claude login expired: run claude once", observedAtUnixMs: BigInt(now - 26 * 60_000), windows: windows(58, 78) }
          : { source: "statusline", model: "Opus 5.5", observedAtUnixMs: BigInt(now - 41 * 60_000), windows: windows(9, 70) }),
  };
  daemon.usage.set("claude-code", create(UsageSnapshotSchema, host));
  if (usageParam === "accounts" && build) {
    build.usageSettings.liveClaude = true;
    build.usage.set("claude-code", create(UsageSnapshotSchema, { cli: "claude-code", accountKey: "acct-a", source: "live", liveEnabled: true, observedAtUnixMs: BigInt(now - 20_000), windows: windows(61, 79) }));
  }
}
// ?telegram=bot|expiring|paired|group|conflict|refused|quiet (expiring: pairing codes last 1 s; quiet: paired, notifications off and notifications only): Settings › Telegram in that state (none: no bot yet).
const tgParam = params.get("telegram");
if (tgParam) {
  const { create } = await import("@bufbuild/protobuf");
  const { TelegramState, TelegramStatusSchema } = await import("@aven/protocol");
  daemon.telegram = create(TelegramStatusSchema, {
    tokenSet: true, botUsername: "devbox_aven_bot", botName: "Dev box", enabled: true, state: TelegramState.RUNNING, tokenStorage: "keychain",
    ...(tgParam === "paired" || tgParam === "group" ? { privateChat: true, user: { id: 42n, name: "Tien Nguyen", username: "tien", pairedAtUnixMs: 1n } } : {}),
    ...(tgParam === "quiet" ? { privateChat: true, notificationsOff: true, notificationsOnly: true, user: { id: 42n, name: "Tien Nguyen", username: "tien", pairedAtUnixMs: 1n } } : {}),
    ...(tgParam === "group" ? { group: { id: -100777n, title: "Aven agents", forum: true, topics: 3 } } : {}),
    ...(tgParam === "conflict"
      ? { state: TelegramState.CONFLICT, error: "This bot is polled elsewhere (another Aven daemon or program uses the same token, or a webhook is set). Use one bot per machine. Telegram said: Conflict: terminated by other getUpdates request" }
      : {}),
    ...(tgParam === "refused" ? { state: TelegramState.ERROR, error: "Telegram refused the bot token (it was revoked?). Paste a new one from @BotFather." } : {}),
  });
}
// Each remote's daemon gets the same bot state, so Settings › Telegram shows a remote with a bot too.
if (tgParam) for (const r of daemon.remotes.values()) r.telegram = daemon.telegram;
// ?telegram=… opens on Settings.
if (tgParam) localStorage.setItem("aven.nav.place", JSON.stringify({ machine: "", view: { kind: "settings" }, tabs: {}, lastWorktree: {} }));
if (tgParam === "expiring") daemon.telegramPairingMs = 1000;
// ?asstlong: Ask Aven opens on a long thread that ends in a create_theme card (⌘J; the shell must not scroll).
if (params.has("asstlong")) {
  const msgs = Array.from({ length: 24 }, (_, i) => ({
    role: (i % 2 ? "assistant" : "user") as "user" | "assistant",
    text: i % 2 ? `Answer ${i}: ${"The sidebar lists every machine, project and worktree; the status bar shows the daemon and agents. ".repeat(3)}` : `Question ${i}: what changed in the shell?`,
  }));
  const th = daemon.assistant.addThread("Make me a dusk theme", msgs);
  const dusk = { name: "Dusk", mode: "dark", extends: "Aven Green", dark: { background: "#14121a", "aven-accent": "#b48cff" } };
  daemon.assistant.addAction(th.id, msgs.length, { tool: "create_theme", title: "Create theme Dusk and apply it", machineName: "laptop (host)", paramsJson: JSON.stringify({ theme: dusk, apply: true }) });
  localStorage.setItem("aven.assistant", JSON.stringify({ width: 400, threadId: th.id }));
}
// ?nocodex: Codex is not installed (the new-tab KindRow's disabled icon and its caption).
if (params.has("nocodex")) daemon.setKinds(daemon.kinds.map((k) => (k.id === "codex" ? { ...k, installed: false, version: "" } : k)));
const conn = fakeConnection(daemon);
conn.connect();

// avenSpawn(parentSessionId, title, kind?): what `aven terminal open` (or `aven agent start --kind`) from that terminal does
// (it closes by itself after a clean exit). avenExit(id, code): its process ends on its own; avenClose(id): closed on purpose.
Object.assign(globalThis, {
  avenSpawn: (parent: string, title: string, kind?: string) => {
    const p = daemon.sessions.get(parent);
    if (!p) throw new Error(`no session ${parent}`);
    if (kind) {
      const a = daemon.addAgent({ worktreeId: p.worktreeId, kind, status: AgentStatus.WORKING, parentAgentId: p.agentId }, `${title}\r\n`, parent);
      return a.sessionId;
    }
    return daemon.addSession({ worktreeId: p.worktreeId, title, argv: ["/bin/zsh"], parentSessionId: parent, autoClose: true }, `$ ${title}\r\n`).id;
  },
  avenExit: (id: string, code: number) => daemon.exitSession(id, code),
  avenClose: (id: string) => daemon.closeSession(id),
  avenSessions: (path: string) => [...daemon.sessions.values()].filter((s) => daemon.worktrees.get(s.worktreeId)?.path.endsWith(path)).map((s) => ({ id: s.id, title: s.title, agentId: s.agentId })),
});

// Keep the working agent busy so live output is visible.
const working = [...daemon.agents.values()].find((a) => a.status === AgentStatus.WORKING);
if (working) {
  let n = 0;
  setInterval(() => daemon.appendOutput(working.sessionId, `  ok  github/checks_test.go:${40 + (n++ % 60)}\r\n`), 1500);
}

const cdp = paintedCdpBrowser();
const opened: string[] = [];
// ?web: no embedded browser, like the web client.
const browserHost = params.has("web") ? undefined : iframeBrowserHost();

// ?clipimage: the desktop clipboard holds a screenshot (terminal "Paste image"); a 1x1 PNG.
const clipPng = Uint8Array.from(atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=="), (ch) => ch.charCodeAt(0));
const clipboard = params.has("clipimage") ? { read: async () => clipPng, has: async () => true } : undefined;

// ?routes=1|5: remote access on at the Tailscale address, with that many tailnet peers whose replies go through WARP.
if (params.has("routes")) {
  const n = Number(params.get("routes")) || 1;
  const names = ["iPhone", "iPad", "Pixel 8", "work-laptop", "studio-mac"];
  daemon.remoteAccess = { ...daemon.remoteAccess, enabled: true, bindAddress: "100.101.102.103", port: 7420, urls: ["http://100.101.102.103:7420/"],
    interfaces: [...daemon.remoteAccess.interfaces, { $typeName: "aven.v1.NetworkInterface", name: "utun0", addresses: ["100.96.0.39"], isTailscale: false, tailscaleAddresses: [], userspace: false }],
    misroutedPeers: names.slice(0, n).map((name, i) => ({ $typeName: "aven.v1.MisroutedPeer", name, address: `100.101.2.${3 + i}`, interface: "utun0", vpn: "Cloudflare WARP", vpnRange: "100.96.0.0/12", os: "iOS", paired: i === 0 })) };
}

// ?mode=dark|light: the theme mode, as Settings › Appearance stores it in the web client.
const mode = params.get("mode");
if (mode === "dark" || mode === "light") localStorage.setItem("aven.theme", JSON.stringify({ themeId: "aven-green", mode, accent: null }));

// ?update=available|downloading|stalled|ready|error: a desktop updater in that state (the update card, the pill).
// downloading presses Retry on a failed download first, the way a download shows on the card.
const updateParam = params.get("update");
let updateView: UpdateView = { status: { state: "idle" }, currentVersion: "0.3.0", channel: "prerelease", auto: true, lastChecked: null };
const updateSubs = new Set<(v: UpdateView) => void>();
const setUpdate = (status: UpdateState) => ((updateView = { ...updateView, status }), updateSubs.forEach((cb) => cb(updateView)));
// ?notify: Settings › Notifications as in the macOS app; ?notify=refused: macOS answers a test with a refusal.
const osSubs = new Set<(e: OsNotificationEvent) => void>();
const osNotifications: OsNotificationsHost | undefined = params.has("notify")
  ? {
      show: (n) => {
        console.info("notification", n);
        if (params.get("notify") === "refused") osSubs.forEach((cb) => cb({ type: "failed", id: n.id, message: "UNErrorDomain error 1." }));
      },
      withdraw: (ids) => console.info("withdrawn", ids),
      setBadge: (n) => console.info("badge", n),
      openSettings: () => {},
      onEvent: (cb) => (osSubs.add(cb), () => void osSubs.delete(cb)),
    }
  : undefined;
const updates: UpdatesHost | undefined = updateParam
  ? {
      send: (c) => console.log("update command", c),
      onView: (cb) => (updateSubs.add(cb), () => updateSubs.delete(cb)),
      request: () => updateSubs.forEach((cb) => cb(updateView)),
      openLogs: () => console.log("open logs folder"),
    }
  : undefined;
if (updateParam) {
  localStorage.removeItem("aven.update.later");
  const v = "0.4.0";
  setTimeout(() => {
    if (updateParam === "available") setUpdate({ state: "available", version: v, notes: "• Update card in the corner when a new version is out\n• Fixes", manual: true });
    if (updateParam === "ready") setUpdate({ state: "ready", version: v });
    if (updateParam === "stalled") {
      setUpdate({ state: "downloading", version: v, percent: 1, transferred: 1_550_000, total: 154_671_689 });
      setTimeout(() => setUpdate({ state: "stalled", version: v, transferred: 1_550_000, total: 154_671_689, message: "No data received for 60 s." }), 100);
    }
    if (updateParam === "error" || updateParam === "downloading") {
      // Separate tasks, as the shell's IPC events arrive.
      setUpdate({ state: "downloading", version: v, percent: 71, transferred: 110_000_000, total: 154_671_689 });
      setTimeout(() => setUpdate({ state: "error", message: "net::ERR_CONNECTION_RESET while downloading Aven-0.4.0-arm64-mac.zip" }), 100);
    }
    if (updateParam === "downloading") {
      setTimeout(() => {
        [...document.querySelectorAll<HTMLButtonElement>(".update-card button")].find((b) => b.textContent === "Retry")?.click();
        setTimeout(() => setUpdate({ state: "downloading", version: v, percent: 62, transferred: 96_000_000, total: 154_671_689 }), 100);
      }, 400);
    }
  }, 800);
}

// ?daemon=waiting|waiting-error|outdated|failed: the desktop's check of the background service in that state.
// ?project=<name>: open on that project's settings page (?project=aven&section=worktrees).
if (params.get("project")) {
  const p = [...daemon.projects.values()].find((x) => x.name === params.get("project"));
  if (p) {
    const view = { kind: "project", projectId: p.id };
    localStorage.setItem("aven.nav.place", JSON.stringify({ machine: "", view, tabs: {}, lastWorktree: {} }));
  }
}
const daemonParam = params.get("daemon");
const daemonNotices: Record<string, DaemonNotice> = {
  waiting: { state: "waiting", running: "v0.5.15", bundled: "v0.5.20", terminals: 1, agents: 0 },
  "waiting-error": { state: "waiting", running: "v0.5.15", bundled: "v0.5.20", terminals: 2, agents: 1, upgradeError: "cannot pause the terminals" },
  outdated: { state: "outdated", running: "v0.5.15", bundled: "v0.5.20", terminals: 2, agents: 1 },
  failed: { state: "failed", message: "the background service is still v0.5.15" },
};
const daemonNotice = daemonParam ? daemonNotices[daemonParam] : undefined;
const daemonHost: DaemonHost | undefined = daemonNotice
  ? { send: (c) => console.log("daemon command", c), onNotice: (cb) => (cb(daemonNotice), () => {}), request: () => {} }
  : undefined;

// ?remote-instant: an instant terminal here and a saved agent started machine-wide on build-01 (an instant agent
// in its home folder), both in the instant window: the remote one's tab follows, led by its machine's name.
if (params.has("remote-instant")) {
  daemon.addSession({ worktreeId: "", instant: true, cwd: "/home/dev", title: "zsh" }, "dev@devbox ~ % \r\n");
  const build = [...daemon.remotes.values()].find((r) => r.hostname === "build-01")!;
  build.addAgent(
    { worktreeId: "", kind: "claude-code", instant: true, cwd: "/home/ci", profile: "memory-cleanup", status: AgentStatus.WORKING },
    "Freeing memory on build-01: 3 stale node processes hold 2.1 GB.\r\n",
  );
}
if (params.has("files")) await (await import("./files.js")).seedFiles(daemon);
// ?startup: the app just started and build-01 is still connecting (no last known state yet), with its worktree
// view restored; ?startup=home: on Home. ?startup=failed: build-01's connection failed. ?startup=reconnect: build-01
// is listed, then drops and reconnects (its last known state stays on screen).
if (params.has("startup")) {
  const { MachineState } = await import("@aven/protocol");
  const m = [...daemon.machines.values()].find((x) => x.name === "build-01")!;
  const mode = params.get("startup");
  if (mode === "reconnect") setTimeout(() => daemon.setMachineState(m.id, MachineState.CONNECTING, "connection lost; reconnecting"), 1500);
  else if (mode === "failed") daemon.setMachineState(m.id, MachineState.ERROR, "ssh: connect to host build-01 port 22: Connection refused; retrying in 4s");
  else daemon.setMachineState(m.id, MachineState.CONNECTING, "starting avend");
  const wt = [...daemon.remotes.get(m.id)!.worktrees.values()].find((w) => !w.isMain)!;
  const view = params.get("startup") === "" ? { kind: "worktree", worktreeId: wt.id } : { kind: "home" };
  localStorage.setItem("aven.nav.place", JSON.stringify({ machine: m.id, view, tabs: {}, lastWorktree: { [m.id]: wt.id } }));
}

Object.assign(window, { daemon, conn, cdp, opened, setUpdate });

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App
      connection={conn}
      pickDirectory={params.has("picker") ? async () => "/home/dev/src/picked" : undefined}
      openExternal={(url) => void opened.push(url)}
      hostFiles={params.has("web") ? undefined : { open: async (p) => (opened.push(`open ${p}`), ""), reveal: (p) => void opened.push(`reveal ${p}`) }}
      readClipboardImage={clipboard?.read}
      clipboardHasImage={clipboard?.has}
      browserHost={browserHost}
      cdpSocket={cdp.factory}
      localClient={!params.has("web")}
      updates={updates}
      daemonHost={daemonHost}
      {...(osNotifications ? { osNotifications } : {})}
    />
  </StrictMode>,
);

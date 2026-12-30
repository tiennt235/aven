import { create } from "@bufbuild/protobuf";
import { AgentPermission, AgentStatus, ChatRole, ChecksState, WorktreeActivityKind, WorktreeSchema, CoderStatusSchema, DeviceSchema, TranscriptMessageSchema, TranscriptSummarySchema, CoderWorkspaceStatus, PortForwardState, MachineState, Mergeable, PullRequestState, ReviewDecision, SshConfigHostSchema, UsageSnapshotSchema, MachineStatsSchema } from "@aven/protocol";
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

  // GitHub origins: aven's owner has an avatar (an identicon drawn here), web-console's owner has none (offline).
  d.avatars.set("aven-dev", new TextEncoder().encode(SAMPLE_AVATAR));
  // Last activity, minutes ago, as avend reports it.
  const ago = (min: number, kind: WorktreeActivityKind) => ({ lastActivityUnixMs: BigInt(Date.now() - min * 60_000), lastActivityKind: kind });
  const aven = d.addProject({ path: "/home/dev/src/aven", originUrl: "git@github.com:aven-dev/aven.git" });
  const main = [...d.worktrees.values()].find((w) => w.projectId === aven.id)!;
  d.worktrees.set(main.id, create(WorktreeSchema, { ...main, ...ago(3 * 24 * 60, WorktreeActivityKind.COMMIT) }));
  const login = d.addWorktree({ projectId: aven.id, path: "/home/dev/aven/workspaces/aven/fix-login", branch: "fix-login", dirty: true, ...ago(4, WorktreeActivityKind.AGENT) });
  const prs = d.addWorktree({ projectId: aven.id, path: "/home/dev/aven/workspaces/aven/pr-tracking", branch: "pr-tracking", ...ago(0, WorktreeActivityKind.TERMINAL) });
  const docs = d.addWorktree({ projectId: aven.id, path: "/home/dev/aven/workspaces/aven/docs-refresh", branch: "docs-refresh", dirty: true, ...ago(3 * 60, WorktreeActivityKind.FILES) });
  const dots = d.addProject({ path: "/home/dev/src/dotfiles" });
  d.addProject({ path: "/home/dev/src/web-console", originUrl: "https://github.com/acme-labs/web-console.git" });
  d.addProject({ path: "/home/dev/src/ml_pipeline", originUrl: "https://gitlab.com/acme/ml_pipeline.git" });

  d.addSession(
    { worktreeId: main.id },
    `${prompt("~/src/aven", "main")}git log --oneline -3\r\n` +
      `${yellow("b1fa4b6")} M1 foundation: protocol contract, handler registry, store, events\r\n` +
      `${yellow("eb3bc0f")} CI: disable setup-node package cache in cross-build job\r\n` +
      `${yellow("bd9e222")} M0: daemon, protocol, desktop shell skeleton\r\n${prompt("~/src/aven", "main")}`,
  );

  d.addAgent(
    { worktreeId: login.id, kind: "claude-code", profile: "reviewer", prompt: "Fix the login redirect loop", status: AgentStatus.NEEDS_INPUT, statusDetail: "Allow Bash(pnpm test --filter auth)?" },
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
    { worktreeId: prs.id, kind: "codex", prompt: "Poll GitHub GraphQL for PR checks", status: AgentStatus.WORKING, skipPermissions: true },
    `${bold("codex")} ${dim("0.98.0")}\r\n> Poll GitHub GraphQL for PR checks\r\n\r\n• Planning changes to daemon/internal/github\r\n• Running ${bold("go test ./internal/github/...")}\r\n`,
  );
  const shell = d.addSession({ worktreeId: prs.id }, `${prompt("pr-tracking", "pr-tracking")}make lint\r\nok\r\n${prompt("pr-tracking", "pr-tracking")}exit 1\r\n`);
  d.exitSession(shell.id, 1);

  d.addAgent(
    { worktreeId: docs.id, kind: "claude-code", profile: "reviewer", prompt: "Update README for M1", status: AgentStatus.IDLE },
    `${bold("✻ Claude Code")}\r\n> Update README for M1\r\n● Done. README now covers projects and worktrees.\r\n`,
  );
  const failed = d.addAgent({ worktreeId: docs.id, kind: "codex", prompt: "Regenerate screenshots", status: AgentStatus.ERROR, statusDetail: "exit status 2" });
  d.exitSession(failed.sessionId, 2);

  void dots;

  // --- pull requests (M2) ---
  const gh = "https://github.com/dev/aven";
  d.setPr(login.id, {
    number: 128,
    title: "Fix the login redirect loop",
    url: `${gh}/pull/128`,
    state: PullRequestState.OPEN,
    headBranch: "fix-login",
    baseBranch: "main",
    author: "dev",
    checksState: ChecksState.FAILURE,
    checksTotal: 6,
    checksPassed: 4,
    checksFailed: 1,
    checksPending: 1,
    unfinishedOrFailedChecks: [
      { name: "ci / test (ubuntu)", state: "failure", url: `${gh}/actions/runs/9001/job/1` },
      { name: "ci / e2e", state: "in_progress", url: `${gh}/actions/runs/9001/job/2` },
    ],
    reviewDecision: ReviewDecision.CHANGES_REQUESTED,
    unresolvedThreads: 2,
    mergeable: Mergeable.MERGEABLE,
  });
  d.checkLogs.set(
    "ci / test (ubuntu)",
    "=== RUN   TestRefreshBeforeCookie\n    session_test.go:88: got redirect to /login, want /home\n--- FAIL: TestRefreshBeforeCookie (0.02s)\nFAIL\tgithub.com/dev/aven/auth\t0.311s",
  );
  d.setPr(prs.id, {
    number: 131,
    title: "PR tracking: poll checks and reviews",
    url: `${gh}/pull/131`,
    state: PullRequestState.OPEN,
    isDraft: true,
    headBranch: "pr-tracking",
    checksState: ChecksState.PENDING,
    checksTotal: 6,
    checksPassed: 3,
    checksPending: 3,
    unfinishedOrFailedChecks: [{ name: "ci / build", state: "queued", url: `${gh}/actions/runs/9002` }],
    reviewDecision: ReviewDecision.REVIEW_REQUIRED,
    mergeable: Mergeable.UNKNOWN,
  });
  d.setPr(docs.id, {
    number: 119,
    title: "Docs: M1 walkthrough",
    url: `${gh}/pull/119`,
    state: PullRequestState.MERGED,
    headBranch: "docs-refresh",
    checksState: ChecksState.SUCCESS,
    checksTotal: 6,
    checksPassed: 6,
    reviewDecision: ReviewDecision.APPROVED,
  });
  d.setPr(main.id, null);
  const fresh = d.addWorktree({ projectId: aven.id, path: "/home/dev/aven/workspaces/aven/ssh-remotes", branch: "ssh-remotes", ...ago(17 * 24 * 60, WorktreeActivityKind.COMMIT) });
  // Orca-style worktrees: branches share a long prefix, directories tell them apart.
  const graph = d.addWorktree({ projectId: aven.id, path: "/home/dev/aven/workspaces/aven/ui-graph", branch: "team-dev/ui-graph-explorer", ...ago(42, WorktreeActivityKind.AGENT) });
  d.addAgent({ worktreeId: graph.id, kind: "claude-code", prompt: "Explore the graph view", status: AgentStatus.DONE });
  d.setPr(fresh.id, null);

  // --- remote machines (M3) ---
  d.sshHosts = [
    create(SshConfigHostSchema, { alias: "build-01", hostname: "10.20.0.11", user: "ci" }),
    create(SshConfigHostSchema, { alias: "gpu-box", hostname: "gpu.lan", user: "dev", port: 2222 }),
    create(SshConfigHostSchema, { alias: "mac-mini", hostname: "mac-mini.local" }),
  ];
  const build = new FakeDaemon({ latencyMs, hostname: "build-01" });
  build.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" }]);
  const api = build.addProject({ path: "/srv/src/api" });
  const perf = build.addWorktree({ projectId: api.id, path: "/srv/aven/workspaces/api/perf-cache", branch: "perf-cache", dirty: true });
  build.addAgent(
    { worktreeId: perf.id, kind: "claude-code", prompt: "Profile the cache layer", status: AgentStatus.NEEDS_INPUT, statusDetail: "Allow Bash(go test -bench .)?" },
    `${bold("✻ Claude Code")}\r\n> Profile the cache layer\r\n● Reading internal/cache/lru.go\r\n${yellow("?")} Allow ${bold("Bash(go test -bench .)")}? ${dim("[y/n]")} `,
  );
  build.addAgent({ worktreeId: perf.id, kind: "claude-code", prompt: "Write benchmarks", status: AgentStatus.WORKING });
  const m1 = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01", user: "ci" } } }, build);
  d.connectMachine(m1.id);
  // Status bar: Claude Code usage on the host, Codex on build-01, which is busy.
  const now = Date.now();
  const hour = 3_600_000;
  d.usage.set("claude-code", create(UsageSnapshotSchema, {
    cli: "claude-code", source: "statusline", model: "Opus 5.5", observedAtUnixMs: BigInt(now - 3 * 60_000),
    windows: [
      { id: "five_hour", windowMinutes: 300, usedPercent: 4, resetsAtUnixMs: BigInt(now + 3.2 * hour) },
      { id: "seven_day", windowMinutes: 10080, usedPercent: 27, resetsAtUnixMs: BigInt(now + 52 * hour) },
    ],
  }));
  build.usage.set("codex", create(UsageSnapshotSchema, {
    cli: "codex", source: "codex-session", observedAtUnixMs: BigInt(now - 25 * 60_000),
    windows: [
      { id: "five_hour", windowMinutes: 300, usedPercent: 88, resetsAtUnixMs: BigInt(now + 1.5 * hour) },
      { id: "seven_day", windowMinutes: 10080, usedPercent: 41, resetsAtUnixMs: BigInt(now + 100 * hour) },
    ],
  }));
  build.stats = create(MachineStatsSchema, {
    cpuPercent: 91, cpuCount: 32, loadAverage: [28.4, 22.1, 15.0], memUsedBytes: 118_000_000_000n, memTotalBytes: 128_849_018_880n,
    swapUsedBytes: 1_000_000_000n, swapTotalBytes: 8_589_934_592n,
    disks: [{ path: "/home/ci", usedBytes: 700_000_000_000n, totalBytes: 1_000_000_000_000n }, { path: "/srv/src/api", usedBytes: 1_900_000_000_000n, totalBytes: 2_000_000_000_000n }],
    netRxBytesPerSec: 24_000_000, netTxBytesPerSec: 3_100_000,
  });
  const m2 = d.addMachine({ name: "gpu-box", target: { case: "ssh", value: { host: "gpu-box", port: 2222 } } });
  d.setMachineState(m2.id, MachineState.CONNECTING, "uploading avend linux/amd64 (61%)");
  const m3 = d.addMachine({ name: "mac-mini", target: { case: "ssh", value: { host: "mac-mini" } } });
  d.setMachineState(m3.id, MachineState.ERROR, "ssh: connect to host mac-mini.local port 22: Connection refused");
  // --- files and transfers (M5) ---
  const repo = "/home/dev/src/aven";
  d.fs.put(`${repo}/README.md`, readme);
  d.fs.put(`${repo}/go.work`, "go 1.26\n\nuse ./daemon\n");
  d.fs.put(`${repo}/package.json`, JSON.stringify({ name: "aven", private: true, scripts: { test: "pnpm -r test" } }, null, 2) + "\n");
  d.fs.put(`${repo}/.gitignore`, "node_modules/\nout/\n");
  d.fs.put(`${repo}/docs/PLAN.md`, "# Plan\n\n- M5: files and transfers\n");
  d.fs.put(`${repo}/docs/logo.png`, samplePng(160, 100));
  d.fs.put(`${repo}/docs/report.html`, "<!doctype html>\n<title>Weekly report</title>\n<h1>Weekly report</h1>\n");
  d.fs.put(`${repo}/daemon/cmd/avend/main.go`, mainGo);
  d.fs.put(`${repo}/daemon/internal/files/files.go`, "package files\n");
  d.fs.put(`${repo}/daemon/bin/avend`, new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0, 0, 0]));
  d.fs.put(`${repo}/dist/aven-0.1.0.AppImage`, new Uint8Array(6 * 1024 * 1024));
  d.fs.put("~/Downloads/build.log", "ok\n");
  // The fix-login worktree: a tree with git marks, ignored folders and searchable text.
  const wt = login.path;
  d.fs.put(`${wt}/README.md`, readme);
  d.fs.put(`${wt}/.gitignore`, "node_modules/\ndist/\n*.log\n");
  d.fs.put(`${wt}/package.json`, JSON.stringify({ name: "aven", private: true }, null, 2) + "\n");
  d.fs.put(`${wt}/go.work`, "go 1.26\n\nuse ./daemon\n");
  d.fs.put(`${wt}/docs/PLAN.md`, "# Plan\n\n- M3: agents (StartAgentRequest)\n- M5: files and transfers\n");
  d.fs.put(`${wt}/docs/logo.png`, samplePng(160, 100));
  d.fs.put(`${wt}/daemon/cmd/avend/main.go`, mainGo);
  d.fs.put(`${wt}/daemon/internal/agents/agents.go`, "package agents\n\n// Start runs the CLI for a StartAgentRequest in its worktree.\nfunc (s *Service) Start(ctx context.Context, req *avenv1.StartAgentRequest) (*avenv1.Agent, error) {\n\treturn s.spawn(ctx, req)\n}\n");
  d.fs.put(`${wt}/daemon/internal/agents/agents_test.go`, "package agents\n\nfunc TestStart(t *testing.T) {\n\treq := &avenv1.StartAgentRequest{Kind: \"claude-code\"}\n\t_ = req\n}\n");
  d.fs.put(`${wt}/packages/ui/src/auth/login.ts`, "export async function login(token: string) {\n  // TODO: refresh the token before it expires\n  return fetchSession(token);\n}\n");
  d.fs.put(`${wt}/packages/ui/src/auth/session.ts`, "export function fetchSession(token: string) {\n  return { token };\n}\n");
  d.fs.put(`${wt}/packages/protocol/src/client.ts`, "import type { StartAgentRequestSchema } from \"./gen/aven/v1/agents_pb.js\";\n\nexport function startAgent(req: Init<typeof StartAgentRequestSchema>) {\n  return request({ case: \"startAgent\", value: req });\n}\n");
  d.fs.put(`${wt}/proto/aven/v1/agents.proto`, "syntax = \"proto3\";\n\nmessage StartAgentRequest {\n  string worktree_id = 1;\n  string kind = 2;\n}\n");
  d.fs.put(`${wt}/node_modules/react/index.js`, "module.exports = {};\n");
  d.fs.put(`${wt}/dist/app.js`, "StartAgentRequest\n");
  d.fs.put(`${wt}/debug.log`, "ok\n");
  d.fs.put(`${wt}/.git/HEAD`, "ref: refs/heads/fix-login\n");
  d.gitStatus.set(wt, {
    "packages/ui/src/auth/login.ts": " M",
    "packages/ui/src/auth/session.ts": "??",
    "daemon/internal/agents/agents.go": "M ",
    "README.md": " M",
    "docs/logo.png": "A ",
    "node_modules/": "!!",
    "dist/": "!!",
    "debug.log": "!!",
  });
  build.fs.put("/home/ci/logs/bench-2026-12-07.txt", "BenchmarkLRU-8   1000000   1043 ns/op\n".repeat(400));
  build.fs.put("/home/ci/logs/old.txt", "x");
  build.fs.mkdirp("/srv/src/api/internal/cache");

  // One copy in progress (slow on purpose) and one that failed.
  d.transferChunk = 48 * 1024;
  d.transferStepMs = 700;
  d.fs.put("~/datasets/embeddings.parquet", new Uint8Array(3 * 1024 * 1024));
  d.startTransfer({ srcMachine: "", srcPath: "~/datasets/embeddings.parquet", dstMachine: m1.id, dstPath: "/home/ci/embeddings.parquet", overwrite: false });
  build.fs.put("/home/ci/README.md", "exists\n");
  d.startTransfer({ srcMachine: "", srcPath: `${repo}/README.md`, dstMachine: m1.id, dstPath: "/home/ci/README.md", overwrite: false });

  // M6: listening ports, forwards, a browser.
  d.setPorts([
    { port: 5173, address: "127.0.0.1", pid: 48211, processName: "node", command: "node node_modules/.bin/vite --port 5173", worktreeId: login.id },
    { port: 6006, address: "127.0.0.1", pid: 48390, processName: "node", command: "storybook dev -p 6006", worktreeId: docs.id },
    { port: 8080, address: "0.0.0.0", pid: 51002, processName: "python3", command: "python3 -m http.server 8080", worktreeId: main.id },
    { port: 5432, address: "127.0.0.1", pid: 912, processName: "postgres", command: "/usr/lib/postgresql/16/bin/postgres" },
  ]);
  build.setPorts([
    { port: 8000, address: "127.0.0.1", pid: 2201, processName: "uvicorn", command: "uvicorn api.main:app --reload", worktreeId: perf.id },
    { port: 9090, address: "0.0.0.0", pid: 2290, processName: "prometheus", command: "prometheus --config.file=prom.yml" },
    { port: 3000, address: "::", pid: 2311, processName: "node", command: "next dev", worktreeId: perf.id },
  ]);
  d.autoForward.add(m1.id);
  d.startPortForward(m1.id, 8000, "127.0.0.1", true);
  const waiting = d.startPortForward(m1.id, 9090);
  d.updateForward(waiting.id, { activeConnections: 0, state: PortForwardState.WAITING });
  const fw = [...d.forwards.values()][0]!;
  d.updateForward(fw.id, { activeConnections: 3 });
  // Forwarded by hand (Forward port…): a database by IP, and a closed port.
  d.startPortForward(m1.id, 5432, "10.0.3.7", false, 15432);
  const closed = d.startPortForward(m1.id, 6007);
  d.updateForward(closed.id, { state: PortForwardState.ERROR, error: "nothing listening on 127.0.0.1:6007" });

  // M7: agent profiles; M9: remote access on the Tailscale address with a paired phone.
  d.addProfile({
    name: "reviewer",
    kind: "claude-code",
    model: "opus",
    description: "Reviews the branch diff and leaves notes",
    soul: "You are a patient senior reviewer. You explain why, not only what, and you never rewrite code that works.",
    systemPrompt: "Review the diff of the current branch against its base. Report bugs and missing tests first, with file:line references. Do not edit files.",
    initialPrompt: "Review the changes on this branch.",
    skills: ["aven", "go-style"],
    memory: true,
    permission: AgentPermission.ACCEPT_EDITS,
    mcpServers: { github: { command: "github-mcp-server", args: ["stdio"] }, linear: { url: "https://mcp.linear.app/mcp", disabled: true } },
  });
  d.addProfile({ name: "ci-fixer", kind: "claude-code", description: "Reads failed CI logs and fixes the build" });
  d.addProfile({ name: "docs", kind: "codex", description: "Keeps README and docs/ current", permissionMode: "plan" });
  d.memories.set("reviewer", "# Notes\n\n- The maintainer prefers small PRs, one concern each.\n- Go tests run with `go test ./...` from daemon/.\n- CI fails on stale generated files: run `pnpm gen` after proto edits.\n");
  d.librarySkills = [{ name: "go-style", description: "House rules for Go: errors, naming, tests." }];
  d.claudeSkills = [{ name: "pdf", description: "Read and fill PDF files." }];
  build.addProfile({ name: "bench", kind: "claude-code", description: "Runs Go benchmarks and compares" });
  build.addProfile({ name: "janitor", kind: "claude-code", description: "Frees disk: old builds, caches, docker images" });
  // Bots: templates running machine-wide (Agents).
  d.addProfile({ name: "fleet-helper", kind: "claude-code", description: "Answers questions about the machines and their agents" });
  const helper = d.addAgent(
    {
      worktreeId: "", instant: true, kind: "claude-code", profile: "fleet-helper", status: AgentStatus.NEEDS_INPUT, statusDetail: "Allow Bash(docker system prune)?",
      lastMessage: "build-01 is at 91% disk. Most of it is **old Docker images** (38 GB). Prune the dangling ones?",
      startedAtUnixMs: BigInt(Date.now() - 3 * 3_600_000), updatedAtUnixMs: BigInt(Date.now() - 40_000),
    },
    "\x1b[1mfleet-helper\x1b[0m ready\r\n",
  );
  d.setChat(helper.id, {
    messages: [
      { index: 0, role: ChatRole.USER, text: "Why is build-01 slow today?", atUnixMs: BigInt(Date.now() - 300_000) },
      { index: 1, role: ChatRole.TOOL, tool: { name: "Bash", summary: "Ran ssh build-01 df -h", input: "ssh build-01 df -h", output: "/dev/nvme0n1  200G  182G  18G  91% /", done: true } },
      { index: 2, role: ChatRole.TOOL, tool: { name: "Bash", summary: "Ran ssh build-01 docker system df", input: "ssh build-01 docker system df", output: "Images  142  38.2GB reclaimable", done: true } },
      { index: 3, role: ChatRole.ASSISTANT, text: "build-01 is at 91% disk. Most of it is **old Docker images** (38 GB). Prune the dangling ones?", atUnixMs: BigInt(Date.now() - 60_000) },
    ],
    state: { agentId: helper.id, kind: "claude-code", status: AgentStatus.NEEDS_INPUT, statusDetail: "Allow Bash(docker system prune)?", sessionId: helper.sessionId, transcriptFound: true,
      options: [{ number: 1, label: "Yes" }, { number: 2, label: "Yes, and don't ask again for docker commands" }, { number: 3, label: "No, tell Claude what to do differently" }] },
  });
  d.addAgent(
    {
      worktreeId: "", instant: true, kind: "codex", profile: "docs", status: AgentStatus.IDLE,
      lastMessage: "Updated docs/usage.md for the new usage endpoint and fixed two dead links in README.",
      startedAtUnixMs: BigInt(Date.now() - 26 * 3_600_000), updatedAtUnixMs: BigInt(Date.now() - 2 * 3_600_000),
    },
    "docs ready\r\n",
  );
  build.addAgent(
    {
      worktreeId: "", instant: true, kind: "claude-code", profile: "bench", status: AgentStatus.WORKING,
      lastMessage: "Running BenchmarkStore with -count 10 against master; about four minutes left.",
      startedAtUnixMs: BigInt(Date.now() - 600_000), updatedAtUnixMs: BigInt(Date.now() - 5_000),
    },
    "bench running\r\n",
  );
  d.remoteAccess = { ...d.remoteAccess, enabled: true, bindAddress: "100.101.102.103", port: 7420, urls: ["http://100.101.102.103:7420/"] };
  d.devices.set("dev_1", create(DeviceSchema, { id: "dev_1", name: "Pixel 9", pairedAtUnixMs: BigInt(Date.now() - 86_400_000 * 3), lastSeenUnixMs: BigInt(Date.now() - 600_000), lastAddress: "100.90.4.7:52114" }));

  // M8: a knowledge vault and two Claude Code transcripts of the fix-login worktree.
  const vault = d.addVault({ name: "team-notes", remoteUrl: "https://github.com/dev/team-notes.git", lastSyncedAtUnixMs: BigInt(Date.now() - 3_600_000), defaultForProjectIds: [aven.id] });
  // C9: a small linked vault for the knowledge graph: two projects, a hub
  // note, an orphan, unresolved links and notes without distill frontmatter.
  const src = "claude-code";
  d.setVaultGraph(vault.id, [
    { path: "Projects/aven.md", title: "aven", tags: ["project"], links: ["Topics/Daemon protocol.md", "Topics/Knowledge vaults.md", "Inbox/Login redirect loop.md"] },
    { path: "Projects/dotfiles.md", title: "dotfiles", tags: ["project"], links: ["Topics/Shell prompt.md"] },
    { path: "Inbox/Login redirect loop.md", title: "Login redirect loop", tags: ["auth", "debugging"], links: ["Topics/SameSite cookies.md", "Topics/OAuth callback.md"], source: src, project: "aven", kind: "debugging" },
    { path: "Inbox/Retry budgets.md", title: "Retry budgets", tags: ["reliability"], links: ["Topics/Backoff and jitter.md", "Topics/Daemon protocol.md"], unresolvedLinks: ["Circuit breakers"], source: src, project: "aven", kind: "decision" },
    { path: "Topics/SameSite cookies.md", title: "SameSite cookies", tags: ["auth", "web"], links: ["Topics/OAuth callback.md"], source: "codex", project: "aven", kind: "detail" },
    { path: "Topics/OAuth callback.md", title: "OAuth callback", tags: ["auth"], links: ["Topics/SameSite cookies.md"], unresolvedLinks: ["PKCE"], source: src, project: "aven", kind: "pattern" },
    { path: "Topics/Backoff and jitter.md", title: "Backoff and jitter", tags: ["reliability"], links: ["Inbox/Retry budgets.md"], source: src, project: "aven", kind: "pattern" },
    { path: "Topics/Daemon protocol.md", title: "Daemon protocol", tags: ["architecture", "protobuf"], links: ["Topics/Knowledge vaults.md", "Topics/Commit conventions.md"], source: src, project: "aven", kind: "convention" },
    { path: "Topics/Knowledge vaults.md", title: "Knowledge vaults", tags: ["architecture", "knowledge"], links: ["Projects/aven.md"], unresolvedLinks: ["Obsidian sync"], source: "terminal", project: "aven", kind: "decision" },
    { path: "Topics/Commit conventions.md", title: "Commit conventions", tags: ["git"], source: src, kind: "convention" },
    { path: "Topics/Shell prompt.md", title: "Shell prompt", tags: ["shell"], links: ["Projects/dotfiles.md"], source: "import", project: "dotfiles", kind: "detail" },
    { path: "Sources/Reading list.md", title: "Reading list", tags: [] },
  ]);
  // The vault's working copy, for the graph's note preview (read_file).
  d.fs.put(
    `${vault.path}/Topics/Daemon protocol.md`,
    "---\ntitle: Daemon protocol\ntags: [architecture, protobuf]\nsource: claude-code\nproject: aven\nkind: convention\n---\n# Daemon protocol\n\nClients talk to the daemon over one WebSocket carrying protobuf frames (`aven.v1`).\n\n- Every request has an id; the reply echoes it.\n- Incompatible changes bump `version.Protocol`; the desktop refuses an older daemon and offers an in-place upgrade.\n- New calls get a Go handler test and an integration case.\n\nSee [[Knowledge vaults]] and [[Commit conventions]].\n",
  );
  // C5: what the distill prompt asks for (kind and reason in the frontmatter); one append without any.
  d.distillDraft = () => ({
    remarks: "Folded the backoff detail into the existing Backoff and jitter note.",
    notes: [
      {
        path: "Inbox/SameSite=Lax for the OAuth callback.md",
        markdown:
          "---\ntitle: SameSite=Lax for the OAuth callback\ntags: [auth, web]\nsource: claude-code\nproject: aven\nkind: debugging\nreason: Root cause of the login redirect loop, and the narrow fix.\ncreated: 2026-12-08\n---\n# SameSite=Lax for the OAuth callback\n\nThe session cookie was `SameSite=Strict`, so the cross-site redirect from the provider arrived without it and bounced to `/login`.\n\n- Set `SameSite=Lax` on the callback route only.\n- Regression test: `auth/callback_test.go`.\n\nSee [[OAuth callback]] and [[SameSite cookies]].\n",
      },
      {
        path: "Inbox/Retry budgets cap at 10%.md",
        markdown:
          "---\ntitle: Retry budgets cap at 10%\ntags: [reliability]\nsource: claude-code\nproject: aven\nkind: decision\nreason: The team chose a per-client budget over per-call limits; future changes should keep it.\ncreated: 2026-12-08\n---\n# Retry budgets cap at 10%\n\nRetries may add at most 10% load per client. Per-call limits multiplied under fan-out.\n",
      },
      { path: "Topics/Backoff and jitter.md", markdown: "## Full jitter\n\nUse full jitter, not equal jitter: it spreads retries better under contention.\n", appendToExisting: true },
    ],
  });
  const tnow = Date.now();
  d.transcripts.push(
    {
      summary: create(TranscriptSummarySchema, { path: "/home/dev/.claude/projects/fix-login/a1.jsonl", kind: "claude-code", title: "Fix the login redirect loop", cwd: login.path, startedAtUnixMs: BigInt(tnow - 7_200_000), updatedAtUnixMs: BigInt(tnow - 600_000), messageCount: 3 }),
      messages: [
        create(TranscriptMessageSchema, { index: 0, role: "user", text: "Fix the login redirect loop" }),
        create(TranscriptMessageSchema, { index: 1, role: "assistant", text: "The session cookie is set with SameSite=Strict, so the OAuth callback arrives without it and bounces to /login again." }),
        create(TranscriptMessageSchema, { index: 2, role: "assistant", text: "Changed it to SameSite=Lax for the callback route only; added a regression test." }),
      ],
    },
    {
      summary: create(TranscriptSummarySchema, { path: "/home/dev/.claude/projects/fix-login/a0.jsonl", kind: "claude-code", title: "Reproduce the redirect in tests", cwd: login.path, startedAtUnixMs: BigInt(tnow - 86_400_000), updatedAtUnixMs: BigInt(tnow - 80_000_000), messageCount: 1 }),
      messages: [create(TranscriptMessageSchema, { index: 0, role: "user", text: "Write a failing test for the redirect" })],
    },
  );

  // M4: Coder workspaces (logged in).
  d.coder = create(CoderStatusSchema, { authenticated: true, username: "dev", deploymentUrl: "https://coder.example.com" });
  d.addCoderWorkspace({ name: "gpu-train", template: "cuda-12-dev", status: CoderWorkspaceStatus.STOPPED });
  d.addCoderWorkspace({ name: "web-staging", template: "node-22", status: CoderWorkspaceStatus.RUNNING });
  d.addCoderWorkspace({ name: "data-lab", owner: "maya", template: "jupyter", status: CoderWorkspaceStatus.STARTING });
  return d;
}

const readme = `# Aven

An agent workspace: run **Claude Code**, Codex and other agents across git
worktrees, on this machine or remote ones.

| Milestone | Status |
|---|---|
| M1 core loop | done |
| M5 files | in progress |

\`\`\`sh
pnpm install && pnpm dev
\`\`\`
`;

const mainGo = `package main

import (
\t"context"
\t"fmt"
\t"os"
)

// main starts avend: it serves the local socket until stopped.
func main() {
\tctx := context.Background()
\tif err := run(ctx, os.Args[1:]); err != nil {
\t\tfmt.Fprintln(os.Stderr, "avend:", err)
\t\tos.Exit(1)
\t}
}
`;

/** A small RGB gradient PNG (stored deflate, no compression library needed). */
function samplePng(w: number, h: number): Uint8Array {
  const raw = new Uint8Array(h * (w * 3 + 1));
  for (let y = 0, i = 0; y < h; y++) {
    raw[i++] = 0;
    for (let x = 0; x < w; x++) {
      const check = ((x >> 4) + (y >> 4)) % 2 === 0 ? 28 : 0;
      raw[i++] = Math.min(255, 47 + (61 * x) / w + check);
      raw[i++] = Math.min(255, 111 + (84 * y) / h + check);
      raw[i++] = Math.min(255, 94 + (72 * (x + y)) / (w + h) + check);
    }
  }
  // zlib stream of stored blocks (max 65535 bytes each) + adler32.
  const blocks: number[] = [0x78, 0x01];
  for (let off = 0; off < raw.length; off += 65535) {
    const n = Math.min(65535, raw.length - off);
    blocks.push(off + n >= raw.length ? 1 : 0, n & 255, n >> 8, ~n & 255, (~n >> 8) & 255);
    for (let k = 0; k < n; k++) blocks.push(raw[off + k]!);
  }
  let a = 1;
  let b = 0;
  for (const v of raw) {
    a = (a + v) % 65521;
    b = (b + a) % 65521;
  }
  blocks.push(b >> 8, b & 255, a >> 8, a & 255);
  const be = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
  const chunk = (type: string, data: number[]) => {
    const td = [...type].map((c) => c.charCodeAt(0)).concat(data);
    return [...be(data.length), ...td, ...be(crc32(td))];
  };
  const ihdr = [...be(w), ...be(h), 8, 2, 0, 0, 0];
  return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...chunk("IHDR", ihdr), ...chunk("IDAT", blocks), ...chunk("IEND", [])]);
}

function crc32(bytes: number[]): number {
  let c = ~0;
  for (const v of bytes) {
    c ^= v;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** A GitHub-style identicon, standing in for an owner's avatar in the harness. */
const SAMPLE_AVATAR = (() => {
  const cells = [
    [1, 0, 1, 0, 1],
    [0, 1, 1, 1, 0],
    [1, 1, 0, 1, 1],
    [0, 1, 0, 1, 0],
    [1, 0, 1, 0, 1],
  ];
  const rects = cells.flatMap((row, y) => row.flatMap((on, x) => (on ? [`<rect x="${6 + x * 10.4}" y="${6 + y * 10.4}" width="10.4" height="10.4"/>`] : [])));
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><rect width="64" height="64" fill="#f0f0f0"/><g fill="#c2559e">${rects.join("")}</g></svg>`;
})();

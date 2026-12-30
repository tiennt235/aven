// ?chat=working|ask|question|questions|questions-any|questions-typed|questions-review|draft|compact|commands|stopped|taken in the harness: the fix-login Claude Code agent with a realistic conversation
// (synthetic), in the given state. The tab opens as a chat on every device.
import { create } from "@bufbuild/protobuf";
import { AgentStatus, ChatCommandKind, ChatPanelSchema, ChatRole, TakenBackInput } from "@aven/protocol";
import type { FakeDaemon } from "./fakeDaemon.js";

interface Msg {
  index: number;
  role: ChatRole;
  text?: string;
  command?: { name: string; args: string; output: string; markdown: string };
  atUnixMs?: bigint;
  images?: { part: number; mediaType: string; bytes: bigint; width: number; height: number }[];
  tool?: { name: string; summary: string; input?: string; output?: string; done?: boolean; failed?: boolean; steps?: number; durationMs?: bigint };
  compaction?: { trigger: string; preTokens: bigint; postTokens: bigint; summary: string };
}

const compactSummary = [
  "1. Primary Request and Intent:",
  "   - Users are sent back to /login right after signing in. Find out why and fix it.",
  "",
  "2. Key Technical Concepts:",
  "   - `refreshToken()` in `src/auth/session.ts` runs before `setSessionCookie()`.",
  "   - The session cookie's path was `/auth`, so `/` never saw it.",
  "",
  "3. Pending Tasks:",
  "   - Update the redirect test that expects two redirects.",
].join("\n");

const t0 = Date.UTC(2026, 11, 14, 7, 12);
const at = (min: number) => BigInt(t0 + min * 60_000);
const shot = (w: number, h: number) => [{ part: 0, mediaType: "image/png", bytes: 182_000n, width: w, height: h }];
const testOut = [
  "FAIL  src/auth/redirect.test.ts › one redirect after login",
  "  expected 1 redirect, got 2",
  ...Array.from({ length: 38 }, (_, i) => `    at Object.<anonymous> (src/auth/redirect.test.ts:${12 + i}:5)`),
  "Exit code 1",
].join("\n");

function conversation(): Msg[] {
  const m: Omit<Msg, "index">[] = [
    { role: ChatRole.USER, text: "Users get sent back to /login right after signing in. Find out why and fix it.", atUnixMs: at(0) },
    { role: ChatRole.TOOL, atUnixMs: at(0.1), tool: { name: "Read", summary: "Read session.ts", input: "/home/dev/aven/workspaces/aven/fix-login/src/auth/session.ts", output: "export async function restore() {\n  const token = await refreshToken();\n  ...", done: true } },
    { role: ChatRole.TOOL, atUnixMs: at(0.2), images: shot(1280, 800), tool: { name: "Read", summary: "Read window-login-error.png", input: "/home/dev/aven/workspaces/aven/fix-login/window-login-error.png", done: true } },
    { role: ChatRole.TOOL, atUnixMs: at(0.3), tool: { name: "Grep", summary: "Searched for refreshToken", input: '{\n  "pattern": "refreshToken",\n  "path": "src/"\n}', output: "src/auth/session.ts:14\nsrc/auth/guard.ts:31\nsrc/auth/login.ts:41\nsrc/api/client.ts:8", done: true } },
    { role: ChatRole.TOOL, atUnixMs: at(0.4), tool: { name: "Task", summary: "Ran a sub-agent: Find every caller of setSessionCookie", input: "Find every caller of setSessionCookie and say which run before refreshToken().", output: "Three callers; only login.ts:41 runs before refreshToken().", done: true, steps: 4, durationMs: 21_000n } },
    { role: ChatRole.ASSISTANT, text: "Found it. In `src/auth/login.ts:41`, `refreshToken()` runs before the session cookie is written, so `src/auth/guard.ts:31` sees no session.", atUnixMs: at(0.8) },
    { role: ChatRole.TOOL, atUnixMs: at(0.9), tool: { name: "Edit", summary: "Edited login.ts", input: "src/auth/login.ts\n- const token = await refreshToken();\n- setSessionCookie(token);\n+ setSessionCookie(pending.token, { path: \"/\" });\n+ const token = await refreshToken();", output: "The file has been updated.", done: true } },
    { role: ChatRole.TOOL, atUnixMs: at(1.2), tool: { name: "Edit", summary: "Edited cookies.ts", input: "src/auth/cookies.ts\n- path: \"/auth\",\n+ path: \"/\",", output: "The file has been updated.", done: true } },
    { role: ChatRole.TOOL, atUnixMs: at(1.5), tool: { name: "Bash", summary: "Ran pnpm test --filter auth", input: "pnpm test --filter auth", output: testOut, done: true, failed: true } },
    { role: ChatRole.ASSISTANT, text: "Fixed the order in src/auth/login.ts:41-42 and the cookie path in `cookies.ts`. One test still fails; it expects the old double redirect. Update it?", atUnixMs: at(2.1) },
    { role: ChatRole.SYSTEM, text: 'Background command "Watch CI for fix-login" completed (exit code 0)', atUnixMs: at(2.5) },
    { role: ChatRole.USER, text: "[Image #1] Yes. This is what Safari shows now.", images: shot(1170, 2532), atUnixMs: at(3) },
    { role: ChatRole.TOOL, atUnixMs: BigInt(Date.now() - 24_000), tool: { name: "Bash", summary: "Ran pnpm typecheck && pnpm test", input: "pnpm typecheck && pnpm test" } },
  ];
  return m.map((x, i) => ({ ...x, index: i }));
}

/** A synthetic screenshot for the sample's images: a sign-in page with an error banner. */
async function sampleImage(w: number, h: number, phone: boolean): Promise<Uint8Array> {
  const c = new OffscreenCanvas(w, h);
  const g = c.getContext("2d")!;
  g.fillStyle = "#f6f7f9";
  g.fillRect(0, 0, w, h);
  g.fillStyle = "#ffffff";
  g.fillRect(0, 0, w, phone ? 180 : 64);
  g.fillStyle = "#1f2937";
  g.font = `600 ${phone ? 56 : 22}px sans-serif`;
  g.fillText("Acme", phone ? 60 : 32, phone ? 120 : 40);
  const bw = phone ? w - 120 : 420;
  const bx = (w - bw) / 2;
  const by = phone ? 520 : 200;
  g.fillStyle = "#ffffff";
  g.fillRect(bx, by, bw, phone ? 900 : 360);
  g.fillStyle = "#fde8e8";
  g.fillRect(bx + 24, by + 24, bw - 48, phone ? 140 : 56);
  g.fillStyle = "#9b1c1c";
  g.font = `${phone ? 40 : 16}px sans-serif`;
  g.fillText("Session expired. Sign in again.", bx + 48, by + (phone ? 110 : 58));
  g.fillStyle = "#d1d5db";
  for (let i = 0; i < 2; i++) g.fillRect(bx + 24, by + (phone ? 260 : 110) + i * (phone ? 160 : 70), bw - 48, phone ? 100 : 44);
  g.fillStyle = "#2563eb";
  g.fillRect(bx + 24, by + (phone ? 640 : 270), bw - 48, phone ? 110 : 44);
  return new Uint8Array(await (await c.convertToBlob({ type: "image/png" })).arrayBuffer());
}

/** Claude Code 2.1.354's own list (its model catalog), as the daemon sends it. */
export const SAMPLE_MODELS = [
  { alias: "opus", id: "claude-opus-5-6", name: "Opus 5.6", description: "For complex work and everyday tasks" },
  { alias: "sonnet", id: "claude-sonnet-5-6", name: "Sonnet 5.6", description: "Most efficient for simpler tasks" },
  { alias: "fable", id: "claude-fable-5-2", name: "Fable 5.2", description: "For your toughest challenges", badge: "Requires usage credits" },
  { alias: "haiku", id: "claude-haiku-5-5", name: "Haiku 5.5", description: "Fastest for quick answers" },
];

export async function addChatSample(d: FakeDaemon, mode: string): Promise<string | undefined> {
  const a = [...d.agents.values()].find((x) => x.kind === "claude-code" && x.prompt === "Fix the login redirect loop");
  if (!a) return undefined;
  // The "@" picker lists the agent's folder (the daemon sets Agent.cwd from its session).
  a.cwd ||= d.worktrees.get(a.worktreeId)?.path ?? "";
  // The files the conversation names, so their paths are links (fileLinks/).
  const pad = (n: number, body: string) => Array.from({ length: n }, (_, i) => `// ${i + 1}`).join("\n") + `\n${body}\n`;
  const src = `${a.cwd}/src`;
  d.fs.put(`${src}/auth/login.ts`, pad(40, 'setSessionCookie(pending.token, { path: "/" });\nconst token = await refreshToken();\nreturn redirect(token.next ?? "/");'));
  d.fs.put(`${src}/auth/session.ts`, pad(12, "export async function restore() {\n  const token = await refreshToken();\n  return token;\n}"));
  d.fs.put(`${src}/auth/guard.ts`, pad(29, "export async function guard(next: string) {\n  const session = await restore();\n  if (!session) return redirect(`/login?next=${next}`);\n}"));
  d.fs.put(`${src}/auth/cookies.ts`, pad(6, 'export const sessionCookie = {\n  path: "/",\n  httpOnly: true,\n};'));
  d.fs.put(`${src}/api/client.ts`, pad(6, "export const client = createClient();"));
  const M = (path: string) => ({ path: `src/auth/${path}`, status: "M", code: " M", additions: 2, deletions: 2 });
  d.gitChanges.set(a.worktreeId, { unstaged: [M("login.ts"), M("cookies.ts")] });
  d.gitDiffs.set(`${a.worktreeId}:work:src/auth/login.ts`, "@@ -41,2 +41,2 @@\n-const token = await refreshToken();\n-setSessionCookie(token);\n+setSessionCookie(pending.token, { path: \"/\" });\n+const token = await refreshToken();\n");
  const base = {
    kind: "claude-code",
    sessionId: a.sessionId,
    transcriptFound: true,
    model: "claude-opus-5-6",
    models: SAMPLE_MODELS,
    effort: "medium",
    permissionMode: "default",
    contextTokens: 164_200n,
    contextWindow: 400_000n,
    autocompactBuffer: 33_000n,
  };
  d.chatCommands = SAMPLE_COMMANDS;
  d.setUsage({
    cli: "claude-code",
    source: "statusline",
    observedAtUnixMs: BigInt(Date.now()),
    windows: [
      { id: "five_hour", windowMinutes: 300, usedPercent: 47, resetsAtUnixMs: BigInt(Date.now() + 2 * 3600_000 + 10 * 60_000) },
      { id: "seven_day", windowMinutes: 10080, usedPercent: 26, resetsAtUnixMs: BigInt(Date.now() + 3 * 86400_000) },
    ],
  });
  if (typeof OffscreenCanvas === "function") {
    d.chatImages.set(`${a.id}/2/0`, await sampleImage(1280, 800, false));
    d.chatImages.set(`${a.id}/11/0`, await sampleImage(1170, 2532, true));
  }
  const msgs = conversation();
  if (mode === "ask") {
    msgs[msgs.length - 1] = { ...msgs.at(-1)!, tool: { ...msgs.at(-1)!.tool!, name: "Bash", summary: "Ran rm -rf node_modules/.cache && pnpm test", input: "rm -rf node_modules/.cache && pnpm test" } };
    d.setChat(a.id, {
      messages: msgs,
      state: {
        ...base,
        status: AgentStatus.NEEDS_INPUT,
        statusDetail: "Allow Bash: rm -rf node_modules/.cache && pnpm test",
        options: [
          { number: 1, label: "Yes" },
          { number: 2, label: "Yes, and don't ask again for rm commands in /home/dev/aven/workspaces/aven/fix-login" },
          { number: 3, label: "No, and tell Claude what to do differently (esc)" },
        ],
      },
    });
    d.setAgentStatus(a.id, AgentStatus.NEEDS_INPUT, "Allow Bash: rm -rf node_modules/.cache && pnpm test");
  } else if (mode === "question") {
    msgs.pop();
    const q = "Which way should old /auth links keep working?";
    d.setChat(a.id, {
      messages: msgs,
      state: { ...base, status: AgentStatus.NEEDS_INPUT, statusDetail: q, options: [{ number: 1, label: "Redirect /auth to /" }, { number: 2, label: "Keep both paths for a week" }, { number: 3, label: "Type something." }] },
    });
    d.setAgentStatus(a.id, AgentStatus.NEEDS_INPUT, q);
  } else if (mode.startsWith("questions")) {
    // Claude Code's AskUserQuestion with three questions, on the last one (questions), the second, which takes several
    // (questions-any), the last with words typed in the terminal (questions-typed), or the review page.
    msgs.pop();
    const at2 = mode === "questions-any" ? 1 : mode === "questions-review" ? 3 : 2;
    const said = ["Dismiss (Recommended)", "The one that filed it, the coordinator", "Card menu only"];
    const items = [
      { header: "Word", question: "Board cards today have 'Mark done' and 'Delete…'. Which word for the new 'not needed' action?" },
      { header: "Agent", question: "Which agents should hear about it?" },
      { header: "Placement", question: "Where should the action sit on the card? It has to work on phones, where `hover` does not exist." },
    ].map((x, i) => ({ ...x, answered: i < at2, answer: at2 === 3 ? said[i]! : "" }));
    const key = (s: string) => new TextEncoder().encode(s);
    const options =
      at2 === 3
        ? [{ number: 1, label: "Submit answers" }, { number: 2, label: "Cancel" }]
        : at2 === 1
          ? [
              { number: 1, label: "The one that filed it", description: "Gets a line in its chat.", checked: true },
              { number: 2, label: "The coordinator", description: "Hears through orchestration." },
              { number: 3, label: "", freeText: true, keys: key("\x1b[B\x1b[B") },
            ]
          : [
              { number: 1, label: "Card menu + swipe/hover (Recommended)", description: "In the … menu, on hover on desktop and as a swipe on phones, so it is one step everywhere." },
              { number: 2, label: "Card menu only", description: "One place, two steps." },
              { number: 3, label: mode === "questions-typed" ? "in the footer" : "", freeText: true },
            ];
    d.setChat(a.id, {
      messages: msgs,
      state: {
        ...base,
        status: AgentStatus.NEEDS_INPUT,
        statusDetail: items[0]!.question,
        draft: mode === "questions-typed",
        options,
        question: { id: "toolu_1", index: at2, items, multiSelect: at2 === 1, ...(at2 === 1 ? { nextLabel: "Next", nextKeys: key("\x1b[B\x1b[B\x1b[B\r") } : {}) },
      },
    });
    d.setAgentStatus(a.id, AgentStatus.NEEDS_INPUT, items[0]!.question);
  } else if (mode === "compact") {
    // Idle after an automatic compaction, in Skip permissions (Aven's default), on the model from before the CLI's update.
    msgs.pop();
    const c: Msg = { index: 0, role: ChatRole.SYSTEM, text: "Conversation compacted", atUnixMs: at(2.6), compaction: { trigger: "auto", preTokens: 369_499n, postTokens: 22_520n, summary: compactSummary } };
    const all = [...msgs.slice(0, 11), c, ...msgs.slice(11)].map((x, i) => ({ ...x, index: i }));
    d.setChat(a.id, { messages: all, state: { ...base, model: "claude-opus-5-5", permissionMode: "bypassPermissions", status: AgentStatus.IDLE } });
    d.setAgentStatus(a.id, AgentStatus.IDLE, "Fixed: one redirect after login.", { title: "Fix the login redirect loop" });
  } else if (mode === "commands") {
    // ?chat=commands: idle after a /model and a /context, the context well used.
    const head = msgs.slice(0, 10);
    const n = head.length;
    head.push(
      { index: n, role: ChatRole.COMMAND, text: "/model", atUnixMs: at(9), command: { name: "/model", args: "", output: "Kept model as `Opus 5.5`", markdown: "" } } as Msg,
      { index: n + 1, role: ChatRole.COMMAND, text: "/context", atUnixMs: at(9.5), command: { name: "/context", args: "", output: "Context usage", markdown: CONTEXT_MD } } as Msg,
    );
    d.setChat(a.id, { messages: head, state: { ...base, status: AgentStatus.IDLE, contextTokens: 301_400n } });
    d.setAgentStatus(a.id, AgentStatus.IDLE, "Fixed: one redirect after login, and the 13 auth tests pass.");
  } else if (mode === "panels") {
    // ?chat=panels: idle, a /usage panel copied after the last reply and a /stats one cut short; /usage, /status and
    // /help typed in the composer copy theirs (a /status run fails with ?chat=panels,fail).
    const head = msgs.slice(0, 10);
    d.setChat(a.id, { messages: head, state: { ...base, status: AgentStatus.IDLE } });
    d.chatPanels.set(a.id, [
      create(ChatPanelSchema, { command: "/usage", text: SAMPLE_USAGE, atUnixMs: at(9) }),
      create(ChatPanelSchema, { command: "/stats", text: SAMPLE_STATS, cut: true, atUnixMs: at(9.5) }),
    ]);
    d.panelTexts = { "/usage": SAMPLE_USAGE, "/status": SAMPLE_STATUS, "/help": SAMPLE_HELP };
    d.setAgentStatus(a.id, AgentStatus.IDLE, "Fixed: one redirect after login, and the 13 auth tests pass.");
  } else if (mode === "stopped" || mode === "taken") {
    // ?chat=stopped: stopped during a step. ?chat=taken: stopped in the terminal before any reply ("Move it here" moves it).
    const head = msgs.slice(0, 10);
    const n = head.length;
    const taken = mode === "taken";
    head.push({ index: n, role: ChatRole.USER, text: "Now run the whole suite twice and tell me which tests are flaky", atUnixMs: at(9.5) } as Msg);
    if (!taken) {
      head.push(
        { index: n + 1, role: ChatRole.TOOL, atUnixMs: at(9.6), tool: { name: "Bash", summary: "Ran pnpm test && pnpm test", input: "pnpm test && pnpm test", done: true, stopped: true } } as Msg,
        { index: n + 2, role: ChatRole.SYSTEM, text: "You stopped Claude Code", atUnixMs: at(9.8) } as Msg,
      );
    }
    const back = taken ? { draft: true, takenBackIndex: n, takenBackInput: TakenBackInput.TEXT } : {};
    d.setChat(a.id, { messages: head, state: { ...base, status: AgentStatus.IDLE, statusDetail: "Interrupted", ...back } });
    d.setAgentStatus(a.id, AgentStatus.IDLE, "Interrupted");
  } else if (mode === "footer" || mode === "shells") {
    // ?chat=footer: idle with a PR, a background shell and nine artifacts; ?chat=shells: working, three shells and one
    // more the transcript does not name.
    const working = mode === "shells";
    const ago = (min: number) => BigInt(Date.now() - min * 60_000);
    const shells = [
      { id: "b1", command: "gh run watch 52480555105 --exit-status", description: "Watch the v0.5.84 release", startedAtUnixMs: ago(12) },
      ...(working
        ? [
            { id: "b2", command: "pnpm --filter @aven/desktop dev --host 0.0.0.0 --port 5173 --strictPort", description: "", startedAtUnixMs: ago(64) },
            { id: "b3", command: "sleep 600", description: "Wait before the next check", startedAtUnixMs: ago(0.4) },
          ]
        : []),
    ];
    d.shellOutputs.set("b1", "Refreshing run status every 3 seconds. Press Ctrl+C to quit.\n\n✓ Build (linux) in 3m12s\n✓ Build (windows) in 5m40s\n* Package (macOS)\nPackage (macOS) queued\n");
    d.shellOutputs.set("b2", Array.from({ length: 400 }, (_, i) => `12:${String(i % 60).padStart(2, "0")}:07 [vite] hmr update /src/chat/ComposerStatus.tsx (x${i + 1})`).join("\n"));
    d.shellOutputs.set("b3", "");
    const titles = ["Aven: stopped agent keeps its tab (draft)", "Aven: empty worktree view draft", "Aven board: mock", "Aven macOS notifications draft", "Aven chat Stop draft", "Aven file links draft", "Terminal screenshot", "Aven backlog", "Aven graph view draft"];
    const artifacts = titles.map((title, i) => ({ title, url: `https://claude.ai/artifact/sample${i}`, updatedAtUnixMs: ago(i * 1500 + 20), audience: i === 7 ? "org" : "owner" }));
    if (working) msgs.pop();
    d.setChat(a.id, {
      messages: msgs.slice(0, 10),
      state: {
        ...base,
        status: working ? AgentStatus.WORKING : AgentStatus.IDLE,
        pullRequest: { number: d.prs.get(a.worktreeId)?.pullRequest?.number ?? 193, url: "https://github.com/tiennt235/aven/pull/193" },
        runningShells: shells.length + (working ? 1 : 0),
        shells,
        publishedArtifacts: titles.length,
        artifacts,
      },
    });
    d.setAgentStatus(a.id, working ? AgentStatus.WORKING : AgentStatus.IDLE, working ? "" : "Fixed: one redirect after login, and the 13 auth tests pass.");
  } else if (mode === "draft") {
    msgs.pop();
    d.setChat(a.id, { messages: msgs.slice(0, 10), state: { ...base, status: AgentStatus.IDLE, draft: true } });
    d.setAgentStatus(a.id, AgentStatus.IDLE, "Fixed: one redirect after login, and the 13 auth tests pass.");
  } else {
    d.setChat(a.id, { messages: msgs, state: { ...base, status: AgentStatus.WORKING, step: "Ran pnpm typecheck && pnpm test" } });
    d.setAgentStatus(a.id, AgentStatus.WORKING, "");
  }
  return a.sessionId;
}

const C = ChatCommandKind;
/** Part of Claude Code 2.1.353's own list, and two skills, as list_chat_commands answers. */
const SAMPLE_COMMANDS = [
  { name: "add-dir", description: "Add a working directory", source: "built-in", kind: C.OUTPUT, args: "<path>" },
  { name: "clear", description: "Start a new session with empty context; loops carry over, and the old one stays in /resume", source: "built-in", kind: C.SESSION, args: "" },
  { name: "code-review", description: "Review the current diff or a PR for bugs", source: "built-in", kind: C.PROMPT, args: "[target]" },
  { name: "compact", description: "Free up context by summarizing the conversation so far", source: "built-in", kind: C.SESSION, args: "[instructions]" },
  { name: "config", description: "Open settings", source: "built-in", kind: C.PANEL, args: "" },
  { name: "context", description: "Show what fills the context", source: "built-in", kind: C.OUTPUT, args: "[all]" },
  { name: "cost", description: "Show the session's cost and plan usage", source: "built-in", kind: C.PANEL, args: "", snapshot: true },
  { name: "diff", description: "Toggle the diff panel showing uncommitted changes", source: "built-in", kind: C.OUTPUT, args: "" },
  { name: "effort", description: "Set the model's effort level", source: "built-in", kind: C.PANEL, args: "[level]" },
  { name: "init", description: "Initialize a new CLAUDE.md file with codebase documentation", source: "built-in", kind: C.PROMPT, args: "" },
  { name: "mcp", description: "Manage MCP servers", source: "built-in", kind: C.PANEL, args: "" },
  { name: "model", description: "Switch model", source: "built-in", kind: C.PANEL, args: "[model]" },
  { name: "help", description: "Show help and available commands", source: "built-in", kind: C.PANEL, args: "", snapshot: true },
  { name: "stats", description: "Show your Claude Code activity stats", source: "built-in", kind: C.PANEL, args: "", snapshot: true },
  { name: "status", description: "Show version, account, model, MCP servers, and setup warnings", source: "built-in", kind: C.PANEL, args: "", snapshot: true },
  { name: "usage", description: "Show session cost, plan usage, and activity stats", source: "built-in", kind: C.PANEL, args: "", snapshot: true },
  { name: "deploy-staging", description: "Deploy the branch to staging and post the URL", source: "project", kind: C.PROMPT, args: "<env>" },
  { name: "langfuse", description: "Interact with Langfuse and access its documentation: tracing, monitoring, datasets", source: "skill", kind: C.PROMPT, args: "" },
  { name: "frontend-design:frontend-design", description: "Guidance for distinctive, intentional visual design", source: "plugin", kind: C.PROMPT, args: "" },
];

const CONTEXT_MD = `## Context Usage

**Model:** claude-opus-5-5  
**Tokens:** 301.4k / 400k (75%)

### Estimated usage by category

| Category | Tokens | Percentage |
|----------|--------|------------|
| System prompt | 3k | 0.7% |
| System tools | 12.6k | 3.2% |
| MCP tools | 8k | 2.0% |
| Memory files | 768 | 0.2% |
| Skills | 7.7k | 1.9% |
| Messages | 269.3k | 67.3% |
| Free space | 65.6k | 16.4% |
| Autocompact buffer | 33k | 8.3% |

### MCP Tools

| Tool | Server | Tokens |
|------|--------|--------|
| mcp__github__create_pull_request | github | 1.4k |
`;

/** Claude Code 2.1.353's panels as run_agent_chat_panel copies them (daemon/internal/chat/testdata/panels). */
const SAMPLE_USAGE = `Settings  Status   Config   Usage   Stats

Current session
█┃▌                                                0% used
Resets 7am (Asia/Ho_Chi_Minh) · 6m of 5h

Current week (all models)
███████████████████▌   ┃                           39% used
Resets Dec 25, 6pm (Asia/Ho_Chi_Minh) · day 4 of 7

What's contributing to your usage?
Approximate · sessions on this computer only

Last 24h · shares overlap

69%  Start fresh when you switch tasks · run /clear
63%  Check which models your subagents use · share covers whole sessions, not
     only subagents
19%  Run fewer sessions at once · up to 5 at once

Session
Estimated cost:         $76.95
Total duration (API):   2h 41m
Total duration (wall):  9h 12m
Usage by model:
claude-haiku-5-5:       41.2k input, 3.1k output, 0 cache read, 0 cache write ($0.05)
claude-opus-5-5:        1.2k input, 412k output, 61.4m cache read, 2.1m cache write ($76.90)`;

const SAMPLE_STATS = `Settings  Status   Config   Usage   Stats

 Overview   Models


     Jan Feb Mar  Apr May  Jun Jul Aug  Sep Oct Nov  Dec
    ··················································░·
Mon ··············································▓░▒███
    ···········································▒··▓▒▓█▓░
Wed ···········································░··▓█▒█▓
    ··············································▒▓▓█▒
Fri ···········································░·▓░▒▒█▒
    ···············································░░█░

    Less ░ ▒ ▓ █ More

All time · Last 7 days · Last 30 days

Favorite model: Opus 5.5        Total tokens: 9.6b`;

const SAMPLE_STATUS = `Settings  Status   Config   Usage   Stats

Version:           2.1.353
Session name:      /rename to add a name
Session kind:      interactive
cwd:               /home/dev/aven/workspaces/aven/fix-login
Login method:      Claude Team account

Model:             opus (claude-opus-5-5)
MCP servers:       8 connected · /mcp
Setting sources:   User settings
Auto mode server:  Enabled`;

const SAMPLE_HELP = `Help  General   Commands   Custom commands

Claude understands your codebase, makes edits with your permission, and runs commands — right from your terminal.

Shortcuts
! for shell mode        esc twice to clear input           ctrl+shift+_ to undo
/ for commands          shift+tab to cycle modes           ctrl+z to suspend
@ for file paths        ctrl+x =/- to change effort        ctrl+v to paste images

For more help: https://code.claude.com/docs/en/overview`;

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { AgentStatus, ChatCommandKind, ChatRole, ChatCommandInfoSchema, FoundFileSchema } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";
import { markdownHead } from "./CommandRow.js";
import { commandAction, contextUse, fileQuery, fileRows, filterCommands, insertFile, slashQuery, tokens } from "./composer.js";
import { reloadAgentViews } from "./viewMode.js";

const cmd = (name: string, kind: ChatCommandKind, description = "", source = "built-in", args = "", snapshot = false) =>
  create(ChatCommandInfoSchema, { name, kind, description, source, args, snapshot });
const COMMANDS = [
  cmd("compact", ChatCommandKind.SESSION, "Free up context by summarizing the conversation so far", "built-in", "[instructions]"),
  cmd("config", ChatCommandKind.PANEL, "Open settings"),
  cmd("context", ChatCommandKind.OUTPUT, "Show what fills the context", "built-in", "[all]"),
  cmd("effort", ChatCommandKind.PANEL, "Set the model's effort level", "built-in", "[level]"),
  cmd("model", ChatCommandKind.PANEL, "Switch model", "built-in", "[model]"),
  cmd("security-review", ChatCommandKind.PROMPT, "Complete a security review of the pending changes"),
  cmd("status", ChatCommandKind.PANEL, "Show version, account, model, MCP servers, and setup warnings", "built-in", "", true),
  cmd("usage", ChatCommandKind.PANEL, "Show session cost, plan usage, and activity stats", "built-in", "", true),
  cmd("cost", ChatCommandKind.PANEL, "Show the session's cost and plan usage", "built-in", "", true),
  cmd("frontend-design:frontend-design", ChatCommandKind.PROMPT, "Design guidance", "plugin"),
  cmd("langfuse", ChatCommandKind.PROMPT, "Interact with Langfuse", "skill"),
];

/** Claude Code 2.1.353's /usage panel as the daemon copies it (run_agent_chat_panel). */
const USAGE = [
  "Settings  Status   Config   Usage   Stats",
  "",
  "Current session",
  "█┃▌                                                5% used",
  "Resets 7am (Asia/Ho_Chi_Minh) · 6m of 5h",
  "",
  "Current week (all models)",
  "███████████████████▌   ┃                           39% used",
  "Resets Dec 25, 6pm (Asia/Ho_Chi_Minh) · day 4 of 7",
  "",
  "Session",
  "Estimated cost:         $76.95",
  "Total duration (API):   2h 4m",
].join("\n");

describe("composer logic", () => {
  it("asks for a command only while the caret is in the first word after /", () => {
    expect(slashQuery("/", 1)).toBe("");
    expect(slashQuery("/con", 4)).toBe("con");
    expect(slashQuery("/model sonnet", 13)).toBeNull();
    expect(slashQuery("fix /etc", 8)).toBeNull();
    expect(slashQuery("/home/u", 7)).toBeNull();
  });

  it("filters commands like the CLI: name prefix, then a word of the name, then the description", () => {
    expect(filterCommands(COMMANDS, "con").map((c) => c.name)).toEqual(["config", "context", "compact"]);
    expect(filterCommands(COMMANDS, "review").map((c) => c.name)).toEqual(["security-review"]);
    expect(filterCommands(COMMANDS, "design").map((c) => c.name)).toEqual(["frontend-design:frontend-design"]);
    expect(filterCommands(COMMANDS, "settings").map((c) => c.name)).toEqual(["config"]);
    expect(filterCommands(COMMANDS, "")).toHaveLength(COMMANDS.length);
  });

  it("decides what a slash command does from the chat", () => {
    expect(commandAction("/model", COMMANDS, "claude-code").action).toBe("mode");
    expect(commandAction("/effort", COMMANDS, "claude-code").action).toBe("mode");
    expect(commandAction("/model sonnet", COMMANDS, "claude-code").action).toBe("send");
    // Read-only panels are copied into the chat; panels that wait for choices go to the terminal.
    expect(commandAction("/usage", COMMANDS, "claude-code")).toEqual({ action: "snapshot", name: "usage", args: "" });
    expect(commandAction("/cost", COMMANDS, "claude-code").action).toBe("snapshot");
    expect(commandAction("/status", COMMANDS, "claude-code").action).toBe("snapshot");
    expect(commandAction("/config", COMMANDS, "claude-code")).toEqual({ action: "terminal", name: "config", args: "" });
    expect(commandAction("/context", COMMANDS, "claude-code").action).toBe("send");
    expect(commandAction("/langfuse look at traces", COMMANDS, "claude-code").action).toBe("send");
    expect(commandAction("/model", COMMANDS, "codex").action).toBe("terminal");
    expect(commandAction("fix the /status page", COMMANDS, "claude-code").action).toBe("send");
  });

  it("finds the @ word anywhere and inserts the path, folders and quoted paths too", () => {
    const at = fileQuery("look at @src/ch please", 15)!;
    expect(at).toEqual({ start: 8, query: "src/ch" });
    expect(insertFile("look at @src/ch please", at, { path: "src/chat/model.ts", dir: false })).toEqual({ text: "look at @src/chat/model.ts please", caret: 27 });
    expect(insertFile("@my", { start: 0, query: "my" }, { path: "my docs/a b.md", dir: false }).text).toBe('@"my docs/a b.md" ');
    expect(insertFile("@ch", { start: 0, query: "ch" }, { path: "src/chat", dir: true }).text).toBe("@src/chat/ ");
    expect(fileQuery("email@example.com", 17)).toBeNull();
    const found = ["src/chat/model.ts", "src/chat/ChatView.tsx", "docs/chat.md"].map((path) => create(FoundFileSchema, { path }));
    expect(fileRows(found, "chat").map((r) => `${r.dir ? "d" : "f"}:${r.path}`)).toEqual(["d:src/chat", "f:src/chat/model.ts", "f:src/chat/ChatView.tsx", "f:docs/chat.md"]);
  });

  it("measures the context against the auto-compact point", () => {
    const s = (used: number, window = 400_000, buffer = 33_000) => ({ contextTokens: BigInt(used), contextWindow: BigInt(window), autocompactBuffer: BigInt(buffer) });
    expect(contextUse(s(164_000))).toMatchObject({ percent: 41, free: 236_000, compactAt: 367_000, level: "ok" });
    expect(contextUse(s(300_000))!.level).toBe("warn");
    expect(contextUse(s(330_000))!.level).toBe("high");
    expect(contextUse(s(0))).toBeNull();
    expect([tokens(42_900), tokens(400_000), tokens(1_000_000), tokens(768)]).toEqual(["42.9k", "400k", "1M", "768"]);
  });

  it("folds /context's long tables behind Show details", () => {
    const md = "## Context Usage\n\n**Tokens:** 1k / 2k (50%)\n\n### Estimated usage by category\n\n| a | b |\n\n### MCP Tools\n\n| t |";
    expect(markdownHead(md)).toEqual({ head: "## Context Usage\n\n**Tokens:** 1k / 2k (50%)\n\n### Estimated usage by category\n\n| a | b |", more: true });
  });
});

// --- in the app ---

beforeEach(() => {
  let n = 0;
  URL.createObjectURL = () => `blob:test/${++n}`;
  URL.revokeObjectURL = () => undefined;
  localStorage.clear();
  reloadAgentViews();
});
afterEach(() => localStorage.clear());

function seeded(state: Record<string, unknown> = {}) {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true }]);
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const a = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.IDLE, cwd: "/w/fix-login" });
  d.chatCommands = COMMANDS;
  d.setChat(a.id, {
    messages: [{ index: 0, role: ChatRole.USER, text: "Fix the flaky test" }],
    state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true, model: "claude-opus-5-5", effort: "medium", ...state },
  });
  return { d, a };
}

async function open(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  fireEvent.click(await within(sidebar()).findByText("fix-login"));
  await waitFor(() => expect(main().querySelector(".chat:not([hidden])")).toBeTruthy());
  const c = within(main().querySelector<HTMLElement>(".chat:not([hidden])")!);
  await c.findByText("Fix the flaky test");
  return c;
}

/** What the chat typed into the terminal: keys (write_session) and messages (send_agent_chat, text then Enter). */
const written = (d: FakeDaemon) =>
  d.calls
    .filter((c) => c.call === "writeSession" || c.call === "sendAgentChat")
    .map((c) => (c.call === "writeSession" ? new TextDecoder().decode((c.value as { data: Uint8Array }).data) : (c.value as { text: string }).text + "\r"));

/** Types text with the caret at its end. */
function type(box: HTMLElement, value: string) {
  fireEvent.change(box, { target: { value, selectionStart: value.length, selectionEnd: value.length } });
}

describe("Chat composer menus and commands", () => {
  it('"/" lists the agent\'s commands, filters as you type, and arrows, Enter, Escape and the mouse work', async () => {
    const { d } = seeded();
    const c = await open(d);
    const box = c.getByRole("textbox", { name: /Message/ });
    type(box, "/");
    const list = await c.findByRole("listbox", { name: "Commands" });
    expect(within(list).getAllByRole("option")).toHaveLength(COMMANDS.length);
    expect(within(list).getByText("/langfuse").parentElement!.textContent).toMatch(/Interact with Langfuse.*skill/);
    type(box, "/con");
    await waitFor(() => expect(within(c.getByRole("listbox", { name: "Commands" })).getAllByRole("option").map((o) => o.querySelector(".chat-menu-name")!.textContent)).toEqual(["/config", "/context", "/compact"]));
    expect(box.getAttribute("aria-activedescendant")).toBe(c.getAllByRole("option")[0]!.id);
    fireEvent.keyDown(box, { key: "ArrowDown" });
    expect(c.getAllByRole("option")[1]!.getAttribute("aria-selected")).toBe("true");
    fireEvent.keyDown(box, { key: "Enter" });
    expect((box as HTMLTextAreaElement).value).toBe("/context ");
    expect(c.queryByRole("listbox")).toBeNull();
    // Nothing was sent by picking.
    expect(written(d)).toEqual([]);
    // Escape closes the menu until the word changes.
    type(box, "/s");
    await c.findByRole("listbox", { name: "Commands" });
    fireEvent.keyDown(box, { key: "Escape" });
    expect(c.queryByRole("listbox")).toBeNull();
    type(box, "/st");
    const opts = await c.findAllByRole("option");
    fireEvent.click(opts.find((o) => o.textContent?.startsWith("/status"))!);
    expect((box as HTMLTextAreaElement).value).toBe("/status ");
    expect(d.callsOf("listChatCommands")).toHaveLength(1);
  });

  it('"@" lists the worktree\'s files and folders mid-text and inserts "@path "', async () => {
    const { d } = seeded();
    d.fs.put("/w/fix-login/src/chat/model.ts", "x");
    d.fs.put("/w/fix-login/src/chat/ChatView.tsx", "x");
    d.fs.put("/w/fix-login/README.md", "x");
    const c = await open(d);
    const box = c.getByRole("textbox", { name: /Message/ });
    type(box, "explain @mod");
    const list = await c.findByRole("listbox", { name: "Files" });
    await waitFor(() => expect(within(list).getAllByRole("option")[0]!.textContent).toBe("model.tssrc/chat"));
    fireEvent.keyDown(box, { key: "Tab" });
    expect((box as HTMLTextAreaElement).value).toBe("explain @src/chat/model.ts ");
    type(box, "see @cha");
    await waitFor(() => expect(d.callsOf("findFiles").at(-1)).toMatchObject({ root: "/w/fix-login", query: "cha" }));
    await waitFor(() => expect(c.getAllByRole("option").map((o) => o.textContent)).toEqual(["chat/src", "ChatView.tsxsrc/chat", "model.tssrc/chat"]));
    fireEvent.keyDown(box, { key: "Enter" });
    expect((box as HTMLTextAreaElement).value).toBe("see @src/chat/ ");
  });

  it("shows a command the CLI ran as one quiet row with its output, /context as its tables", async () => {
    const { d, a } = seeded();
    d.setChat(a.id, {
      messages: [
        { index: 1, role: ChatRole.COMMAND, text: "/model", command: { name: "/model", output: "Kept model as `Opus 5.5`" } },
        {
          index: 2,
          role: ChatRole.COMMAND,
          text: "/context",
          command: { name: "/context", output: "Context usage", markdown: "## Context Usage\n\n| Category | Tokens |\n|---|---|\n| Messages | 7k |\n\n### Estimated\n\nx\n\n### MCP Tools\n\n| Tool | Tokens |\n|---|---|\n| t | 1 |" },
        },
      ],
    });
    const c = await open(d);
    const model = await c.findByRole("group", { name: "Command /model" });
    expect(within(model).getByLabelText("/model output").textContent).toBe("Kept model as `Opus 5.5`");
    expect(main().querySelectorAll(".chat-msg.user")).toHaveLength(1);
    const ctx = c.getByRole("group", { name: "Command /context" });
    await waitFor(() => expect(ctx.querySelector("table td")?.textContent).toBe("Messages"));
    expect(ctx.textContent).not.toMatch(/MCP Tools/);
    fireEvent.click(within(ctx).getByRole("button", { name: "Show details" }));
    await waitFor(() => expect(ctx.textContent).toMatch(/MCP Tools/));
  });

  it("sends a panel command and shows the terminal, with a line in the chat saying where it went", async () => {
    const { d, a } = seeded();
    const c = await open(d);
    const box = c.getByRole("textbox", { name: /Message/ });
    type(box, "/config");
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    await waitFor(() => expect(written(d)).toEqual(["/config\r"]));
    await waitFor(() => expect(main().querySelector(`.terminal-pane[data-session="${a.sessionId}"]`)?.hasAttribute("hidden")).toBe(false));
    expect(main().querySelector<HTMLElement>(".chat")!.hidden).toBe(true);
    const note = main().querySelector(".chat .chat-dock [role=status]")!;
    expect(note.textContent).toMatch(/\/config opened in the terminal · Esc there closes it\./);
    expect(d.callsOf("runAgentChatPanel")).toEqual([]);
    // No "Sent" bubble for a command: the transcript shows it, or nothing does (a panel).
    expect(main().querySelector(".chat-msg.pending")).toBeNull();
  });

  it("/model opens Aven's model popover, typing nothing", async () => {
    const { d } = seeded();
    const c = await open(d);
    const box = c.getByRole("textbox", { name: /Message/ });
    type(box, "/model");
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await c.findByRole("dialog", { name: "Model and effort" })).toBeTruthy();
    expect((box as HTMLTextAreaElement).value).toBe("");
    expect(written(d)).toEqual([]);
  });

  it("/usage shows Claude Code's panel in the chat as a command row, not the popover, and keeps it", async () => {
    const { d, a } = seeded();
    d.panelTexts["/usage"] = USAGE;
    let release = () => {};
    d.panelGate = new Promise<void>((r) => (release = r));
    const c = await open(d);
    const box = c.getByRole("textbox", { name: /Message/ });
    type(box, "/usage");
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    // A row says it is being read; nothing is typed by the chat itself (the daemon drives the terminal).
    const reading = await c.findByRole("group", { name: "Command /usage" });
    expect(reading.textContent).toMatch(/Reading it from the terminal…/);
    expect(d.callsOf("runAgentChatPanel")).toEqual([expect.objectContaining({ agentId: a.id, command: "/usage" })]);
    expect(written(d)).toEqual([]);
    expect((box as HTMLTextAreaElement).value).toBe("");
    release();
    const out = await c.findByLabelText("/usage output");
    // The code font block keeps the bars and their columns as the terminal drew them.
    expect(out.tagName).toBe("PRE");
    expect(out.textContent).toBe(USAGE.split("\n").slice(0, 10).join("\n"));
    expect(out.textContent).toMatch(/███▌ {3}┃ {27}39% used/);
    const row = out.closest<HTMLElement>(".chat-cmd")!;
    expect(row.textContent).toMatch(/From the terminal · \d/);
    fireEvent.click(within(row).getByRole("button", { name: /more lines · Show all/ }));
    expect(out.textContent).toBe(USAGE);
    expect(c.queryByRole("dialog", { name: "Context and usage" })).toBeNull();
    expect(c.queryByText(/Reading it from the terminal/)).toBeNull();
    expect(c.getAllByRole("group", { name: "Command /usage" })).toHaveLength(1);
    expect(main().querySelector(".chat-msg.pending")).toBeNull();

    // A view opened again (another tab, a reload) gets it from the daemon with the conversation.
    cleanup();
    const again = await open(d);
    expect((await again.findByLabelText("/usage output")).textContent).toMatch(/39% used/);
  });

  it("says when a panel could not be read, with the terminal one tap away", async () => {
    const { d, a } = seeded();
    d.panelFail = "a panel is open in the terminal; close it there (Esc)";
    const c = await open(d);
    const box = c.getByRole("textbox", { name: /Message/ });
    type(box, "/status");
    fireEvent.keyDown(box, { key: "Escape" });
    fireEvent.keyDown(box, { key: "Enter" });
    const alert = await c.findByRole("alert");
    expect(alert.textContent).toMatch(/Not shown: a panel is open in the terminal; close it there \(Esc\)/);
    fireEvent.click(within(alert).getByRole("button", { name: "Show terminal" }));
    await waitFor(() => expect(main().querySelector(`.terminal-pane[data-session="${a.sessionId}"]`)?.hasAttribute("hidden")).toBe(false));
  });

  it("the ring's Open /usage copies the panel into the chat", async () => {
    const { d } = seeded({ contextTokens: 164_000n, contextWindow: 400_000n, autocompactBuffer: 33_000n });
    d.panelTexts["/usage"] = USAGE;
    const c = await open(d);
    fireEvent.click(c.getByRole("button", { name: "Context 41% used" }));
    const pop = c.getByRole("dialog", { name: "Context and usage" });
    fireEvent.click(within(pop).getByRole("button", { name: "Open /usage" }));
    expect((await c.findByLabelText("/usage output")).textContent).toMatch(/39% used/);
    expect(d.callsOf("runAgentChatPanel")).toEqual([expect.objectContaining({ command: "/usage" })]);
    expect(written(d)).toEqual([]);
    expect(c.queryByRole("dialog", { name: "Context and usage" })).toBeNull();
  });

  it("a message not recorded after 15s says it may be waiting in the terminal", async () => {
    const { d, a } = seeded();
    const c = await open(d);
    const box = c.getByRole("textbox", { name: /Message/ });
    type(box, "run the tests");
    fireEvent.keyDown(box, { key: "Enter" });
    expect(await c.findByText(/waiting for the agent to record it/)).toBeTruthy();
    const t0 = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(t0 + 16_000);
    try {
      d.setChat(a.id, { state: { kind: "claude-code", status: AgentStatus.IDLE, sessionId: a.sessionId, transcriptFound: true, model: "claude-opus-5-5" } });
      const hint = await c.findByText(/Not recorded yet · it may be waiting in the terminal/);
      fireEvent.click(within(hint.parentElement!).getByRole("button", { name: "Show terminal" }));
      await waitFor(() => expect(main().querySelector(`.terminal-pane[data-session="${a.sessionId}"]`)?.hasAttribute("hidden")).toBe(false));
    } finally {
      now.mockRestore();
    }
  });

  it("shows the context ring next to Send, its popover's figures, and Compact now after a confirm", async () => {
    const { d } = seeded({ contextTokens: 164_000n, contextWindow: 400_000n, autocompactBuffer: 33_000n });
    const c = await open(d);
    const ring = c.getByRole("button", { name: "Context 41% used" });
    expect(ring.classList.contains("lv-ok")).toBe(true);
    // The old text label is gone.
    expect(main().querySelector(".chat")!.textContent).not.toMatch(/context \d+%/i);
    fireEvent.click(ring);
    const pop = c.getByRole("dialog", { name: "Context and usage" });
    expect(pop.textContent).toMatch(/41% used/);
    expect(pop.textContent).toMatch(/164k of 400k tokens/);
    expect(pop.textContent).toMatch(/Free236k/);
    expect(pop.textContent).toMatch(/near 367k \(33k buffer\)/);
    expect(pop.textContent).toMatch(/ModelOpus 5\.5/);
    fireEvent.click(within(pop).getByRole("button", { name: "Compact now" }));
    expect(written(d)).toEqual([]);
    fireEvent.click(within(pop).getByRole("button", { name: "Compact" }));
    await waitFor(() => expect(written(d)).toEqual(["/compact\r"]));
    // Escape closes the popover.
    fireEvent.click(ring);
    await act(async () => {
      fireEvent.keyDown(document, { key: "Escape" });
    });
    expect(c.queryByRole("dialog", { name: "Context and usage" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Context and usage" })).toBeNull();
  });

  it("turns the ring danger near auto-compact and refuses Compact now while the agent works", async () => {
    const { d } = seeded({ status: AgentStatus.WORKING, contextTokens: 340_000n, contextWindow: 400_000n, autocompactBuffer: 33_000n });
    const c = await open(d);
    const ring = c.getByRole("button", { name: "Context 85% used, near auto-compact" });
    expect(ring.classList.contains("lv-high")).toBe(true);
    fireEvent.click(ring);
    const pop = c.getByRole("dialog", { name: "Context and usage" });
    expect((within(pop).getByRole("button", { name: "Compact now" }) as HTMLButtonElement).disabled).toBe(true);
    expect(pop.textContent).toMatch(/Wait until the agent stops working\./);
  });
});

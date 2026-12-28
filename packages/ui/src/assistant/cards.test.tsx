import { afterEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentPermission, AgentStatus, AssistantActionStatus } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";
import { getThemeState, resetThemes } from "../theme/engine.js";

// Action cards (docs/specs/assistant.md §5): what will run, where, every
// parameter, then Run / Dismiss; states pending, running, done, failed,
// dismissed; actionable after reload and in other windows.

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  return { d, wt };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  return render(<App connection={conn} />);
}

const loaded = () => within(sidebar()).findByText("fix-login");
const thePanel = () => within(screen.getByRole("complementary", { name: "Aven assistant" }));
const card = (title: string) => thePanel().findByRole("region", { name: title });
const resolves = (d: FakeDaemon) => d.callsOf("resolveAssistantAction") as { actionId: string; run: boolean }[];

async function openPanel() {
  fireEvent.click(within(sidebar()).getByRole("button", { name: /^Ask Aven/ }));
  await waitFor(() => expect(screen.queryByRole("complementary", { name: "Aven assistant" })).not.toBeNull());
}

function ask(text: string) {
  const box = thePanel().getByRole("textbox", { name: "Message Aven" });
  fireEvent.change(box, { target: { value: text } });
  fireEvent.keyDown(box, { key: "Enter" });
}

const input = {
  tool: "send_agent_input",
  title: "Send input to agent claude-code on fix-login",
  machineName: "laptop (host)",
  paramsJson: JSON.stringify({ agent_id: "agt_1", agent: "claude-code on fix-login", session_id: "ses_1", text: "yes\nthen run `make test`\n" + "x".repeat(600), submit: true }),
};

/** A thread whose reply proposed `a`, already stored (as after a reload). */
function storedCard(d: FakeDaemon, a: Parameters<FakeDaemon["assistant"]["addAction"]>[2]) {
  const th = d.assistant.addThread("Answer the agent", [
    { role: "user", text: "Answer the agent" },
    { role: "assistant", text: "I proposed an answer." },
  ]);
  const action = d.assistant.addAction(th.id, 2, a);
  localStorage.setItem("aven.assistant", JSON.stringify({ width: 400, threadId: th.id }));
  return { th, action };
}

describe("assistant action cards", () => {
  it("shows what will run, then Run goes running → done with an in-app link", async () => {
    const { d, wt } = seeded();
    d.assistant.script = () => [
      { action: { tool: "start_agent", title: "Start agent reviewer on fix-login", machineName: "laptop (host)", paramsJson: JSON.stringify({ worktree_id: wt.id, worktree: "fix-login", profile: "reviewer", kind: "claude-code", prompt: "Review the auth change", skip_permissions: true }) } },
      { text: "I proposed starting the reviewer." },
    ];
    let finish: (() => void) | null = null;
    d.assistant.outcome = (a) => {
      finish = () => d.assistant.finishAction(a.id, { resultJson: JSON.stringify({ summary: "Started agent agt_9", link: `aven://worktree/${wt.id}` }) });
      return null;
    };
    start(d);
    await loaded();
    await openPanel();
    ask("start the reviewer on fix-login");
    const c = within(await card("Start agent reviewer on fix-login"));
    expect(c.getByText("Waiting for you")).toBeTruthy();
    expect(c.getByText("on laptop (host)")).toBeTruthy();
    const params = [...c.getAllByRole("term")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(params).toEqual([
      ["Worktree", "fix-login"],
      ["Profile", "reviewer"],
      ["Agent", "Claude Code"],
      ["Prompt", "Review the auth change"],
      ["Skips permission prompts", "yes"],
    ]);
    expect(resolves(d)).toHaveLength(0);

    fireEvent.click(c.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(c.getByText("Running")).toBeTruthy());
    expect((c.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled).toBe(true);
    expect((c.getByRole("button", { name: "Dismiss" }) as HTMLButtonElement).disabled).toBe(true);
    // A second click while it runs sends nothing.
    fireEvent.click(c.getByRole("button", { name: "Run" }));
    expect(resolves(d)).toEqual([expect.objectContaining({ run: true })]);

    act(() => finish!());
    await thePanel().findByText("Started agent agt_9");
    const done = within(await card("Start agent reviewer on fix-login"));
    expect(done.getByText("Done")).toBeTruthy();
    expect(done.queryByRole("button", { name: "Run" })).toBeNull();
    fireEvent.click(done.getByRole("button", { name: "Open worktree" }));
    await waitFor(() => expect(within(main()).getAllByText("fix-login").length).toBeGreaterThan(0));
  });

  it("a clone card shows git's progress while it runs, then the project it made", async () => {
    const { d } = seeded();
    const { action } = storedCard(d, { tool: "clone_project", title: "Clone tool as a project", machineName: "laptop (host)", paramsJson: JSON.stringify({ url: "https://github.com/me/tool.git", dir: "/home/dev/src", name: "tool", destination: "/home/dev/src/tool" }) });
    d.assistant.outcome = () => null;
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Clone tool as a project"));
    expect([...c.getAllByRole("term")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent])).toEqual([
      ["From", "https://github.com/me/tool.git"],
      ["Into", "/home/dev/src/tool"],
    ]);
    expect(c.queryByRole("progressbar")).toBeNull();
    fireEvent.click(c.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(resolves(d)).toHaveLength(1));
    act(() => d.assistant.progressAction(action.id, "Starting", -1));
    expect((await c.findByRole("progressbar")).hasAttribute("value")).toBe(false);
    act(() => d.assistant.progressAction(action.id, "Receiving objects", 40));
    await c.findByText("Receiving objects · 40%");
    expect(c.getByRole("progressbar").getAttribute("value")).toBe("40");
    act(() => void d.assistant.finishAction(action.id, { resultJson: JSON.stringify({ summary: "Cloned and added project tool", link: "aven://project/prj_1" }) }));
    await c.findByText("Cloned and added project tool");
    expect(c.queryByRole("progressbar")).toBeNull();
    expect(c.getByRole("button", { name: "Open project" })).toBeTruthy();
  });

  it("an add card names the repository, and the folder it was found from", async () => {
    const { d } = seeded();
    storedCard(d, { tool: "add_project", title: "Add project app", machineName: "devbox", paramsJson: JSON.stringify({ path: "/src/app", name: "app", folder: "/src/app/web", origin: "https://github.com/me/app.git" }) });
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Add project app"));
    expect([...c.getAllByRole("term")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent])).toEqual([
      ["Repository", "/src/app"],
      ["Name", "app"],
      ["Found from", "/src/app/web"],
      ["Origin", "https://github.com/me/app.git"],
    ]);
  });

  it("Open agent on an agent whose command ended says so, instead of doing nothing", async () => {
    const { d, wt } = seeded();
    const a = d.addAgent({ worktreeId: wt.id, kind: "shell" });
    d.assistant.script = () => [
      { action: { tool: "start_agent", title: "Start agent shell bash on fix-login", machineName: "laptop (host)", paramsJson: JSON.stringify({ worktree_id: wt.id, worktree: "fix-login", kind: "shell", argv: ["bash", "-c", "exit 2"] }) } },
      { text: "I proposed running it." },
    ];
    d.assistant.outcome = () => ({ resultJson: JSON.stringify({ summary: `Started agent ${a.id}`, link: `aven://agent/${a.id}` }) });
    start(d);
    await loaded();
    await openPanel();
    ask("run it");
    await thePanel().findByText("I proposed running it.");
    fireEvent.click(within(await card("Start agent shell bash on fix-login")).getByRole("button", { name: "Run" }));
    await waitFor(() => expect(resolves(d)).toHaveLength(1));
    // The command exits with code 2 and its terminal is closed.
    act(() => {
      d.exitSession(a.sessionId, 2);
      d.forgetSession(a.sessionId);
      d.setAgentStatus(a.id, AgentStatus.ERROR, "exited with code 2");
    });
    await thePanel().findByText(`Started agent ${a.id}`);
    fireEvent.click(within(await card("Start agent shell bash on fix-login")).getByRole("button", { name: "Open agent" }));
    await screen.findByText("That agent has ended (exited with code 2) and its terminal is closed");
    await waitFor(() => expect(within(main()).getAllByText("fix-login").length).toBeGreaterThan(0));
  });

  it("shows the full text of send_agent_input, scrollable and focusable", async () => {
    const { d } = seeded();
    storedCard(d, input);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(input.title));
    const text = c.getByLabelText("Text");
    expect(text.tagName).toBe("PRE");
    expect(text.textContent).toBe("yes\nthen run `make test`\n" + "x".repeat(600));
    expect(text.tabIndex).toBe(0);
    expect(c.getByText("Then Enter").nextElementSibling?.textContent).toBe("yes");
  });

  it("says what the daemon removed from send_agent_input text", async () => {
    const { d } = seeded();
    const cleaned = {
      ...input,
      paramsJson: JSON.stringify({ ...JSON.parse(input.paramsJson), text: "echo ok", removed: "1 escape sequence, 1 control character (CR)" }),
    };
    storedCard(d, cleaned);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(input.title));
    expect(c.getByText("Removed").nextElementSibling?.textContent).toBe("1 escape sequence, 1 control character (CR)");
  });

  it("shows no Removed row when nothing was removed", async () => {
    const { d } = seeded();
    storedCard(d, input);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(input.title));
    expect(c.queryByText("Removed")).toBeNull();
  });

  it("a failed run shows the error; Dismiss leaves a muted card and runs nothing", async () => {
    const { d } = seeded();
    const { th } = storedCard(d, input);
    d.assistant.addAction(th.id, 2, { tool: "stop_agent", title: "Stop agent codex", machineName: "laptop (host)", paramsJson: '{"agent_id":"agt_2","agent":"codex"}' });
    d.assistant.outcome = () => ({ error: "session ses_1 has exited" });
    start(d);
    await loaded();
    await openPanel();
    const send = within(await card(input.title));
    fireEvent.click(send.getByRole("button", { name: "Run" }));
    await send.findByText("session ses_1 has exited");
    expect(send.getByText("Failed")).toBeTruthy();
    expect(send.getByRole("alert").textContent).toContain("It did not run through");

    const stop = within(await card("Stop agent codex"));
    fireEvent.click(stop.getByRole("button", { name: "Dismiss" }));
    await stop.findByText(/Dismissed\. Nothing ran\./);
    expect(stop.queryByRole("button", { name: "Run" })).toBeNull();
    expect(resolves(d).map((r) => r.run)).toEqual([true, false]);
    expect([...d.assistant.actions.values()].map((a) => a.status)).toEqual([AssistantActionStatus.FAILED, AssistantActionStatus.DISMISSED]);
  });

  it("a pending card stays actionable after reload, and follows another window's click", async () => {
    const { d } = seeded();
    const { action } = storedCard(d, input);
    const second = { tool: "stop_agent", title: "Stop agent codex", machineName: "laptop (host)", paramsJson: '{"agent_id":"agt_2","agent":"codex"}' };
    const other = d.assistant.addAction(action.threadId, 2, second);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(input.title));
    expect((c.getByRole("button", { name: "Run" }) as HTMLButtonElement).disabled).toBe(false);

    // Another window runs the second card: this one shows it done.
    const phone = fakeConnection(d).connect();
    await phone.resolveAssistantAction(other.id, true);
    const s = within(await card("Stop agent codex"));
    await s.findByText("Ran stop_agent");
    expect(s.queryByRole("button", { name: "Run" })).toBeNull();
    // A click there that arrives late returns the state as it is.
    expect((await phone.resolveAssistantAction(other.id, false)).status).toBe(AssistantActionStatus.DONE);
  });

  it("cards are focusable, Run and Dismiss are plain buttons, and no key runs an action", async () => {
    const { d } = seeded();
    storedCard(d, input);
    start(d);
    await loaded();
    await openPanel();
    const el = await card(input.title);
    expect(el.tabIndex).toBe(0);
    el.focus();
    expect(document.activeElement).toBe(el);
    const buttons = within(el).getAllByRole("button");
    expect(buttons.map((b) => [b.getAttribute("aria-label") ?? b.textContent, b.tabIndex])).toEqual([
      ["Run", 0],
      ["Dismiss", 0],
    ]);
    for (const key of ["Enter", " ", "r", "Enter"]) {
      fireEvent.keyDown(el, { key });
      fireEvent.keyDown(el, { key, ctrlKey: true });
      fireEvent.keyDown(el, { key, metaKey: true });
    }
    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(resolves(d)).toHaveLength(0);
  });

  it("a new card while the panel is closed adds an inbox notice that opens the thread", async () => {
    const { d } = seeded();
    d.assistant.script = () => [{ hold: true }];
    start(d);
    await loaded();
    // Another window's run proposes a card; this window's panel is closed.
    const other = fakeConnection(d).connect();
    other.assistantSend({ text: "Answer the agent" }, () => {});
    await waitFor(() => expect(d.assistant.runs.size).toBe(1));
    act(() => void d.assistant.live().action(input));
    const bell = within(sidebar()).getByRole("button", { name: /^Notifications/ });
    await waitFor(() => expect(bell.getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    fireEvent.click(bell);
    const notice = within(sidebar()).getByRole("button", { name: /Aven proposes an action/ });
    expect(notice.textContent).toContain(input.title);
    fireEvent.click(notice);
    await card(input.title);
    act(() => d.assistant.live().done());
  });
});

describe("theme cards", () => {
  afterEach(() => resetThemes());
  const dusk = {
    name: "Dusk",
    mode: "dark",
    extends: "Aven Green",
    dark: { background: "#14121a", "aven-accent": "#b48cff" },
  };

  it("create_theme previews the theme, shows its JSON collapsed, and Run saves and applies it here", async () => {
    const { d } = seeded();
    storedCard(d, { tool: "create_theme", title: "Create theme Dusk and apply it", machineName: "laptop (host)", paramsJson: JSON.stringify({ theme: dusk, apply: true }) });
    d.assistant.outcome = () => ({ resultJson: JSON.stringify({ summary: "Saved theme Dusk and applied it", applied_by: "client" }) });
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Create theme Dusk and apply it"));
    expect(c.getByText(/Preview of Dusk, dark/)).toBeTruthy();
    expect(c.getByText("Theme JSON").closest("details")!.open).toBe(false);
    expect(c.getByLabelText("Theme JSON").textContent).toContain('"#b48cff"');
    fireEvent.click(c.getByRole("button", { name: "Run" }));
    await waitFor(() => expect(getThemeState().applied.theme.id).toBe("user:dusk"));
    expect(document.getElementById("aven-theme")!.textContent).toContain("--aven-accent: #b48cff");
    expect(resolves(d)).toEqual([expect.objectContaining({ run: true })]);
  });

  it("refuses to run a theme this device cannot load, and Dismiss changes nothing", async () => {
    const { d } = seeded();
    const { th } = storedCard(d, { tool: "create_theme", title: "Create theme Bad", machineName: "laptop (host)", paramsJson: JSON.stringify({ theme: { name: "Bad", mode: "dark", dark: { background: "#000000" } } }) });
    d.assistant.addAction(th.id, 2, { tool: "apply_theme", title: "Apply theme Clay", machineName: "laptop (host)", paramsJson: JSON.stringify({ theme_id: "clay", theme: "Clay" }) });
    start(d);
    await loaded();
    await openPanel();
    const bad = within(await card("Create theme Bad"));
    expect(bad.getByRole("list", { name: "Problems" }).textContent).toMatch(/missing/);
    fireEvent.click(bad.getByRole("button", { name: "Run" }));
    await bad.findByText(/^Not run:/);
    expect(resolves(d)).toEqual([]);

    const clay = within(await card("Apply theme Clay"));
    expect(clay.getByText(/Preview of Clay/)).toBeTruthy();
    fireEvent.click(clay.getByRole("button", { name: "Dismiss" }));
    await clay.findByText(/Dismissed\. Nothing ran\./);
    expect(getThemeState().applied.theme.id).toBe("aven-green");
  });
});

describe("agent profile cards", () => {
  const proposed = {
    name: "go-reviewer",
    kind: "claude-code",
    model: "sonnet",
    permission_mode: "plan",
    system_prompt: "Review Go changes.\nCheck error handling.\nCheck tests.\nKeep it short.",
    allowed_tools: ["Read", "Grep"],
    mcp_servers: { docs: { url: "https://docs.example/mcp" } },
  };
  const newCard = { tool: "save_agent_profile", title: "Create agent profile go-reviewer", machineName: "laptop (host)", paramsJson: JSON.stringify({ profile: proposed, replace: false, template: "reviewer" }) };

  it("shows the profile compactly, and Save saves it here (create only) before the card is done", async () => {
    const { d } = seeded();
    storedCard(d, newCard);
    d.assistant.outcome = () => ({ resultJson: JSON.stringify({ summary: "Created agent profile go-reviewer", applied_by: "client", link: "aven://page/profiles" }) });
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Create agent profile go-reviewer"));
    const rows = [...c.getAllByRole("term")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]);
    expect(rows).toEqual([
      ["Name", "go-reviewer"],
      ["Agent", "Claude Code"],
      ["Model", "sonnet"],
      ["Permission", "CLI mode: plan"],
      ["From template", "reviewer"],
      ["Also", "2 allowed tools · MCP: docs"],
      ["Instructions", "Review Go changes.\nCheck error handling.\nCheck tests.\n…"],
    ]);
    expect(c.queryByRole("list", { name: "Changes" })).toBeNull();
    expect(c.queryByRole("button", { name: "Run" })).toBeNull();
    fireEvent.click(c.getByRole("button", { name: "Save" }));
    await c.findByText("Created agent profile go-reviewer");
    const saves = d.callsOf("saveAgentProfile") as { profile: { name: string; model: string; systemPrompt: string; allowedTools: string[]; mcpServers: Record<string, { url: string }> }; create: boolean }[];
    expect(saves).toHaveLength(1);
    expect(saves[0]!.create).toBe(true);
    expect(saves[0]!.profile).toMatchObject({ name: "go-reviewer", kind: "claude-code", model: "sonnet", permissionMode: "plan", systemPrompt: proposed.system_prompt, allowedTools: ["Read", "Grep"] });
    expect(saves[0]!.profile.mcpServers.docs!.url).toBe("https://docs.example/mcp");
    expect(d.profiles.get("go-reviewer")?.model).toBe("sonnet");
    expect(resolves(d)).toEqual([expect.objectContaining({ run: true })]);
    expect(c.getByRole("button", { name: "Open Agents" })).toBeTruthy();
  });

  it("shows soul, skills, memory and permission, lists their changes, and Save sends them", async () => {
    const { d } = seeded();
    d.addProfile({ name: "pr-reviewer", kind: "claude-code", model: "opus" });
    storedCard(d, {
      tool: "save_agent_profile",
      title: "Replace agent profile pr-reviewer",
      machineName: "laptop (host)",
      paramsJson: JSON.stringify({
        profile: { name: "pr-reviewer", kind: "claude-code", model: "opus", soul: "Patient senior reviewer.\nExplains why.", skills: ["go-style", "orchestration"], memory: true, permission: "AGENT_PERMISSION_ACCEPT_EDITS" },
        replace: true,
        changes: ["Permission: machine setting → accept-edits", "Soul: added", "Skills: +go-style, +orchestration", "Memory: no → yes"],
      }),
    });
    d.assistant.outcome = () => ({ resultJson: JSON.stringify({ summary: "Saved agent profile pr-reviewer", applied_by: "client", link: "aven://page/profiles" }) });
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Replace agent profile pr-reviewer"));
    const rows = Object.fromEntries([...c.getAllByRole("term")].map((dt) => [dt.textContent, dt.nextElementSibling?.textContent]));
    expect(rows).toMatchObject({ Permission: "Accept edits", Skills: "go-style, orchestration", Also: "keeps a memory", Soul: "Patient senior reviewer.\nExplains why." });
    expect(c.getByRole("list", { name: "Changes" }).textContent).toBe("Permission: machine setting → accept-editsSoul: addedSkills: +go-style, +orchestrationMemory: no → yes");
    fireEvent.click(c.getByRole("button", { name: "Save" }));
    await c.findByText("Saved agent profile pr-reviewer");
    expect(d.profiles.get("pr-reviewer")).toMatchObject({ soul: "Patient senior reviewer.\nExplains why.", skills: ["go-style", "orchestration"], memory: true, permission: AgentPermission.ACCEPT_EDITS });
  });

  it("a refused save keeps the card waiting with the reason, and the daemon never hears of it", async () => {
    const { d } = seeded();
    d.addProfile({ name: "go-reviewer", kind: "codex" });
    storedCard(d, newCard);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Create agent profile go-reviewer"));
    fireEvent.click(c.getByRole("button", { name: "Save" }));
    await c.findByText(/^Not saved: .*already exists/);
    expect(c.getByText("Waiting for you")).toBeTruthy();
    expect(resolves(d)).toEqual([]);
    expect(d.profiles.get("go-reviewer")?.kind).toBe("codex");
  });

  it("a replacing card lists what changes; Edit template opens the editor prefilled and unsaved", async () => {
    const { d } = seeded();
    d.addProfile({ name: "pr-reviewer", kind: "claude-code", model: "opus", systemPrompt: "Review the diff." });
    storedCard(d, {
      tool: "save_agent_profile",
      title: "Replace agent profile pr-reviewer",
      machineName: "laptop (host)",
      paramsJson: JSON.stringify({ profile: { name: "pr-reviewer", kind: "claude-code", model: "sonnet", system_prompt: "Review the diff." }, replace: true, changes: ["Model: opus → sonnet"] }),
    });
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Replace agent profile pr-reviewer"));
    expect(c.getByText(/Replaces the saved profile/).textContent).toBe("Replaces the saved profile pr-reviewer:");
    expect(c.getByRole("list", { name: "Changes" }).textContent).toBe("Model: opus → sonnet");
    fireEvent.click(c.getByRole("button", { name: "Edit template" }));
    const form = within(await within(main()).findByRole("form", { name: "Template settings" }));
    await waitFor(() => expect((form.getByDisplayValue("sonnet") as HTMLInputElement).value).toBe("sonnet"));
    expect(within(main()).getByText(/Aven's proposed changes, not saved yet/)).toBeTruthy();
    // Nothing saved, and the card still waits.
    expect(d.callsOf("saveAgentProfile")).toHaveLength(0);
    expect(d.profiles.get("pr-reviewer")?.model).toBe("opus");
    expect(c.getByText("Waiting for you")).toBeTruthy();
  });

  it("Edit template on a new profile opens a new template prefilled; Dismiss saves nothing", async () => {
    const { d } = seeded();
    storedCard(d, newCard);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Create agent profile go-reviewer"));
    fireEvent.click(c.getByRole("button", { name: "Edit template" }));
    const m = within(main());
    await m.findByRole("heading", { level: 2, name: "go-reviewer" });
    expect(m.getByDisplayValue("go-reviewer")).toBeTruthy();
    expect(m.getByText("· Not saved yet")).toBeTruthy();
    expect(m.getByText("Aven's proposed template, not saved yet.")).toBeTruthy();
    fireEvent.click(c.getByRole("button", { name: "Dismiss" }));
    await c.findByText("Dismissed. Nothing was saved.");
    expect(d.callsOf("saveAgentProfile")).toHaveLength(0);
    expect(resolves(d)).toEqual([expect.objectContaining({ run: false })]);
  });

  it("Save on the card while its draft is open in the editor shows the saved profile there", async () => {
    const { d } = seeded();
    storedCard(d, newCard);
    d.assistant.outcome = () => ({ resultJson: JSON.stringify({ summary: "Created agent profile go-reviewer", applied_by: "client", link: "aven://page/profiles" }) });
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card("Create agent profile go-reviewer"));
    fireEvent.click(c.getByRole("button", { name: "Edit template" }));
    const m = within(main());
    await m.findByText("· Not saved yet");
    fireEvent.click(c.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(m.queryByText(/not saved yet/)).toBeNull());
    expect(m.getByRole("heading", { level: 2, name: "go-reviewer" })).toBeTruthy();
    expect(m.getByRole("button", { name: /go-reviewer/ }).getAttribute("aria-current")).toBe("true");
  });

});

describe("web page cards (web_fetch)", () => {
  const longURL = "https://docs.example.com/guides/install/linux/" + "section-".repeat(12) + "end?os=linux";
  const fetchCard = {
    tool: "web_fetch",
    title: "Open docs.example.com/guides/install/linux/…?",
    paramsJson: JSON.stringify({ url: longURL, host: "docs.example.com", reason: "the install steps for Linux" }),
  };

  it("shows the host and path, the full URL behind Show full URL and the reason; Allow opens it", async () => {
    const { d } = seeded();
    storedCard(d, fetchCard);
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(fetchCard.title));
    expect(c.getByText("Waiting for you")).toBeTruthy();
    expect(c.getByText("the install steps for Linux")).toBeTruthy();
    expect(c.queryByText(longURL)).toBeNull();
    const more = c.getByRole("button", { name: "Show full URL" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(more);
    expect(c.getByText(longURL)).toBeTruthy();
    expect(c.getByRole("button", { name: "Show less" }).getAttribute("aria-expanded")).toBe("true");
    expect(c.getByText("Nothing opens until you allow it.")).toBeTruthy();
    fireEvent.click(c.getByRole("button", { name: "Allow" }));
    await c.findByText("Allowed", { selector: ".asst-card-state" });
    expect(c.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(resolves(d)).toMatchObject([{ run: true, alwaysAllow: false }]);
  });

  it("Always allow <host> allows it and adds the site; Dismiss denies", async () => {
    const { d } = seeded();
    const { th } = storedCard(d, fetchCard);
    d.assistant.addAction(th.id, 2, { tool: "web_fetch", title: "Open other.example/page?", paramsJson: JSON.stringify({ url: "https://other.example/page", host: "other.example" }) });
    start(d);
    await loaded();
    await openPanel();
    const c = within(await card(fetchCard.title));
    fireEvent.click(c.getByRole("button", { name: "Always allow docs.example.com" }));
    await c.findByText("Allowed. docs.example.com opens without asking from now on");
    expect(d.assistant.settings.fetchAllowedHosts).toEqual(["docs.example.com"]);

    const other = within(await card("Open other.example/page?"));
    expect(other.queryByText("Why")).toBeNull();
    expect(other.queryByRole("button", { name: "Show full URL" })).toBeNull();
    fireEvent.click(other.getByRole("button", { name: "Dismiss" }));
    await other.findByText("Dismissed. The page was not opened.");
    expect(other.getByText("Not opened")).toBeTruthy();
    expect(resolves(d)).toMatchObject([
      { run: true, alwaysAllow: true },
      { run: false, alwaysAllow: false },
    ]);
  });

  it("a blocked URL says why, with no buttons; a timed-out one says no answer came", async () => {
    const { d } = seeded();
    const { th } = storedCard(d, {
      tool: "web_fetch",
      title: "Blocked: 169.254.169.254/latest/meta-data/",
      status: AssistantActionStatus.FAILED,
      error: "Blocked without asking: it points at a private or local address (169.254.169.254).",
      paramsJson: JSON.stringify({ url: "http://169.254.169.254/latest/meta-data/", host: "169.254.169.254" }),
    });
    d.assistant.addAction(th.id, 2, {
      tool: "web_fetch",
      title: "Open slow.example/?",
      status: AssistantActionStatus.DISMISSED,
      error: "No answer within 5 minutes, so the page was not opened.",
      paramsJson: JSON.stringify({ url: "https://slow.example/", host: "slow.example" }),
    });
    start(d);
    await loaded();
    await openPanel();
    const b = within(await card("Blocked: 169.254.169.254/latest/meta-data/"));
    expect(b.getByText("Blocked", { selector: ".asst-card-state" })).toBeTruthy();
    expect(b.getByRole("alert").textContent).toContain("Blocked without asking you");
    expect(b.getByText("It points at a private or local address (169.254.169.254).")).toBeTruthy();
    expect(b.queryAllByRole("button")).toEqual([]);
    const t = within(await card("Open slow.example/?"));
    expect(t.getByText("No answer within 5 minutes, so the page was not opened.")).toBeTruthy();
  });
});

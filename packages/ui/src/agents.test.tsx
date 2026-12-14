import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, openFromSidebar, sidebar, openPage } from "./test/nav.js";

// The YAML editor loads Monaco, which does not run in jsdom.
vi.mock("./editor/CodeEditor.js", () => ({ default: () => <textarea aria-label="YAML editor" /> }));

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" },
    { id: "gemini", displayName: "Gemini CLI", command: "gemini", installed: false },
  ]);
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const wt = [...d.worktrees.values()][0]!;
  const login = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  d.addProfile({ name: "reviewer", kind: "claude-code" });
  d.addProfile({ name: "docs", kind: "claude-code", description: "Keeps the docs current" });
  const now = Date.now();
  d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING, prompt: "write docs", profile: "reviewer", startedAtUnixMs: BigInt(now - 5 * 60_000), updatedAtUnixMs: BigInt(now - 1000) });
  const waiting = d.addAgent({
    worktreeId: login.id,
    kind: "claude-code",
    status: AgentStatus.NEEDS_INPUT,
    statusDetail: "Allow Bash(pnpm test)?",
    skipPermissions: true,
    profile: "reviewer",
    startedAtUnixMs: BigInt(now - 2 * 3600_000),
    updatedAtUnixMs: BigInt(now),
  });
  d.addAgent({ worktreeId: "", instant: true, cwd: "/home/dev", kind: "claude-code", status: AgentStatus.DONE, startedAtUnixMs: BigInt(now - 600_000), updatedAtUnixMs: BigInt(now - 300_000) });

  const remote = new FakeDaemon({ hostname: "build-01" });
  remote.setKinds([{ id: "codex", displayName: "Codex", command: "codex", installed: true, version: "" }]);
  remote.addProfile({ name: "gpu-bench", kind: "codex" });
  const api = remote.addProject({ path: "/srv/api" });
  const apiMain = [...remote.worktrees.values()].find((w) => w.projectId === api.id)!;
  remote.addAgent({ worktreeId: apiMain.id, kind: "codex", status: AgentStatus.IDLE });
  const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
  d.connectMachine(m.id);
  // Known but never connected: no store, no providers, a picker option that says so.
  d.addMachine({ name: "mac-mini", target: { case: "ssh", value: { host: "mac-mini" } } });
  return { d, remote, waiting };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

/** Agents › Settings: the tab's panel (the template editor), and its roster once listed. */
const tpl = () => screen.getByRole("tabpanel", { name: "Settings" });
async function openTemplates() {
  await within(sidebar()).findByRole("button", { name: /^Home/ });
  await openFromSidebar("Agents");
  fireEvent.click(await within(main()).findByRole("tab", { name: "Settings" }));
  return screen.findByRole("complementary", { name: "Templates" });
}

const rows = () => [...main().querySelectorAll<HTMLButtonElement>(".agent-row")];

describe("Agents › Settings (templates)", () => {
  it("lists the machine's templates, with no tabs and no past runs", async () => {
    const { d } = seeded();
    start(d);
    const roster = await openTemplates();
    await waitFor(() => expect(rows().map((r) => r.querySelector(".agent-row-name")?.textContent)).toEqual(["docs", "reviewer"]));
    expect(within(main()).getByRole("heading", { level: 1 }).textContent).toBe("Agents");
    expect(within(tpl()).queryByRole("tablist")).toBeNull();
    expect(tpl().textContent).toContain("Templates are YAML files in ~/.aven/profiles on laptop.");
    expect(roster.querySelector(".agents-count")?.textContent).toBe("2");
    expect(rows()[0]!.textContent).toContain("Keeps the docs current");
    // A run that came from no saved agent is not listed here.
    expect(within(main()).queryByText("write docs")).toBeNull();
  });

  it("shows an agent's running instances on its row and in the editor, each linked to its terminal", async () => {
    const { d, waiting } = seeded();
    start(d);
    const roster = await openTemplates();
    const reviewer = await within(roster).findByRole("button", { name: /reviewer/ });
    expect(within(reviewer).getByRole("img", { name: "2 running, 1 needs input" })).toBeTruthy();
    expect(reviewer.querySelector(".agent-row-running.waiting")).toBeTruthy();
    expect(within(roster).getByRole("button", { name: /docs/ }).querySelector(".agent-row-running")).toBeNull();

    fireEvent.click(reviewer);
    const running = await screen.findByRole("region", { name: "Running" });
    expect(within(running).getByRole("heading").textContent).toBe("Running · 2 running, 1 needs input");
    const items = within(running).getAllByRole("listitem");
    expect(items.map((li) => li.querySelector(".agent-running-place")?.textContent)).toEqual(["aven / fix-login", expect.stringMatching(/^aven \//)]);
    fireEvent.click(within(running).getByRole("button", { name: "Open terminal: aven / fix-login" }));
    expect(await screen.findByRole("heading", { name: "fix-login" })).toBeTruthy();
    expect(document.querySelector(`.terminal-pane[data-session="${waiting.sessionId}"]`)?.hasAttribute("hidden")).toBe(false);
  });

  it("drops an instance from the row once it ends", async () => {
    const { d, waiting } = seeded();
    start(d);
    const roster = await openTemplates();
    const reviewer = await within(roster).findByRole("button", { name: /reviewer/ });
    await within(reviewer).findByRole("img", { name: "2 running, 1 needs input" });
    act(() => d.setAgentStatus(waiting.id, AgentStatus.DONE));
    await within(reviewer).findByRole("img", { name: "1 running" });
  });

  it("starts a template machine-wide from its editor by default and opens the bot in the main area", async () => {
    const { d } = seeded();
    start(d);
    const roster = await openTemplates();
    fireEvent.click(await within(roster).findByRole("button", { name: /docs/ }));
    fireEvent.click(await within(main()).findByRole("button", { name: "Start…" }));
    const dialog = await screen.findByRole("dialog", { name: "Start docs" });
    const where = within(dialog).getByRole("combobox", { name: "Runs in" }) as HTMLSelectElement;
    expect(where.selectedOptions[0]?.textContent).toBe("This computer (laptop) · home folder");
    const go = await within(dialog).findByRole("button", { name: "Start" });
    await waitFor(() => expect((go as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(go);
    await waitFor(() => expect(d.callsOf("startAgent")).toEqual([expect.objectContaining({ profile: "docs", instant: true, cwd: "" })]));
    expect((d.callsOf("startAgent")[0] as { worktreeId?: string }).worktreeId).toBeFalsy();
    const agent = [...d.agents.values()].find((a) => a.profile === "docs")!;
    await waitFor(() => expect(document.querySelector(`.bot-view .terminal-pane[data-session="${agent.sessionId}"]`)).toBeTruthy());
    expect(within(main()).getByRole("heading", { level: 1 }).textContent).toBe("docs");
    expect(document.querySelector(`.instant-window .terminal-pane[data-session="${agent.sessionId}"]`)).toBeNull();
  });

  it("starts a remote machine's template machine-wide and opens the bot, named by machine", async () => {
    const { d, remote } = seeded();
    start(d);
    await openTemplates();
    const picker = within(tpl()).getByRole("combobox", { name: "Machine" }) as HTMLSelectElement;
    fireEvent.change(picker, { target: { value: [...picker.options].find((o) => o.textContent === "build-01")!.value } });
    const roster = await screen.findByRole("complementary", { name: "Templates" });
    fireEvent.click(await within(roster).findByRole("button", { name: /gpu-bench/ }));
    fireEvent.click(await within(main()).findByRole("button", { name: "Start…" }));
    const dialog = await screen.findByRole("dialog", { name: "Start gpu-bench" });
    expect((within(dialog).getByRole("combobox", { name: "Runs in" }) as HTMLSelectElement).selectedOptions[0]?.textContent).toBe("build-01 · home folder");
    expect(within(dialog).getByText(/a bot, listed under Agents/)).toBeTruthy();
    const go = await within(dialog).findByRole("button", { name: "Start" });
    await waitFor(() => expect((go as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(go);
    await waitFor(() => expect(remote.callsOf("startAgent")).toEqual([expect.objectContaining({ profile: "gpu-bench", instant: true, cwd: "" })]));
    const agent = [...remote.agents.values()].find((a) => a.profile === "gpu-bench")!;
    await waitFor(() => expect(document.querySelector(`.bot-view .terminal-pane[data-session="${agent.sessionId}"]`)).toBeTruthy());
    expect(within(main()).getByRole("heading", { level: 1 }).textContent).toBe("gpu-benchbuild-01");
  });

  it("teaches what a template is when there are none, with Blank and the examples one click away", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    const roster = await openTemplates();
    await within(roster).findByText("None on laptop yet.");
    expect(await within(main()).findByRole("heading", { name: "No templates yet" })).toBeTruthy();
    fireEvent.click(within(main()).getByRole("button", { name: /^Blank template/ }));
    expect(await within(main()).findByRole("heading", { level: 2, name: "New template" })).toBeTruthy();
  });
});

describe("Machines", () => {
  it("edits the picked machine's templates", async () => {
    const { d, remote } = seeded();
    start(d);
    await openTemplates();
    const picker = within(tpl()).getByRole("combobox", { name: "Machine" }) as HTMLSelectElement;
    // mac-mini never connected: it has no store, so nothing to pick.
    expect([...picker.options].map((o) => o.textContent)).toEqual(["laptop", "build-01"]);
    expect(picker.selectedOptions[0]?.textContent).toBe("laptop");
    await screen.findByText("reviewer");

    const build = [...picker.options].find((o) => o.textContent === "build-01")!;
    fireEvent.change(picker, { target: { value: build.value } });
    const list = await screen.findByRole("complementary", { name: "Templates" });
    await within(list).findByText("gpu-bench");
    expect(within(list).queryByText("reviewer")).toBeNull();
    expect(remote.callsOf("listAgentProfiles").length).toBeGreaterThan(0);
  });

  it("asks before unsaved edits go when the machine changes or the page is left", async () => {
    const { d } = seeded();
    start(d);
    const roster = await openTemplates();
    fireEvent.click(await within(roster).findByRole("button", { name: /reviewer/ }));
    const model = (await within(tpl()).findByLabelText(/^Model/)) as HTMLInputElement;
    fireEvent.change(model, { target: { value: "sonnet" } });

    // Another machine: held on the bar; the picker stays on laptop until Discard.
    const picker = within(tpl()).getByRole("combobox", { name: "Machine" }) as HTMLSelectElement;
    const build = [...picker.options].find((o) => o.textContent === "build-01")!;
    fireEvent.change(picker, { target: { value: build.value } });
    const bar = await screen.findByRole("alert");
    expect(bar.textContent).toContain("Discard unsaved changes to reviewer?");
    expect(picker.selectedOptions[0]?.textContent).toBe("laptop");
    fireEvent.click(within(bar).getByRole("button", { name: "Cancel" }));
    expect((within(tpl()).getByLabelText(/^Model/) as HTMLInputElement).value).toBe("sonnet");

    // Another page: the sidebar's Home waits too.
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Home/ }));
    expect(within(main()).getByRole("heading", { level: 1 }).textContent).toBe("Agents");
    fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Cancel" }));
    // So does the page's Running tab.
    fireEvent.click(within(main()).getByRole("tab", { name: /^Running/ }));
    expect(within(main()).getByRole("tab", { name: "Settings" }).getAttribute("aria-selected")).toBe("true");
    fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Cancel" }));

    fireEvent.change(picker, { target: { value: build.value } });
    fireEvent.click(within(await screen.findByRole("alert")).getByRole("button", { name: "Discard changes" }));
    await within(await screen.findByRole("complementary", { name: "Templates" })).findByText("gpu-bench");
    expect(d.callsOf("saveAgentProfile")).toHaveLength(0);
  });

  it("lets navigation through when nothing is unsaved", async () => {
    const { d } = seeded();
    start(d);
    const roster = await openTemplates();
    fireEvent.click(await within(roster).findByRole("button", { name: /reviewer/ }));
    await within(tpl()).findByLabelText(/^Model/);
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Home/ }));
    await waitFor(() => expect(within(main()).getByRole("heading", { level: 1 }).textContent).toBe("Home"));
    expect(screen.queryByText(/Discard unsaved changes/)).toBeNull();
  });

  it("says when the picked machine is not connected", async () => {
    const { d } = seeded();
    const off = new FakeDaemon({ hostname: "old-box" });
    const m = d.addMachine({ name: "old-box", target: { case: "ssh", value: { host: "old-box" } } }, off);
    d.connectMachine(m.id);
    start(d);
    await openTemplates();
    const picker = within(tpl()).getByRole("combobox", { name: "Machine" }) as HTMLSelectElement;
    await waitFor(() => expect([...picker.options].some((o) => o.textContent === "old-box")).toBe(true));
    d.disconnectMachine(m.id);
    await waitFor(() => expect([...picker.options].some((o) => o.textContent === "old-box (not connected)")).toBe(true));
    fireEvent.change(picker, { target: { value: m.id } });
    await screen.findByText("old-box is not connected");
    expect(screen.queryByRole("complementary", { name: "Templates" })).toBeNull();
  });
});

describe("Settings › Agents: agent CLIs", () => {
  async function openClis() {
    await within(sidebar()).findByRole("button", { name: /^Home/ });
    await openFromSidebar("Settings");
    return within(main()).findByRole("region", { name: "Agents" });
  }

  it("lists each connected machine's agent CLIs with version or why not installed", async () => {
    const { d } = seeded();
    start(d);
    const section = await openClis();
    const laptop = await within(section).findByRole("region", { name: "Agent CLIs on laptop" });
    const claude = (await within(laptop).findByText("Claude Code")).closest("li")!;
    expect(claude.textContent).toContain("installed");
    expect(claude.textContent).toContain("2.1.4");
    const gemini = within(laptop).getByText("Gemini CLI").closest("li")!;
    expect(gemini.textContent).toContain("not installed");
    expect(gemini.textContent).toContain("“gemini” not found on PATH");

    const build = await within(section).findByRole("region", { name: "Agent CLIs on build-01" });
    const codex = (await within(build).findByText("Codex")).closest("li")!;
    expect(codex.textContent).toContain("version unknown");
    // Nothing to install from here, and a never-connected machine has no section.
    expect(within(laptop).queryByRole("button", { name: /install/i })).toBeNull();
    expect(within(section).queryByRole("region", { name: "Agent CLIs on mac-mini" })).toBeNull();
  });

  it("shows the daemon's error when it cannot list agent CLIs", async () => {
    const d = new FakeDaemon({ hostname: "laptop", unimplemented: ["listAgentKinds"] });
    start(d);
    const section = await openClis();
    const laptop = await within(section).findByRole("region", { name: "Agent CLIs on laptop" });
    expect((await within(laptop).findByRole("alert")).textContent).toMatch(/not available yet/i);
  });

  it("shows the installed CLIs in the agent editor's Provider section", async () => {
    const { d } = seeded();
    start(d);
    const roster = await openTemplates();
    fireEvent.click(await within(roster).findByRole("button", { name: /reviewer/ }));
    const provider = await screen.findByRole("radiogroup", { name: "Provider" });
    const gemini = within(provider).getByRole("radio", { name: /Gemini CLI/ });
    expect(gemini.closest("label")!.textContent).toContain("not installed");
    expect((within(provider).getByRole("radio", { name: /Claude Code/ }) as HTMLInputElement).checked).toBe(true);
  });
});

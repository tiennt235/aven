import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, openFromWorkspace, sidebar, openPage } from "./test/nav.js";

// ProfilesPanel's YAML tab loads Monaco, which does not run in jsdom.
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
  const now = Date.now();
  d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING, prompt: "write docs", startedAtUnixMs: BigInt(now - 5 * 60_000), updatedAtUnixMs: BigInt(now - 1000) });
  const waiting = d.addAgent({
    worktreeId: login.id,
    kind: "claude-code",
    status: AgentStatus.NEEDS_INPUT,
    statusDetail: "Allow Bash(pnpm test)?",
    skipPermissions: true,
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

async function openAgents() {
  await within(sidebar()).findByRole("button", { name: /^Home/ });
    openPage("Agents");
  return within(main()).getByRole("tablist", { name: "Agents" });
}

const rows = () => [...main().querySelectorAll<HTMLButtonElement>(".agent-row")];

describe("Agents page", () => {
  it("has Runs, Profiles and Providers tabs with arrow keys between them", async () => {
    const { d } = seeded();
    start(d);
    const tabs = await openAgents();
    expect(within(tabs).getAllByRole("tab").map((t) => t.textContent)).toEqual(["Runs", "Profiles", "Providers"]);
    const runs = within(tabs).getByRole("tab", { name: "Runs" });
    expect(runs.getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tabpanel").getAttribute("aria-labelledby")).toBe(runs.id);

    runs.focus();
    fireEvent.keyDown(runs, { key: "ArrowRight" });
    expect(within(tabs).getByRole("tab", { name: "Profiles" }).getAttribute("aria-selected")).toBe("true");
    await within(await screen.findByRole("complementary", { name: "Agent profiles" })).findByText("reviewer");

    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(within(tabs).getByRole("tab", { name: "Providers" }).getAttribute("aria-selected")).toBe("true");
    await screen.findByRole("region", { name: "laptop" });
  });

  it("opens on Profiles from the workspace menu's Agent profiles", async () => {
    const { d } = seeded();
    start(d);
    await openFromWorkspace("Agent profiles");
    expect(within(main()).getByRole("tab", { name: "Profiles" }).getAttribute("aria-selected")).toBe("true");
    expect(within(main()).getByRole("heading", { level: 1 }).textContent).toBe("Agents");
    await screen.findByText("reviewer");
  });
});

describe("Runs", () => {
  it("lists needs-input first with kind, place, machine and running time", async () => {
    const { d } = seeded();
    start(d);
    await openAgents();
    await waitFor(() => expect(rows().length).toBe(4));
    const groups = within(main()).getAllByRole("heading", { level: 2 }).map((h) => h.textContent);
    expect(groups).toEqual(["needs input 1", "working 1", "idle 1", "done 1"]);

    const first = rows()[0]!;
    expect(first.textContent).toContain("claude-code");
    expect(first.textContent).toContain("aven / fix-login");
    expect(first.querySelector(".agent-machine")?.textContent).toBe("laptop");
    expect(first.querySelector(".agent-age")?.textContent).toBe("2h");

    const instant = rows().at(-1)!;
    expect(instant.querySelector(".agent-where")?.textContent).toBe("instant · /home/dev");
    // A finished agent's time stops at its last update.
    expect(instant.querySelector(".agent-age")?.textContent).toBe("5m");
    // The remote machine's agents are on the same list, named by machine.
    const idle = rows()[2]!;
    expect(idle.querySelector(".agent-machine")?.textContent).toBe("build-01");
    expect(idle.querySelector(".agent-where")?.textContent).toMatch(/^api \/ /);
  });

  it("shows running sub-agents before the status detail", async () => {
    const { d, waiting } = seeded();
    start(d);
    await openAgents();
    await waitFor(() => expect(rows().length).toBe(4));
    expect(main().querySelector(".agent-subagents")).toBeNull();
    act(() => d.setAgentStatus(waiting.id, AgentStatus.NEEDS_INPUT, "Allow Bash(pnpm test)?", { runningSubagents: 2 }));
    await waitFor(() => expect(rows()[0]!.querySelector(".agent-detail")?.textContent).toBe("2 sub-agentsAllow Bash(pnpm test)?"));
    expect(rows()[0]!.querySelector(".agent-subagents")?.textContent).toBe("2 sub-agents");
  });

  it("marks the agents that skip permission prompts with an icon and a tooltip", async () => {
    const { d } = seeded();
    start(d);
    await openAgents();
    await waitFor(() => expect(rows().length).toBe(4));
    const marks = rows().map((r) => within(r).queryByRole("img", { name: "skips prompts" }));
    expect(marks.map(Boolean)).toEqual([true, false, false, false]);
    vi.useFakeTimers();
    try {
      fireEvent.mouseEnter(marks[0]!.parentElement!);
      act(() => void vi.advanceTimersByTime(600));
      expect(screen.getByRole("tooltip").textContent).toBe("Skips permission prompts: runs commands and edits files without asking");
    } finally {
      vi.useRealTimers();
    }
  });

  it("roves focus with the arrow keys and keeps one row in the Tab order", async () => {
    const { d, waiting } = seeded();
    start(d);
    await openAgents();
    await waitFor(() => expect(rows().length).toBe(4));
    const list = rows();
    expect(list.map((r) => r.tabIndex)).toEqual([0, -1, -1, -1]);

    list[0]!.focus();
    fireEvent.keyDown(list[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(list[1]);
    fireEvent.keyDown(list[1]!, { key: "End" });
    expect(document.activeElement).toBe(list[3]);
    fireEvent.keyDown(list[3]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(list[0]);
    fireEvent.keyDown(list[0]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(list[3]);
    fireEvent.keyDown(list[3]!, { key: "Home" });
    fireEvent.keyDown(list[0]!, { key: "ArrowDown" });
    // The last row focused is the one Tab comes back to.
    await waitFor(() => expect(rows().map((r) => r.tabIndex)).toEqual([-1, 0, -1, -1]));

    // Enter on a button clicks it: the needs-input agent opens in its worktree.
    fireEvent.click(list[0]!);
    expect(await screen.findByRole("heading", { name: "fix-login" })).toBeTruthy();
    expect(document.querySelector(`.terminal-pane[data-session="${waiting.sessionId}"]`)?.hasAttribute("hidden")).toBe(false);
  });

  it("shows the empty state with no agents", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    await openAgents();
    await screen.findByText("No agents running");
  });
});

describe("Profiles", () => {
  it("edits the picked machine's profiles", async () => {
    const { d, remote } = seeded();
    start(d);
    const tabs = await openAgents();
    fireEvent.click(within(tabs).getByRole("tab", { name: "Profiles" }));
    const picker = screen.getByRole("combobox", { name: "Machine" }) as HTMLSelectElement;
    // mac-mini never connected: it has no store, so nothing to pick.
    expect([...picker.options].map((o) => o.textContent)).toEqual(["laptop", "build-01"]);
    expect(picker.selectedOptions[0]?.textContent).toBe("laptop");
    await screen.findByText("reviewer");

    const build = [...picker.options].find((o) => o.textContent === "build-01")!;
    fireEvent.change(picker, { target: { value: build.value } });
    const list = await screen.findByRole("complementary", { name: "Agent profiles" });
    await within(list).findByText("gpu-bench");
    expect(within(list).queryByText("reviewer")).toBeNull();
    expect(remote.callsOf("listAgentProfiles").length).toBeGreaterThan(0);
  });

  it("says when the picked machine is not connected", async () => {
    const { d } = seeded();
    const off = new FakeDaemon({ hostname: "old-box" });
    const m = d.addMachine({ name: "old-box", target: { case: "ssh", value: { host: "old-box" } } }, off);
    d.connectMachine(m.id);
    start(d);
    const tabs = await openAgents();
    fireEvent.click(within(tabs).getByRole("tab", { name: "Profiles" }));
    const picker = screen.getByRole("combobox", { name: "Machine" }) as HTMLSelectElement;
    await waitFor(() => expect([...picker.options].some((o) => o.textContent === "old-box")).toBe(true));
    d.disconnectMachine(m.id);
    await waitFor(() => expect([...picker.options].some((o) => o.textContent === "old-box (not connected)")).toBe(true));
    fireEvent.change(picker, { target: { value: m.id } });
    await screen.findByText("old-box is not connected");
    expect(screen.queryByRole("complementary", { name: "Agent profiles" })).toBeNull();
  });
});

describe("Providers", () => {
  it("lists each connected machine's agent CLIs with version or why not installed", async () => {
    const { d } = seeded();
    start(d);
    const tabs = await openAgents();
    fireEvent.click(within(tabs).getByRole("tab", { name: "Providers" }));

    const laptop = await screen.findByRole("region", { name: "laptop" });
    const claude = (await within(laptop).findByText("Claude Code")).closest("li")!;
    expect(claude.textContent).toContain("installed");
    expect(claude.textContent).toContain("2.1.4");
    const gemini = within(laptop).getByText("Gemini CLI").closest("li")!;
    expect(gemini.textContent).toContain("not installed");
    expect(gemini.textContent).toContain("“gemini” not found on PATH");

    const build = await screen.findByRole("region", { name: "build-01" });
    const codex = (await within(build).findByText("Codex")).closest("li")!;
    expect(codex.textContent).toContain("version unknown");
    // Nothing to install from here, and a never-connected machine has no section.
    expect(within(main()).queryByRole("button", { name: /install/i })).toBeNull();
    expect(screen.queryByRole("region", { name: "mac-mini" })).toBeNull();
  });

  it("shows the daemon's error when it cannot list agent CLIs", async () => {
    const d = new FakeDaemon({ hostname: "laptop", unimplemented: ["listAgentKinds"] });
    start(d);
    const tabs = await openAgents();
    fireEvent.click(within(tabs).getByRole("tab", { name: "Providers" }));
    const laptop = await screen.findByRole("region", { name: "laptop" });
    expect((await within(laptop).findByRole("alert")).textContent).toMatch(/not available yet/i);
  });
});

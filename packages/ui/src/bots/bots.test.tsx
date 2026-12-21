import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { AgentSchema, AgentStatus, ChatRole } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, openFromSidebar, sidebar } from "../test/nav.js";

vi.mock("../editor/CodeEditor.js", () => ({ default: () => <textarea aria-label="YAML editor" /> }));

/**
 * laptop with templates helper (running as a bot, waiting for input), docs and branchy (makes its own worktree),
 * plus a worktree run of docs (not a bot); build-01 with gpu-bench running as a bot.
 */
function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" }]);
  d.addProject({ path: "/home/dev/src/aven" });
  const wt = [...d.worktrees.values()][0]!;
  d.addProfile({ name: "helper", kind: "claude-code", description: "Answers questions about the fleet" });
  d.addProfile({ name: "docs", kind: "claude-code", description: "Keeps the docs current" });
  d.addProfile({ name: "branchy", kind: "claude-code", newWorktree: true });
  const now = Date.now();
  const helper = d.addAgent(
    {
      worktreeId: "", instant: true, cwd: "/home/dev", kind: "claude-code", profile: "helper", status: AgentStatus.NEEDS_INPUT,
      lastMessage: "Two **machines** are low on disk. Clean up build-01?", startedAtUnixMs: BigInt(now - 60_000), updatedAtUnixMs: BigInt(now),
    },
    "helper here\r\n",
  );
  d.addAgent({ worktreeId: wt.id, kind: "claude-code", profile: "docs", status: AgentStatus.WORKING });
  // An ended bot is not listed.
  d.addAgent({ worktreeId: "", instant: true, kind: "claude-code", profile: "docs", status: AgentStatus.DONE });

  const remote = new FakeDaemon({ hostname: "build-01" });
  remote.setKinds([{ id: "codex", displayName: "Codex", command: "codex", installed: true, version: "" }]);
  remote.addProfile({ name: "gpu-bench", kind: "codex" });
  remote.addProfile({ name: "janitor", kind: "codex" });
  const gpu = remote.addAgent({ worktreeId: "", instant: true, kind: "codex", profile: "gpu-bench", status: AgentStatus.WORKING }, "benching\r\n");
  const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
  d.connectMachine(m.id);
  return { d, remote, helper, gpu, machine: m };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

const botRows = () => within(sidebar()).queryByRole("list", { name: "Running agents" });
const cards = () => [...main().querySelectorAll<HTMLElement>(".bot-card")];
const newMenu = () => screen.getByRole("menu", { name: "New agent" });

async function openAgentsPage() {
  await within(sidebar()).findByRole("button", { name: /^Home/ });
  await openFromSidebar("Agents");
  await within(main()).findByRole("heading", { level: 1, name: "Agents" });
}

beforeEach(() => localStorage.clear());

describe("Agents: running bots", () => {
  it("lists every machine's running bots under the sidebar's Agents and as cards, waiting first; not worktree runs or ended ones", async () => {
    const { d } = seeded();
    start(d);
    await waitFor(() => expect(botRows()).toBeTruthy());
    await waitFor(() => expect(within(botRows()!).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["helper: needs input", "gpu-bench on build-01: working"]));
    expect(within(botRows()!).getByRole("button", { name: /^helper/ }).querySelector(".bot-machine")).toBeNull();

    await openAgentsPage();
    // Two machines: grouped, each with its label.
    const groups = within(main()).getAllByRole("region");
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual(["Agents on laptop", "Agents on build-01"]);
    expect(cards().map((c) => c.querySelector(".bot-card-name")?.textContent)).toEqual(["helper", "gpu-bench"]);
    const helper = cards()[0]!;
    expect(helper.className).toContain("waiting");
    // The last reply, as one line of text.
    expect(helper.querySelector(".bot-card-last")?.textContent).toBe("Two machines are low on disk. Clean up build-01?");
    expect(cards()[1]!.querySelector(".bot-card-last")?.textContent).toBe("No reply yet.");
  });

  it("opens a bot in the main area from its row, its terminal there and not in the instant window", async () => {
    const { d, helper } = seeded();
    start(d);
    await waitFor(() => expect(botRows()).toBeTruthy());
    fireEvent.click(within(botRows()!).getByRole("button", { name: /^helper/ }));
    await within(main()).findByRole("heading", { level: 1, name: "helper" });
    expect(within(botRows()!).getByRole("button", { name: /^helper/ }).getAttribute("aria-current")).toBe("page");
    // The row is the current page, not the Agents row above it.
    expect(within(sidebar()).getByRole("button", { name: "Agents" }).getAttribute("aria-current")).toBeNull();
    await waitFor(() => expect(document.querySelector(`.bot-view .terminal-pane[data-session="${helper.sessionId}"]`)).toBeTruthy());
    expect(document.querySelector(`.instant-window .terminal-pane[data-session="${helper.sessionId}"]`)).toBeNull();
    // Back to the list.
    fireEvent.click(within(main()).getByRole("button", { name: "All agents" }));
    await within(main()).findByRole("heading", { level: 1, name: "Agents" });
  });

  it("shows a bot as a chat by default, with Terminal and back", async () => {
    const { d, helper } = seeded();
    d.setChat(helper.id, { messages: [{ index: 0, role: ChatRole.ASSISTANT, text: "Disk is at 91% on build-01." }] });
    start(d);
    await waitFor(() => expect(botRows()).toBeTruthy());
    fireEvent.click(within(botRows()!).getByRole("button", { name: /^helper/ }));
    const chat = await within(main()).findByRole("region", { name: "Chat with helper" });
    await within(chat).findByText("Disk is at 91% on build-01.");
    // One toggle: in the chat it offers the terminal.
    expect(within(main()).queryByRole("button", { name: "Show helper as a chat" })).toBeNull();
    const pane = () => document.querySelector<HTMLElement>(`.bot-view .terminal-pane[data-session="${helper.sessionId}"]`)!;
    await waitFor(() => expect(pane()).toBeTruthy());

    fireEvent.click(within(main()).getByRole("button", { name: "Show helper as a terminal" }));
    await waitFor(() => expect(chat.hidden).toBe(true));
    fireEvent.click(within(main()).getByRole("button", { name: "Show helper as a chat" }));
    await waitFor(() => expect(chat.hidden).toBe(false));
  });

  it("New lists every template of the machine; a running one opens its bot, another starts machine-wide once", async () => {
    const { d, helper } = seeded();
    start(d);
    await openAgentsPage();
    fireEvent.click(within(main()).getByRole("button", { name: "New" }));
    const menu = newMenu();
    // Above everything: in a portal on the body, not inside the page.
    expect(main().contains(menu)).toBe(false);
    // The machine: this computer at first.
    expect(within(menu).getByRole("menuitemradio", { name: /laptop \(this computer\)/ }).getAttribute("aria-checked")).toBe("true");
    await waitFor(() => expect(menu.querySelectorAll(".bots-template")).toHaveLength(3));
    const item = (name: string) => within(menu).getByRole("menuitem", { name: new RegExp(`^${name}`) });
    expect(item("branchy")).toHaveProperty("disabled", true);
    expect(item("branchy").textContent).toContain("Worktree only");
    expect(item("helper").textContent).toContain("Running · Open");
    expect(item("docs").textContent).not.toContain("Running");

    // Running: opens the bot it has; nothing starts.
    fireEvent.click(item("helper"));
    await within(main()).findByRole("heading", { level: 1, name: "helper" });
    expect(d.callsOf("startAgent")).toHaveLength(0);
    expect(screen.queryByRole("menu", { name: "New agent" })).toBeNull();

    // Not running: starts machine-wide and opens it.
    fireEvent.click(within(main()).getByRole("button", { name: "All agents" }));
    fireEvent.click(await within(main()).findByRole("button", { name: "New" }));
    await waitFor(() => expect(newMenu().querySelectorAll(".bots-template")).toHaveLength(3));
    fireEvent.click(within(newMenu()).getByRole("menuitem", { name: /^docs/ }));
    await waitFor(() => expect(d.callsOf("startAgent")).toEqual([expect.objectContaining({ profile: "docs", instant: true, cwd: "" })]));
    await within(main()).findByRole("heading", { level: 1, name: "docs" });
    const docs = [...d.agents.values()].find((a) => a.profile === "docs" && a.instant && a.status !== AgentStatus.DONE)!;
    await waitFor(() => expect(document.querySelector(`.bot-view .terminal-pane[data-session="${docs.sessionId}"]`)).toBeTruthy());
    expect(helper.id).not.toBe(docs.id);
    await waitFor(() => expect(within(botRows()!).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toContain("docs: starting"));
  });

  it("starts a remote template from New on the machine picked there, and remembers that machine", async () => {
    const { d, remote } = seeded();
    start(d);
    await openAgentsPage();
    fireEvent.click(within(main()).getByRole("button", { name: "New" }));
    fireEvent.click(within(newMenu()).getByRole("menuitemradio", { name: "build-01" }));
    await within(newMenu()).findByText("Templates on build-01");
    await waitFor(() => expect(newMenu().querySelectorAll(".bots-template")).toHaveLength(2));
    expect(within(newMenu()).getByRole("menuitem", { name: /^gpu-bench/ }).textContent).toContain("Running · Open");
    fireEvent.click(within(newMenu()).getByRole("menuitem", { name: /^janitor/ }));
    await waitFor(() => expect(remote.callsOf("startAgent")).toEqual([expect.objectContaining({ profile: "janitor", instant: true })]));
    expect(d.callsOf("startAgent")).toHaveLength(0);
    await within(main()).findByRole("heading", { level: 1, name: "janitorbuild-01" });

    fireEvent.click(within(main()).getByRole("button", { name: "All agents" }));
    fireEvent.click(await within(main()).findByRole("button", { name: "New" }));
    expect(within(newMenu()).getByRole("menuitemradio", { name: "build-01" }).getAttribute("aria-checked")).toBe("true");
  });

  it("says why when the daemon refuses a second bot of a template", async () => {
    const { d } = seeded();
    start(d);
    await openAgentsPage();
    fireEvent.click(within(main()).getByRole("button", { name: "New" }));
    await waitFor(() => expect(newMenu().querySelectorAll(".bots-template")).toHaveLength(3));
    // Another client started docs a moment ago; this one has not heard yet (no event).
    d.agents.set("agt_other", create(AgentSchema, { id: "agt_other", kind: "claude-code", instant: true, profile: "docs", status: AgentStatus.WORKING }));
    fireEvent.click(within(newMenu()).getByRole("menuitem", { name: /^docs/ }));
    expect((await within(newMenu()).findByRole("alert")).textContent).toMatch(/^Could not start docs: template docs already runs on this machine/);
  });

  it("stops a bot from its sidebar row menu and from its view; it leaves the list", async () => {
    const { d, remote, helper, gpu } = seeded();
    start(d);
    await waitFor(() => expect(botRows()).toBeTruthy());
    const row = within(botRows()!).getByRole("button", { name: /^gpu-bench/ });
    fireEvent.contextMenu(row);
    fireEvent.click(within(screen.getByRole("menu", { name: "Agent gpu-bench" })).getByRole("menuitem", { name: "Stop" }));
    await waitFor(() => expect(remote.agents.get(gpu.id)?.status).toBe(AgentStatus.DONE));
    await waitFor(() => expect(within(botRows()!).queryByRole("button", { name: /^gpu-bench/ })).toBeNull());

    fireEvent.click(within(botRows()!).getByRole("button", { name: /^helper/ }));
    fireEvent.click(await within(main()).findByRole("button", { name: "Stop" }));
    await waitFor(() => expect(d.agents.get(helper.id)?.status).toBe(AgentStatus.DONE));
    // The view stays, with Restart and Resume; the list drops it.
    expect(await within(main()).findByRole("button", { name: "Resume conversation of helper" })).toBeTruthy();
    await waitFor(() => expect(botRows()).toBeNull());
    act(() => void 0);
  });

  it("starts with nothing running: says what an agent is and offers New", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    start(d);
    await openAgentsPage();
    expect(await within(main()).findByRole("heading", { name: "No agents running" })).toBeTruthy();
    expect(botRows()).toBeNull();
    fireEvent.click(within(main()).getByRole("button", { name: "Edit templates" }));
    expect(await within(main()).findByRole("tab", { name: "Settings", selected: true })).toBeTruthy();
    expect(await screen.findByRole("complementary", { name: "Templates" })).toBeTruthy();
  });
});

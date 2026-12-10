import { describe, expect, it } from "vitest";
import { create } from "@bufbuild/protobuf";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, AssistantActionSchema } from "@aven/protocol";
import { App } from "./App.js";
import { actionParams } from "./assistant/model.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, openPage, sidebar } from "./test/nav.js";

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.335" },
    { id: "shell", displayName: "Shell command", command: "", installed: true },
  ]);
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  // Crashed, with a known Claude Code session id.
  const crashed = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.ERROR, statusDetail: "exited with code 1", cliSessionId: "sess-1" });
  d.exitSession(crashed.sessionId, 1);
  return { d, wt, crashed };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

async function openWorktree() {
  fireEvent.click(await within(sidebar()).findByText("fix-login"));
  return screen.findByRole("tablist", { name: "Terminals" });
}

const banner = () => main().querySelector<HTMLElement>(".agent-banner");
const ctrlK = () => fireEvent.keyDown(document.body, { key: "k", code: "KeyK", ctrlKey: true });

describe("Restart and resume an agent", () => {
  it("offers both on an ended agent's tab; Resume replaces the ended tab with the new session", async () => {
    const { d, crashed } = seeded();
    start(d);
    const tabs = await openWorktree();
    const b = within(banner()!);
    expect(b.getByText("exited with code 1")).toBeTruthy();
    expect(b.getByRole("button", { name: "Restart" }).getAttribute("aria-description")).toMatch(/same profile, arguments and permission mode/);
    expect(b.getByRole("button", { name: "Resume conversation" }).title).toBe("Continue its conversation where it stopped");

    fireEvent.click(b.getByRole("button", { name: "Resume conversation" }));
    await waitFor(() => expect(d.callsOf("restartAgent")).toEqual([expect.objectContaining({ agentId: crashed.id, resume: true })]));
    // One tab for the agent, its new session, in front and starting.
    await waitFor(() => expect(within(tabs).getAllByRole("tab")).toHaveLength(1));
    const tab = within(tabs).getByRole("tab");
    expect(tab.getAttribute("aria-selected")).toBe("true");
    expect(tab.textContent).toMatch(/Starting/i);
    expect(tab.textContent).not.toMatch(/exited/);
    // Running again: no restart buttons.
    expect(banner()?.querySelector(".restart-actions") ?? null).toBeNull();
  });

  it("shows only Restart for a kind that cannot resume, and says when Claude Code has no session id", async () => {
    const { d, wt } = seeded();
    const sh = d.addAgent({ worktreeId: wt.id, kind: "shell", status: AgentStatus.DONE, argv: ["make", "test"] });
    d.exitSession(sh.sessionId, 0);
    const noId = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.DONE });
    d.exitSession(noId.sessionId, 0);
    start(d);
    const tabs = await openWorktree();
    fireEvent.click(within(tabs).getByRole("tab", { name: /Shell command/ }));
    await waitFor(() => expect(within(banner()!).getByRole("button", { name: "Restart" })).toBeTruthy());
    expect(within(banner()!).queryByRole("button", { name: "Resume conversation" })).toBeNull();

    const claudeTabs = within(tabs).getAllByRole("tab", { name: /Claude Code/ });
    fireEvent.click(claudeTabs.at(-1)!);
    await waitFor(() => expect(within(banner()!).getByRole("button", { name: "Resume conversation" }).title).toMatch(/latest conversation in its folder: Aven has no session id/));
  });

  it("puts Restart and Resume conversation on an ended agent's row in Runs", async () => {
    const { d, wt, crashed } = seeded();
    d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING });
    start(d);
    await within(sidebar()).findByRole("button", { name: /^Home/ });
    openPage("Agents");
    const restart = await within(main()).findByRole("button", { name: /^Restart Claude Code/ });
    // Only the ended agent has them.
    expect(within(main()).getAllByRole("button", { name: /^Restart / })).toHaveLength(1);
    expect(within(main()).getByRole("button", { name: /^Resume conversation of Claude Code/ })).toBeTruthy();
    fireEvent.click(restart);
    await waitFor(() => expect(d.callsOf("restartAgent")).toEqual([expect.objectContaining({ agentId: crashed.id, resume: false })]));
    // It opens the agent's new session in its worktree.
    await screen.findByRole("tablist", { name: "Terminals" });
  });

  it("offers Resume in Needs you for agents a daemon restart ended, and in Home's Agents table", async () => {
    const { d, wt } = seeded();
    const ended = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.ERROR, statusDetail: "ended by restart", endedByRestart: true, prompt: "fix the login" });
    start(d);
    const needs = await within(main()).findByRole("region", { name: /^Needs you/ });
    const item = (await within(needs).findByText("Claude Code ended by restart")).closest("li")!;
    expect(item.textContent).toContain("“fix the login”");
    const actions = within(item).getAllByRole("button").slice(1);
    // Resume first: the conversation is what was lost.
    expect(actions.map((b) => (b.getAttribute("aria-label") ?? b.textContent)!.split(" ")[0])).toEqual(["Resume", "Restart"]);
    // The crashed agent (not ended by a restart) is not in Needs you.
    expect(within(needs).queryAllByText(/ended by restart/)).toHaveLength(1);
    // Its session row in the table has them too.
    const sessions = within(main()).getByRole("region", { name: "Agents" });
    expect(within(sessions).getAllByRole("button", { name: /^Resume conversation of Claude Code/ }).length).toBeGreaterThan(0);

    fireEvent.click(actions[0]!);
    await waitFor(() => expect(d.callsOf("restartAgent")).toEqual([expect.objectContaining({ agentId: ended.id, resume: true })]));
    await waitFor(() => expect(d.agents.get(ended.id)?.endedByRestart).toBe(false));
  });

  it("lists an agent ended by restart in Home's Agents table when its session went with the old daemon", async () => {
    const { d, wt } = seeded();
    const ended = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.ERROR, statusDetail: "ended by restart", endedByRestart: true, resumable: true, cliSessionId: "c1" });
    // A new daemon has no record of the old one's sessions.
    d.sessions.delete(ended.sessionId);
    start(d);
    const sessions = await within(main()).findByRole("region", { name: "Agents" });
    const endedRow = () => within(sessions).queryAllByRole("row").find((r) => r.querySelector(".session-state")?.textContent === "ended by restart");
    await waitFor(() => expect(endedRow()).toBeTruthy());
    const row = endedRow()!;
    expect(row.getAttribute("aria-label")).toMatch(/^Claude Code · /);
    // Nothing to end or clear, and Clear exited leaves it alone.
    expect(within(row).queryByRole("button", { name: /^(End|Clear) / })).toBeNull();
    expect(within(row).getByRole("button", { name: /^Open / })).toBeTruthy();
    fireEvent.click(within(row).getByRole("button", { name: /^Resume conversation of Claude Code/ }));
    await waitFor(() => expect(d.callsOf("restartAgent")).toEqual([expect.objectContaining({ agentId: ended.id, resume: true })]));
    // Resumed, its new session's row takes its place.
    await waitFor(() => expect(endedRow()).toBeUndefined());
    expect(d.callsOf("killSession")).toEqual([]);
  });

  it("keeps Needs you's Resume and Restart in the cards' roving tab order", async () => {
    const { d, wt } = seeded();
    d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.NEEDS_INPUT, statusDetail: "approve a command" });
    d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.ERROR, statusDetail: "ended by restart", endedByRestart: true, prompt: "fix the login" });
    start(d);
    const needs = await within(main()).findByRole("region", { name: /^Needs you/ });
    const ended = (await within(needs).findByText("Claude Code ended by restart")).closest("li")!;
    const input = within(needs).getByText("Claude Code needs input").closest("li")!;
    const [inputMain] = within(input).getAllByRole("button");
    const [endedMain, resume, restart] = within(ended).getAllByRole("button");
    const tabbable = () => [...needs.querySelectorAll<HTMLElement>("button")].filter((b) => b.tabIndex === 0);

    // One card in the Tab order: the first one's own button.
    expect(tabbable()).toEqual([inputMain]);
    // ArrowDown lands on the next card's main button; its Resume and Restart join the Tab order.
    inputMain!.focus();
    fireEvent.keyDown(inputMain!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(endedMain);
    expect(tabbable()).toEqual([endedMain, resume, restart]);
    // From an action, the arrows still move between cards.
    restart!.focus();
    fireEvent.keyDown(restart!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(inputMain);
    expect(tabbable()).toEqual([inputMain]);
    fireEvent.keyDown(inputMain!, { key: "End" });
    expect(document.activeElement).toBe(endedMain);
  });

  it("lists Restart and Resume conversation in the palette for ended agents", async () => {
    const { d, crashed } = seeded();
    start(d);
    await within(sidebar()).findByText("fix-login");
    ctrlK();
    const palette = screen.getByRole("dialog", { name: "Command palette" });
    fireEvent.change(within(palette).getByRole("combobox", { name: "Search Aven" }), { target: { value: "resume" } });
    const option = await waitFor(() => within(palette).getAllByRole("option").find((o) => o.textContent?.startsWith("Resume conversation: Claude Code"))!);
    fireEvent.click(option);
    await waitFor(() => expect(d.callsOf("restartAgent")).toEqual([expect.objectContaining({ agentId: crashed.id, resume: true })]));
  });

  it("shows a refused restart as a toast", async () => {
    const { d, crashed } = seeded();
    start(d);
    await within(sidebar()).findByRole("button", { name: /^Home/ });
    openPage("Agents");
    const restart = await within(main()).findByRole("button", { name: /^Restart Claude Code/ });
    // Another window restarted it meanwhile; this one has not heard yet.
    d.agents.set(crashed.id, { ...d.agents.get(crashed.id)!, status: AgentStatus.WORKING });
    fireEvent.click(restart);
    expect(await screen.findByText(/Could not restart the agent: .*still running/)).toBeTruthy();
  });

  it("names restart_agent's parameters on an Ask Aven card", () => {
    const card = (paramsJson: string) => actionParams(create(AssistantActionSchema, { tool: "restart_agent", paramsJson }));
    expect(card('{"agent_id":"agt_3","agent":"claude-code on fix-login","resume":true}')).toEqual([
      { label: "Agent", value: "claude-code on fix-login", id: "agt_3" },
      { label: "Conversation", value: "resume where it stopped" },
    ]);
    expect(card('{"agent_id":"agt_4","agent":"shell","resume":false}')[1]!.value).toBe("start a new one");
  });
});

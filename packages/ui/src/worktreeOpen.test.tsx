import { describe, expect, it } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { AgentSchema, AgentStatus, SessionSchema, SessionState } from "@aven/protocol";
import { App } from "./App.js";
import { hideTab, hiddenTabs, mainAgentSession } from "./hiddenTabs.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar } from "./test/nav.js";

function seeded() {
  const d = new FakeDaemon();
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" },
    { id: "codex", displayName: "Codex", command: "codex", installed: true, version: "0.9.0" },
  ]);
  const p = d.addProject({ path: "/src/aven" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  return { d, wt };
}

async function openWorktree(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  fireEvent.click(await within(sidebar()).findByText("fix-login"));
  await waitFor(() => expect(main().querySelector(".worktree-view, [data-group]")).toBeTruthy());
}

/** The session ids with a tab, and the one in front of the focused group. */
const tabIds = () => [...document.querySelectorAll<HTMLElement>('[data-tab^="s:"]')].map((t) => t.dataset.tab!.slice(2));
const selected = () => document.querySelector<HTMLElement>('[data-tab^="s:"] [role="tab"][aria-selected="true"]')?.closest<HTMLElement>("[data-tab]")?.dataset.tab!.slice(2);

describe("mainAgentSession", () => {
  const ses = (id: string, agentId: string, at: number, state = SessionState.RUNNING) => create(SessionSchema, { id, agentId, state, createdAtUnixMs: BigInt(at) });
  const agents = (list: [string, AgentStatus][]) => new Map(list.map(([id, status]) => [id, create(AgentSchema, { id, status })]));
  it("prefers needs input, then running, then the newest idle; never a shell or an ended session", () => {
    const a = agents([["a1", AgentStatus.IDLE], ["a2", AgentStatus.IDLE], ["a3", AgentStatus.WORKING], ["a4", AgentStatus.NEEDS_INPUT], ["a5", AgentStatus.DONE]]);
    const shell = ses("shell", "", 9);
    const idleOld = ses("s1", "a1", 1);
    const idleNew = ses("s2", "a2", 2);
    const working = ses("s3", "a3", 3);
    const asking = ses("s4", "a4", 4);
    const done = ses("s5", "a5", 5);
    expect(mainAgentSession([shell, idleOld, idleNew, working, asking, done], a)?.id).toBe("s4");
    expect(mainAgentSession([shell, idleOld, idleNew, working, done], a)?.id).toBe("s3");
    expect(mainAgentSession([shell, idleOld, idleNew], a)?.id).toBe("s2");
    expect(mainAgentSession([shell, ses("s4", "a4", 4, SessionState.EXITED), done], a)).toBeUndefined();
  });
});

describe("Opening a worktree with an empty main area", () => {
  it("shows its main agent, the one that needs input, and leaves the other hidden ones hidden", async () => {
    const { d, wt } = seeded();
    const working = d.addAgent({ worktreeId: wt.id, kind: "codex", status: AgentStatus.WORKING });
    // A worker started by orchestration in this worktree counts like any agent.
    const coord = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.IDLE });
    const asking = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.NEEDS_INPUT, parentAgentId: coord.id });
    for (const a of [working, coord, asking]) hideTab(a.sessionId);
    await openWorktree(d);
    await waitFor(() => expect(tabIds()).toEqual([asking.sessionId]));
    expect(selected()).toBe(asking.sessionId);
    expect(hiddenTabs().has(asking.sessionId)).toBe(false);
    expect(hiddenTabs().has(working.sessionId) && hiddenTabs().has(coord.sessionId)).toBe(true);
    expect(screen.getByRole("button", { name: "2 hidden tabs" })).toBeTruthy();
    expect(d.callsOf("startAgent")).toEqual([]);
  });

  it("takes a running agent when none needs input", async () => {
    const { d, wt } = seeded();
    const idle = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.IDLE });
    const working = d.addAgent({ worktreeId: wt.id, kind: "codex", status: AgentStatus.WORKING });
    hideTab(idle.sessionId);
    hideTab(working.sessionId);
    await openWorktree(d);
    await waitFor(() => expect(tabIds()).toEqual([working.sessionId]));
  });

  it("leaves a worktree with tabs alone: a hidden agent stays hidden", async () => {
    const { d, wt } = seeded();
    const shell = d.addSession({ worktreeId: wt.id, title: "zsh" });
    // Running, not waiting: an agent that needs input is opened on by the sidebar anyway (waitingTab).
    const working = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING });
    hideTab(working.sessionId);
    await openWorktree(d);
    await waitFor(() => expect(tabIds()).toEqual([shell.id]));
    expect(hiddenTabs().has(working.sessionId)).toBe(true);
  });

  it("shows the empty state with no live agent: nothing started, hidden shells stay in N hidden", async () => {
    const { d, wt } = seeded();
    await openWorktree(d);
    expect(await within(main()).findByText(/No terminals here/)).toBeTruthy();
    cleanup();

    const shell = d.addSession({ worktreeId: wt.id, title: "zsh" });
    const ended = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.DONE });
    d.exitSession(ended.sessionId, 0);
    hideTab(shell.id);
    hideTab(ended.sessionId);
    await openWorktree(d);
    expect(await within(main()).findByText(/2 hidden in this window/)).toBeTruthy();
    expect(tabIds()).toEqual([]);
    expect(hiddenTabs().has(shell.id)).toBe(true);
    expect(d.callsOf("startAgent")).toEqual([]);
  });

  it("only on opening: hiding the last tab while here leaves the area empty, until the worktree is opened again", async () => {
    const { d, wt } = seeded();
    const agent = d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING });
    await openWorktree(d);
    await waitFor(() => expect(tabIds()).toEqual([agent.sessionId]));
    const tabs = screen.getByRole("tablist", { name: "Terminals" });
    fireEvent.click(within(tabs).getByRole("button", { name: "Close Claude Code" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Keep running in background" }));
    await waitFor(() => expect(tabIds()).toEqual([]));
    expect(within(main()).getByText(/1 hidden in this window/)).toBeTruthy();
    // A status change while here does not bring it back either.
    act(() => d.setAgentStatus(agent.id, AgentStatus.NEEDS_INPUT));
    expect(tabIds()).toEqual([]);

    // Away and back: opened again, it shows.
    fireEvent.click(within(sidebar()).getByRole("button", { name: /^Home/ }));
    fireEvent.click(await within(sidebar()).findByText("fix-login"));
    await waitFor(() => expect(tabIds()).toEqual([agent.sessionId]));
  });

  it("gives a session opened elsewhere (another device, the CLI) a tab while the worktree is open", async () => {
    const { d, wt } = seeded();
    await openWorktree(d);
    await within(main()).findByText(/No terminals here/);
    let s!: ReturnType<FakeDaemon["addSession"]>;
    act(() => {
      s = d.addSession({ worktreeId: wt.id, title: "zsh" });
    });
    await waitFor(() => expect(tabIds()).toEqual([s.id]));
  });
});

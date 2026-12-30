import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { main, sidebar } from "./test/nav.js";

async function open(kind = "claude-code") {
  const d = new FakeDaemon();
  d.setKinds([
    { id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.0" },
    { id: "shell", displayName: "Shell command", command: "", installed: true },
  ]);
  const kbp = d.addProject({ path: "/src/KBP" });
  const kbpMain = d.addWorktree({ projectId: kbp.id, path: "/src/KBP", branch: "main", isMain: true });
  const coord = d.addAgent({ worktreeId: kbpMain.id, kind: "claude-code", status: AgentStatus.WORKING, title: "Coordinate CI" });
  const p = d.addProject({ path: "/src/xora" });
  const wt = d.addWorktree({ projectId: p.id, path: "/w/ci-slow", branch: "ci-slow" });
  const worker = d.addAgent({ worktreeId: wt.id, kind, status: AgentStatus.IDLE, title: "CI proposals" });
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
  fireEvent.click(await within(sidebar()).findByText("ci-slow"));
  await screen.findByRole("tab", { name: /CI proposals/ });
  return { d, wt, coord, worker };
}
const settle = () => act(() => new Promise<void>((r) => setTimeout(r, 30)));
const strip = () => within(screen.getByRole("tablist", { name: "Terminals" }));
const tabNames = () => strip().queryAllByRole("tab").map((t) => t.textContent);
const banner = () => main().querySelector<HTMLElement>(".agent-banner");

describe("An agent another agent stopped", () => {
  it("keeps its tab, says who stopped it, and resumes from there", async () => {
    const { d, coord, worker } = await open();
    act(() => d.stopAgentBy(worker.id, coord.id));
    await waitFor(() => expect(banner()?.textContent).toMatch(/^Stopped by Claude Code in KBP · main · .+Its conversation is saved\./));
    await settle();
    expect(tabNames()).toEqual(["CI proposals, donestopped"]);
    expect(within(banner()!).getAllByRole("button").map((b) => b.textContent)).toEqual(["Resume conversation", "Restart", "Close tab"]);

    fireEvent.click(within(banner()!).getByRole("button", { name: "Resume conversation" }));
    await waitFor(() => expect(d.callsOf("restartAgent")).toEqual([expect.objectContaining({ agentId: worker.id, resume: true })]));
    await waitFor(() => expect(banner()).toBeNull());
    expect(strip().queryAllByRole("tab")).toHaveLength(1);
  });

  it("closes from the banner", async () => {
    const { d, coord, worker } = await open();
    act(() => d.stopAgentBy(worker.id, coord.id));
    fireEvent.click(await within(main()).findByRole("button", { name: "Close tab" }));
    await waitFor(() => expect(strip().queryByRole("tab")).toBeNull());
    expect(d.callsOf("killSession")).toEqual([expect.objectContaining({ sessionId: worker.sessionId, forget: true })]);
  });

  it("stays in front when a new worker starts in the worktree", async () => {
    const { d, wt, coord, worker } = await open();
    act(() => d.stopAgentBy(worker.id, coord.id));
    await waitFor(() => expect(banner()).toBeTruthy());
    act(() => void d.addAgent({ worktreeId: wt.id, kind: "claude-code", status: AgentStatus.WORKING, title: "Cross-check", parentAgentId: coord.id }));
    await waitFor(() => expect(strip().queryAllByRole("tab")).toHaveLength(2));
    await settle();
    expect(strip().getByRole("tab", { name: /CI proposals/ }).getAttribute("aria-selected")).toBe("true");
    expect(banner()!.textContent).toContain("Stopped by");
  });

  it("promises no conversation for a kind that cannot resume, and names a stopper that is gone", async () => {
    const { d, worker } = await open("shell");
    act(() => d.stopAgentBy(worker.id, "agt_gone"));
    await waitFor(() => expect(banner()?.textContent).toMatch(/^Stopped by another agent · /));
    expect(banner()!.textContent).not.toContain("conversation");
    expect(within(banner()!).getAllByRole("button").map((b) => b.textContent)).toEqual(["Restart", "Close tab"]);
  });

  it("closes the tab when the user stops the agent", async () => {
    const { d, worker } = await open();
    fireEvent.click(within(main()).getByRole("button", { name: "Close CI proposals" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Stop it" }));
    await waitFor(() => expect(d.callsOf("stopAgent")).toEqual([expect.objectContaining({ agentId: worker.id })]));
    await waitFor(() => expect(strip().queryByRole("tab")).toBeNull());
  });
});

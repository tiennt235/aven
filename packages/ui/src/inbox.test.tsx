import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, ChecksState, TransferState } from "@aven/protocol";
import { App } from "./App.js";
import { FakeDaemon, fakeConnection } from "./test/fakeDaemon.js";
import { sidebar } from "./test/nav.js";

afterEach(() => localStorage.clear());

function seeded() {
  const d = new FakeDaemon({ hostname: "laptop" });
  d.setKinds([{ id: "claude-code", displayName: "Claude Code", command: "claude", installed: true, version: "2.1.4" }]);
  const p = d.addProject({ path: "/home/dev/src/aven" });
  const login = d.addWorktree({ projectId: p.id, path: "/w/fix-login", branch: "fix-login" });
  const docs = d.addWorktree({ projectId: p.id, path: "/w/docs", branch: "docs" });
  const working = d.addAgent({ worktreeId: login.id, kind: "claude-code", status: AgentStatus.WORKING });
  // Already waiting when the window opens: not news.
  d.addAgent({ worktreeId: docs.id, kind: "claude-code", status: AgentStatus.NEEDS_INPUT });
  d.setPr(docs.id, { number: 7, title: "Docs", checksState: ChecksState.PENDING });
  return { d, login, docs, working };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

const bell = () => within(sidebar()).getByRole("button", { name: /^Notifications/ });
const panel = () => within(sidebar()).getByRole("dialog", { name: /^Notifications/ });
const notices = () => [...panel().querySelectorAll<HTMLButtonElement>(".notice")];

async function loaded() {
  await within(sidebar()).findByText("fix-login");
  // Let the PR listing land too: the sidebar shows its number.
  await within(sidebar()).findByText(/#7/);
}

describe("Notification inbox", () => {
  it("starts empty: what was already true on load is not news", async () => {
    const { d } = seeded();
    start(d);
    await loaded();
    expect(bell().getAttribute("aria-label")).toBe("Notifications");
    fireEvent.click(bell());
    await within(panel()).findByText("Nothing new");
  });

  it("counts new events, lists them newest first and opens the target", async () => {
    const { d, docs, working } = seeded();
    start(d);
    await loaded();
    act(() => d.setAgentStatus(working.id, AgentStatus.NEEDS_INPUT, "Allow Bash(pnpm test)?"));
    act(() => void d.setPr(docs.id, { number: 7, title: "Docs", checksState: ChecksState.FAILURE, checksFailed: 1, checksTotal: 3 }));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 2 unread"));

    fireEvent.click(bell());
    expect(notices().map((n) => n.querySelector(".notice-head")?.textContent)).toEqual(["#7 Docs (unread)", "Claude Code (unread)"]);
    expect(notices().map((n) => n.querySelector(".notice-verb")?.textContent)).toEqual(["Checks failing", "Needs input"]);
    expect(notices()[1]!.textContent).toContain("aven / fix-login");
    expect(notices()[1]!.textContent).toContain("Allow Bash(pnpm test)?");

    // Down from the bell enters the list; arrows wrap.
    bell().focus();
    fireEvent.keyDown(bell(), { key: "ArrowDown" });
    expect(document.activeElement).toBe(notices()[0]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(notices()[1]);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(notices()[0]);
    fireEvent.keyDown(document.activeElement!, { key: "End" });

    // Enter clicks the focused button: the agent's terminal in its worktree.
    fireEvent.click(document.activeElement!);
    expect(await screen.findByRole("heading", { name: "fix-login" })).toBeTruthy();
    expect(document.querySelector(`.terminal-pane[data-session="${working.sessionId}"]`)?.hasAttribute("hidden")).toBe(false);
    expect(within(sidebar()).queryByRole("dialog", { name: /^Notifications/ })).toBeNull();
    expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread");
  });

  it("shows one row per agent with its latest state and a count; a stop on purpose is quiet", async () => {
    const { d, working } = seeded();
    start(d);
    await loaded();
    const title = { title: "Fix the login redirect loop" };
    act(() => d.setAgentStatus(working.id, AgentStatus.IDLE, "Read the redirect code.", title));
    act(() => d.setAgentStatus(working.id, AgentStatus.WORKING, "", title));
    // A later turn: the fake stamps updatedAt by the millisecond.
    await new Promise((r) => setTimeout(r, 2));
    act(() => d.setAgentStatus(working.id, AgentStatus.IDLE, "Fixed the loop: the cookie path was wrong.", title));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    fireEvent.click(bell());
    const [row] = notices();
    expect(notices()).toHaveLength(1);
    expect(row!.querySelector(".notice-title")?.textContent).toBe("Fix the login redirect loop");
    expect(row!.querySelector(".notice-count")?.textContent).toBe("×2 notifications");
    expect(row!.querySelector(".notice-where")?.textContent).toBe("Finished · aven / fix-login");
    expect(row!.querySelector(".notice-detail")?.textContent).toBe("Fixed the loop: the cookie path was wrong.");
    fireEvent.click(bell());

    // Stopped on purpose: no "finished".
    act(() => d.setAgentStatus(working.id, AgentStatus.WORKING, "", title));
    act(() => d.setAgentStatus(working.id, AgentStatus.DONE, "stopped", { ...title, endedOnPurpose: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread");
  });

  it("drops an answered question, and a read row when the agent has news again", async () => {
    const { d, working } = seeded();
    start(d);
    await loaded();
    act(() => d.setAgentStatus(working.id, AgentStatus.NEEDS_INPUT, "Allow Bash: pnpm test"));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    // Answered in its terminal elsewhere: working again, the row and the badge go.
    act(() => d.setAgentStatus(working.id, AgentStatus.WORKING, ""));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications"));
    fireEvent.click(bell());
    await within(panel()).findByText("Nothing new");
    fireEvent.click(bell());

    act(() => d.setAgentStatus(working.id, AgentStatus.IDLE, "First turn."));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    fireEvent.click(bell());
    fireEvent.click(within(panel()).getByRole("button", { name: "Mark all read" }));
    fireEvent.click(bell());
    act(() => d.setAgentStatus(working.id, AgentStatus.WORKING, ""));
    act(() => d.setAgentStatus(working.id, AgentStatus.IDLE, "Second turn."));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    fireEvent.click(bell());
    expect(notices()).toHaveLength(1);
    expect(notices()[0]!.querySelector(".notice-detail")?.textContent).toBe("Second turn.");
    expect(notices()[0]!.querySelector(".notice-count")).toBeNull();
  });

  it("says nothing about an agent whose terminal the owner is watching", async () => {
    const { d, docs, working } = seeded();
    start(d);
    await loaded();
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    try {
      // Open the agent's terminal (from a first notice), then it finishes in front of the owner.
      act(() => d.setAgentStatus(working.id, AgentStatus.ERROR, "exit status 2"));
      await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread"));
      fireEvent.click(bell());
      fireEvent.click(notices()[0]!);
      expect(await screen.findByRole("heading", { name: "fix-login" })).toBeTruthy();
      await waitFor(() => expect(document.querySelector(`.terminal-pane[data-session="${working.sessionId}"]`)?.hasAttribute("hidden")).toBe(false));
      act(() => d.setAgentStatus(working.id, AgentStatus.WORKING, ""));
      act(() => d.setAgentStatus(working.id, AgentStatus.NEEDS_INPUT, "Allow Bash: ls"));
      act(() => d.setAgentStatus(working.id, AgentStatus.IDLE, "Done."));
      await new Promise((r) => setTimeout(r, 20));
      expect(bell().getAttribute("aria-label")).toBe("Notifications");

      // The window loses focus: notified as before.
      focused.mockReturnValue(false);
      act(() => void window.dispatchEvent(new Event("blur")));
      act(() => d.setAgentStatus(working.id, AgentStatus.WORKING, ""));
      act(() => d.setAgentStatus(working.id, AgentStatus.IDLE, "Done again."));
      await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread"));
      // Back to the window, the terminal still in front: the owner sees it, the row reads.
      focused.mockReturnValue(true);
      act(() => void window.dispatchEvent(new Event("focus")));
      await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications"));

      // An agent in another worktree is not watched.
      const other = d.addAgent({ worktreeId: docs.id, kind: "claude-code", status: AgentStatus.WORKING });
      await new Promise((r) => setTimeout(r, 20));
      act(() => d.setAgentStatus(other.id, AgentStatus.IDLE, "Docs done."));
      await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    } finally {
      focused.mockRestore();
    }
  });

  it("marks all read and remembers it in localStorage", async () => {
    const { d, working } = seeded();
    start(d);
    await loaded();
    act(() => d.setAgentStatus(working.id, AgentStatus.ERROR, "exit status 2"));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 1 unread"));
    fireEvent.click(bell());
    fireEvent.click(within(panel()).getByRole("button", { name: "Mark all read" }));
    expect(bell().getAttribute("aria-label")).toBe("Notifications");
    expect(notices()[0]!.classList.contains("unread")).toBe(false);
    expect(JSON.parse(localStorage.getItem("aven.notifications.read")!).readAt).toBeGreaterThan(0);
  });

  it("is in the collapsed rail too, and names the machine and copy route", async () => {
    const { d } = seeded();
    const remote = new FakeDaemon({ hostname: "build-01" });
    const rp = remote.addProject({ path: "/srv/api" });
    const rw = [...remote.worktrees.values()].find((w) => w.projectId === rp.id)!;
    const ra = remote.addAgent({ worktreeId: rw.id, kind: "claude-code", status: AgentStatus.WORKING });
    const m = d.addMachine({ name: "build-01", target: { case: "ssh", value: { host: "build-01" } } }, remote);
    d.connectMachine(m.id);
    start(d);
    await loaded();
    fireEvent.click(within(sidebar()).getByRole("button", { name: "Collapse sidebar" }));
    expect(sidebar().classList.contains("collapsed")).toBe(true);

    // The remote store loads after the host: wait until its agent is listed.
    await waitFor(() => expect(remote.callsOf("listAgents").length).toBeGreaterThan(0));
    await new Promise((r) => setTimeout(r, 20));
    act(() => remote.setAgentStatus(ra.id, AgentStatus.DONE));
    const t = d.startTransfer({ srcMachine: "", srcPath: "/home/dev/notes.md", dstMachine: m.id, dstPath: "/tmp/notes.md", overwrite: false });
    act(() => void d.updateTransfer(t.id, { state: TransferState.FAILED, error: "disk full" }));
    await waitFor(() => expect(bell().getAttribute("aria-label")).toBe("Notifications, 2 unread"));

    fireEvent.click(bell());
    const [copy, done] = notices();
    expect(copy!.textContent).toContain("Copy failed");
    expect(copy!.querySelector(".notice-title")?.textContent).toBe("notes.md");
    expect(copy!.textContent).toContain("Copy failed · laptop → build-01");
    expect(copy!.textContent).toContain("disk full");
    expect(done!.querySelector(".notice-title")?.textContent).toBe("Claude Code");
    expect(done!.textContent).toContain("Finished");
    expect(done!.textContent).toContain("api / ");
    expect(done!.textContent).toContain("· build-01");
  });
});

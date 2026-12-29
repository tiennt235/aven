import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, BoardClosedBy, BoardItemKind, BoardPriority, BoardSourceKind } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { main, sidebar } from "../test/nav.js";

function seeded(opts: { unimplemented?: string[] } = {}) {
  const d = new FakeDaemon({ hostname: "laptop", ...opts });
  const p = d.addProject({ path: "/src/aven" });
  const wt = [...d.worktrees.values()][0]!;
  const lead = d.addAgent({ worktreeId: wt.id, kind: "claude-code", title: "orchestrator", status: AgentStatus.IDLE });
  d.boardColumns.set(p.id, [{ id: "col_later", name: "Later" }]);
  const source = { kind: BoardSourceKind.AGENT_CHAT, label: "orchestrator", agentId: lead.id };
  const mock = d.addBoardItem({ projectId: p.id, kind: BoardItemKind.DECISION, title: "Approve the mock?", priority: BoardPriority.P1, blocks: "orchestrator", blocksAgentId: lead.id, source });
  const queue = d.addBoardItem({ projectId: p.id, kind: BoardItemKind.FOLLOW_UP, title: "Queued bubble", columnId: "col_later", source });
  const mac = d.addBoardItem({ projectId: p.id, title: "Try notifications", source: { kind: BoardSourceKind.MANUAL } });
  const pair = d.addBoardItem({ title: "Pair the laptop", source: { kind: BoardSourceKind.MANUAL } });
  return { d, p, wt, lead, mock, queue, mac, pair };
}

function start(d: FakeDaemon) {
  const conn = fakeConnection(d);
  conn.connect();
  render(<App connection={conn} />);
}

const row = () => within(sidebar()).findByRole("button", { name: /^aven board/ });
const column = (name: string) => within(main()).getByRole("region", { name: new RegExp(`^${name}, `) });
const card = (title: string) => within(main()).getByRole("article", { name: title });
async function openBoard() {
  fireEvent.click(await row());
  await within(main()).findByRole("heading", { level: 1, name: "Board" });
}
const menuOf = (title: string) => {
  fireEvent.click(within(card(title)).getByRole("button", { name: "More" }));
  return screen.getByRole("menu");
};
const pick = (name: string | RegExp) => {
  const items = [...screen.getByRole("menu").querySelectorAll<HTMLElement>('[role^="menuitem"]')];
  const is = (el: HTMLElement) => (typeof name === "string" ? el.textContent === name : name.test(el.textContent ?? ""));
  fireEvent.click(items.find(is)!);
};

describe("Board", () => {
  it("opens from its row under the project, with the open count", async () => {
    const { d } = seeded();
    start(d);
    expect((await row()).getAttribute("aria-label")).toBe("aven board, 3 open items");
    await openBoard();
    expect(main().textContent).toContain("aven · 3 open, only you can do these");
    expect(within(main()).getAllByRole("region").map((r) => r.getAttribute("aria-label"))).toEqual(["Inbox, 2 items", "Later, 1 item", "Done, 0 items"]);
    // What blocks someone comes first.
    expect(within(column("Inbox")).getAllByRole("article")[0]).toBe(card("Approve the mock?"));
    expect(within(card("Approve the mock?")).getByText("Blocks orchestrator")).toBeTruthy();
  });

  it("hides the board on a daemon that has none", async () => {
    const { d } = seeded({ unimplemented: ["listBoard"] });
    start(d);
    await within(sidebar()).findByRole("button", { name: "aven" });
    await waitFor(() => expect(d.callsOf("listBoard").length).toBe(1));
    expect(within(sidebar()).queryByRole("button", { name: /board/ })).toBeNull();
    expect(within(main()).queryByRole("alert")).toBeNull();
  });

  it("explains an empty board in Inbox and Done", async () => {
    const d = new FakeDaemon({ hostname: "laptop" });
    d.addProject({ path: "/src/aven" });
    start(d);
    await openBoard();
    expect(main().textContent).toContain("aven · nothing waits on you");
    expect(column("Inbox").textContent).toContain("Things only you can do or decide land here");
    expect(column("Done").textContent).toContain("Finished items and what was decided.");
  });

  it("sends an answer to the asking agent and waits for it to close the item", async () => {
    const { d, mock } = seeded();
    start(d);
    await openBoard();
    const field = within(card("Approve the mock?")).getByLabelText("Answer, sent to orchestrator");
    expect(within(card("Approve the mock?")).getByRole<HTMLButtonElement>("button", { name: "Send answer" }).disabled).toBe(true);
    fireEvent.change(field, { target: { value: "Yes, ship it" } });
    fireEvent.keyDown(field, { key: "Enter", ctrlKey: true });
    await within(card("Approve the mock?")).findByText(/Answered just now · waiting for orchestrator to close it/);
    expect(d.callsOf("answerBoardItem")).toMatchObject([{ itemId: mock.id, text: "Yes, ship it" }]);
    // Nobody waits on the user any more.
    expect(within(card("Approve the mock?")).queryByText(/^Blocks/)).toBeNull();
    act(() => void d.addBoardItem({ ...d.boardItems.get(mock.id)!, closedAtUnixMs: BigInt(Date.now()), closedBy: BoardClosedBy.AGENT, closedByLabel: "orchestrator", resolution: "ship it" }));
    await waitFor(() => expect(column("Done").textContent).toContain("Decided “ship it” · closed by orchestrator · today"));
  });

  it("names agents as they are called now, not as when the item was added", async () => {
    const { d, lead, mock } = seeded();
    const prompt = "Test for the Aven board. Run: aven boar…";
    d.addBoardItem({ ...d.boardItems.get(mock.id)!, blocks: prompt, source: { ...d.boardItems.get(mock.id)!.source!, label: prompt } });
    d.setAgentStatus(lead.id, AgentStatus.IDLE, "", { title: "Login button colour" });
    start(d);
    await within(main()).findByText(/Blocks Login button colour · P1/);
    await openBoard();
    const c = within(card("Approve the mock?"));
    c.getByText("Blocks Login button colour");
    c.getByText("chat · Login button colour");
    c.getByLabelText("Answer, sent to Login button colour");
    expect(main().textContent).not.toContain("Test for the Aven board");
    // Editing something else keeps the link to the agent.
    menuOf("Approve the mock?");
    pick("Edit…");
    const dialog = within(screen.getByRole("dialog", { name: "Edit item" }));
    expect(dialog.getByLabelText<HTMLInputElement>(/^Who or what waits/).value).toBe("Login button colour");
    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(d.callsOf("updateBoardItem")).toHaveLength(1));
    expect((d.callsOf("updateBoardItem")[0] as { blocks?: string }).blocks).toBeUndefined();
  });

  it("keeps the typed answer when sending fails", async () => {
    const { d } = seeded();
    d.failing.add("answerBoardItem");
    start(d);
    await openBoard();
    const field = within(card("Approve the mock?")).getByLabelText<HTMLTextAreaElement>(/^Answer/);
    fireEvent.change(field, { target: { value: "Yes" } });
    fireEvent.click(within(card("Approve the mock?")).getByRole("button", { name: "Send answer" }));
    expect((await within(card("Approve the mock?")).findByRole("alert")).textContent).toContain("daemon busy");
    expect(field.value).toBe("Yes");
  });

  it("moves, reprioritizes, closes and reopens a card from its menu", async () => {
    const { d, mac } = seeded();
    start(d);
    await openBoard();
    menuOf("Try notifications");
    pick(/^Move to/);
    expect(document.activeElement?.textContent).toBe("Later"); // the column it is in is not a choice
    pick("Later");
    await waitFor(() => expect(within(column("Later")).getByRole("article", { name: "Try notifications" })).toBeTruthy());
    expect(main().textContent).toContain("Moved Try notifications to Later.");
    fireEvent.click(within(card("Try notifications")).getByRole("button", { name: /^Priority P2/ }));
    pick("P1");
    await within(card("Try notifications")).findByRole("button", { name: "Priority P1. Change" });
    fireEvent.click(within(card("Try notifications")).getByRole("button", { name: "Mark done" }));
    await waitFor(() => expect(within(column("Done")).getByRole("article", { name: "Try notifications" }).textContent).toContain("closed by you · today"));
    menuOf("Try notifications");
    pick("Reopen");
    await waitFor(() => expect(within(column("Later")).getByRole("article", { name: "Try notifications" })).toBeTruthy());
    expect(d.boardItems.get(mac.id)!.columnId).toBe("col_later");
  });

  it("dismisses from the menu: the card says so in Done and Reopen brings it back", async () => {
    const { d, mac } = seeded();
    start(d);
    await openBoard();
    menuOf("Try notifications");
    pick("Dismiss");
    await waitFor(() => expect(within(column("Done")).getByRole("article", { name: "Try notifications" }).textContent).toContain("Dismissed by you · today"));
    expect(d.callsOf("dismissBoardItem")).toMatchObject([{ itemId: mac.id }]);
    expect(within(card("Try notifications")).queryByRole("button", { name: /^Dismiss/ })).toBeNull();
    menuOf("Try notifications");
    pick("Reopen");
    await waitFor(() => expect(within(column("Inbox")).getByRole("article", { name: "Try notifications" })).toBeTruthy());
  });

  it("dismisses with the card's ×, moves focus on, stops counting it, and undoes it from the toast", async () => {
    const { d } = seeded();
    start(d);
    await openBoard();
    expect(sidebar().innerHTML).toContain("Needs you: 1 board item");
    const x = within(card("Approve the mock?")).getByRole("button", { name: "Dismiss Approve the mock?" });
    x.focus();
    fireEvent.click(x);
    await waitFor(() => expect(within(column("Done")).getByRole("article", { name: "Approve the mock?" }).textContent).toContain("Dismissed by you · orchestrator decides · today"));
    await waitFor(() => expect(document.activeElement).toBe(card("Try notifications")));
    expect(sidebar().innerHTML).not.toContain("Needs you: 1 board item");
    const toast = screen.getByText("Dismissed").closest<HTMLElement>(".toast")!;
    fireEvent.click(within(toast).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(within(column("Inbox")).getByRole("article", { name: "Approve the mock?" })).toBeTruthy());
    expect(within(card("Approve the mock?")).getByText("Blocks orchestrator")).toBeTruthy();
  });

  it("says on the card when a dismiss fails", async () => {
    const { d } = seeded();
    d.failing.add("dismissBoardItem");
    start(d);
    await openBoard();
    fireEvent.click(within(card("Try notifications")).getByRole("button", { name: "Dismiss Try notifications" }));
    expect((await within(card("Try notifications")).findByRole("alert")).textContent).toContain("daemon busy");
    expect(screen.queryByText("Dismissed")).toBeNull();
  });

  describe("on a phone", () => {
    const wide = window.matchMedia;
    beforeEach(() => {
      window.matchMedia = ((q: string) => ({ ...wide(q), matches: q.includes("max-width") })) as typeof window.matchMedia;
      vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(360);
    });
    afterEach(() => {
      window.matchMedia = wide;
      vi.restoreAllMocks();
    });
    async function phoneBoard() {
      const s = seeded();
      start(s.d);
      fireEvent.click(await within(main()).findByRole("button", { name: "Open board: aven, 3 items" }));
      await within(main()).findByRole("article", { name: "Try notifications" });
      return s;
    }
    /** A finger from x 300 by the steps given, on the card's title. */
    const swipe = (title: string, steps: [number, number][], up = true) => {
      const el = within(card(title)).getByRole("heading");
      const at = (x: number, y: number) => ({ pointerId: 1, pointerType: "touch", isPrimary: true, clientX: 300 + x, clientY: 100 + y });
      fireEvent.pointerDown(el, at(0, 0));
      for (const [x, y] of steps) fireEvent.pointerMove(el, at(x, y));
      if (up) fireEvent.pointerUp(el, at(...steps.at(-1)!));
    };
    const revealed = (title: string) => within(main()).queryByRole("button", { name: `Dismiss ${title}` });

    it("shows Dismiss on a short swipe left, and puts the card back on a tap", async () => {
      const { d } = await phoneBoard();
      expect(revealed("Try notifications")).toBeNull(); // no × either
      swipe("Try notifications", [[-10, 0], [-80, 4]]);
      expect(revealed("Try notifications")).toBeTruthy();
      fireEvent.click(within(card("Try notifications")).getByRole("button", { name: "Mark done" })); // the click of the swipe itself
      fireEvent.pointerDown(card("Try notifications"), { pointerId: 2, pointerType: "touch", isPrimary: true });
      fireEvent.click(within(card("Try notifications")).getByRole("button", { name: "Mark done" }));
      expect(revealed("Try notifications")).toBeNull();
      expect(d.callsOf("closeBoardItem")).toHaveLength(0);

      swipe("Try notifications", [[-10, 0], [-80, 4]]);
      fireEvent.click(revealed("Try notifications")!);
      await waitFor(() => expect(within(main()).queryByRole("article", { name: "Try notifications" })).toBeNull());
      expect(d.callsOf("dismissBoardItem")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      await waitFor(() => expect(card("Try notifications")).toBeTruthy());
      expect(revealed("Try notifications")).toBeNull();
    });

    it("dismisses on a long swipe, not on a scroll or a swipe taken back, and comes back when it fails", async () => {
      const { d } = await phoneBoard();
      swipe("Try notifications", [[-4, 12], [-200, 20]]);
      swipe("Try notifications", [[-10, 0], [-250, 0], [-20, 0]]);
      await new Promise((r) => setTimeout(r, 200));
      expect(d.callsOf("dismissBoardItem")).toHaveLength(0);
      expect(revealed("Try notifications")).toBeNull();

      d.failing.add("dismissBoardItem");
      swipe("Try notifications", [[-10, 0], [-250, 0]]);
      expect((await within(main()).findByRole("alert")).textContent).toContain("daemon busy");
      await waitFor(() => expect(revealed("Try notifications")).toBeNull());
      d.failing.delete("dismissBoardItem");
      const before = d.callsOf("dismissBoardItem").length;
      swipe("Try notifications", [[-10, 0], [-250, 0]]);
      // On its way out nothing stops it or sends it twice.
      fireEvent.pointerDown(card("Approve the mock?"), { pointerId: 2, pointerType: "touch", isPrimary: true });
      fireEvent.click(revealed("Try notifications")!);
      await waitFor(() => expect(within(main()).queryByRole("article", { name: "Try notifications" })).toBeNull());
      expect(d.callsOf("dismissBoardItem")).toHaveLength(before + 1);
    });

    it("has Dismiss in the card's menu", async () => {
      const { d } = await phoneBoard();
      menuOf("Try notifications");
      pick("Dismiss");
      await waitFor(() => expect(d.callsOf("dismissBoardItem")).toHaveLength(1));
    });
  });

  it("drags a card to another column", async () => {
    const { d, mac } = seeded();
    start(d);
    await openBoard();
    const at = (el: HTMLElement, left: number) => (el.getBoundingClientRect = () => ({ left, right: left + 296, top: 0, bottom: 800, width: 296, height: 800, x: left, y: 0, toJSON: () => "" }));
    ["Inbox", "Later", "Done"].forEach((n, i) => at(column(n), i * 304));
    fireEvent.pointerDown(card("Try notifications"), { pointerId: 1, button: 0, clientX: 20, clientY: 100 });
    fireEvent.pointerMove(window, { pointerId: 1, clientX: 350, clientY: 100 });
    expect(column("Later").className).toContain("drop");
    fireEvent.pointerUp(window, { pointerId: 1, clientX: 350, clientY: 100 });
    await waitFor(() => expect(d.boardItems.get(mac.id)!.columnId).toBe("col_later"));
  });

  it("hands an item to a worker or a running chat, and says why a busy one refuses", async () => {
    const { d, wt, queue } = seeded();
    d.addAgent({ worktreeId: wt.id, kind: "claude-code", title: "asker", status: AgentStatus.NEEDS_INPUT });
    start(d);
    await openBoard();
    fireEvent.click(within(card("Queued bubble")).getByRole("button", { name: "Send to chat…" }));
    pick(/^asker/);
    expect((await within(card("Queued bubble")).findByRole("alert")).textContent).toContain("waiting for an answer in its chat");
    fireEvent.click(within(card("Queued bubble")).getByRole("button", { name: "Start worker" }));
    await within(card("Queued bubble")).findByText(/Handed to a new worker/);
    expect(d.callsOf("handOffBoardItem").at(-1)).toMatchObject({ itemId: queue.id, agentId: "" });
  });

  it("adds and edits items", async () => {
    const { d } = seeded();
    start(d);
    await openBoard();
    fireEvent.click(within(main()).getByRole("button", { name: "Add item" }));
    let dialog = screen.getByRole("dialog", { name: "Add to aven board" });
    fireEvent.change(within(dialog).getByLabelText("What you have to do or decide"), { target: { value: "Renew the certificate" } });
    fireEvent.change(within(dialog).getByLabelText("Column"), { target: { value: "col_later" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Add item" }));
    await waitFor(() => expect(within(column("Later")).getByRole("article", { name: "Renew the certificate" })).toBeTruthy());
    expect(screen.queryByRole("dialog")).toBeNull();
    menuOf("Renew the certificate");
    pick("Edit…");
    dialog = screen.getByRole("dialog", { name: "Edit item" });
    fireEvent.change(within(dialog).getByLabelText("What you have to do or decide"), { target: { value: "Renew both certificates" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(card("Renew both certificates")).toBeTruthy());
  });

  it("adds, renames and removes columns; items of a removed one go to Inbox", async () => {
    const { d } = seeded();
    start(d);
    await openBoard();
    fireEvent.click(within(main()).getByRole("button", { name: "Add column" }));
    fireEvent.change(screen.getByLabelText("Column name"), { target: { value: "later" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await within(main()).findByRole("alert")).textContent).toContain("already a column named later");
    fireEvent.change(screen.getByLabelText("Column name"), { target: { value: "On my Mac" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(column("On my Mac")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Column Later" }));
    pick("Rename…");
    fireEvent.change(screen.getByLabelText("Column name"), { target: { value: "Someday" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(column("Someday")).toBeTruthy());
    fireEvent.click(screen.getByRole("button", { name: "Column Someday" }));
    pick("Remove column");
    const ask = screen.getByRole("alertdialog", { name: "Remove column Someday?" });
    expect(ask.textContent).toContain("Its item moves to Inbox.");
    fireEvent.click(within(ask).getByRole("button", { name: "Remove column" }));
    await waitFor(() => expect(within(column("Inbox")).getByRole("article", { name: "Queued bubble" })).toBeTruthy());
    expect(within(main()).queryByRole("region", { name: /^Someday/ })).toBeNull();
  });

  it("loads older history and clears it after a question", async () => {
    const { d, p } = seeded();
    for (let i = 0; i < 25; i++) d.addBoardItem({ projectId: p.id, title: `Old ${i}`, closedAtUnixMs: BigInt(1000 + i), closedBy: BoardClosedBy.EVENT, resolution: "merged" });
    start(d);
    await openBoard();
    expect(within(column("Done")).getAllByRole("article")).toHaveLength(20);
    fireEvent.click(within(column("Done")).getByRole("button", { name: "Show 5 more" }));
    await waitFor(() => expect(within(column("Done")).getAllByRole("article")).toHaveLength(25));
    fireEvent.click(within(column("Done")).getByRole("button", { name: "Clear history…" }));
    const ask = screen.getByRole("alertdialog");
    expect(document.activeElement).toBe(within(ask).getByRole("button", { name: "Cancel" }));
    fireEvent.click(within(ask).getByRole("button", { name: "Clear history" }));
    await waitFor(() => expect(within(column("Done")).queryAllByRole("article")).toHaveLength(0));
    expect(within(column("Inbox")).getAllByRole("article")).toHaveLength(2);
  });

  it("groups items marked as the same point, merges them with an undo, or keeps both", async () => {
    const { d, p, wt, mock, mac } = seeded();
    const gzip = d.addAgent({ worktreeId: wt.id, kind: "claude-code", title: "web-gzip", status: AgentStatus.IDLE });
    const source = { kind: BoardSourceKind.AGENT_CHAT, label: "web-gzip", agentId: gzip.id };
    // In another column: shown beside the first one all the same.
    const dup = d.addBoardItem({ projectId: p.id, kind: BoardItemKind.QUESTION, title: "Is the mock ok?", columnId: "col_later", duplicateOf: mock.id, source });
    start(d);
    await openBoard();
    const group = () => within(column("Inbox")).getByRole("group", { name: "These look like the same point" });
    expect(within(group()).getAllByRole("article").map((a) => a.getAttribute("aria-label"))).toEqual(["Approve the mock?", "Is the mock ok?"]);
    expect(within(column("Later")).queryByRole("article", { name: "Is the mock ok?" })).toBeNull();
    expect(within(column("Inbox")).getAllByRole("article")).toHaveLength(3);

    fireEvent.click(within(group()).getByRole("button", { name: "Merge, keep first title" }));
    await waitFor(() => expect(within(main()).queryByRole("group", { name: "These look like the same point" })).toBeNull());
    // Both chats stay on the card, and both get the answer.
    expect((await within(card("Approve the mock?")).findByRole("button", { name: "chat · web-gzip" })).title).toBe("Merged: Is the mock ok?");
    expect(within(card("Approve the mock?")).getByLabelText("Answer, sent to orchestrator and web-gzip")).toBeTruthy();
    expect(card("Is the mock ok?").textContent).toContain("Merged into “Approve the mock?” · today");
    menuOf("Is the mock ok?");
    expect(within(screen.getByRole("menu")).getByRole("menuitem", { name: "Undo merge" })).toBeTruthy();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });

    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(group()).toBeTruthy());
    expect(d.callsOf("updateBoardItem").at(-1)).toMatchObject({ itemId: dup.id, columnId: "col_later" });

    fireEvent.click(within(group()).getByRole("button", { name: "Keep both" }));
    await waitFor(() => expect(within(column("Later")).getByRole("article", { name: "Is the mock ok?" })).toBeTruthy());
    expect(d.boardItems.get(dup.id)!.duplicateOf).toBe("");
    // A hint to an item that is done groups nothing.
    act(() => void d.addBoardItem({ projectId: p.id, title: "Third", duplicateOf: mac.id }));
    await waitFor(() => expect(group()).toBeTruthy());
    act(() => void d.addBoardItem({ ...mac, closedAtUnixMs: 5n }));
    await waitFor(() => expect(within(main()).queryByRole("group", { name: "These look like the same point" })).toBeNull());
    expect(card("Third")).toBeTruthy();
  });

  it("puts only what blocks someone in Home's Needs you, and opens it ready to answer", async () => {
    const { d } = seeded();
    start(d);
    const needs = await within(main()).findByRole("region", { name: /^Needs you/ });
    await within(needs).findByRole("button", { name: /Approve the mock\?.*Blocks orchestrator · P1 · now · aven board/ });
    expect(within(needs).queryByText("Try notifications")).toBeNull();
    expect(within(sidebar()).getByRole("button", { name: /^Home/ }).textContent).toContain("1");
    expect(sidebar().innerHTML).toContain("Needs you: 1 board item");
    expect(within(needs).getByRole("button", { name: "Open board: aven, 3 items" })).toBeTruthy();
    fireEvent.keyDown(window, { key: "1", code: "Digit1" });
    await waitFor(() => expect((document.activeElement as HTMLTextAreaElement).closest("article")?.textContent).toContain("Approve the mock?"));
    expect(document.activeElement?.tagName).toBe("TEXTAREA");
  });

  it("opens the board of no project from Home", async () => {
    const { d } = seeded();
    start(d);
    fireEvent.click(await within(main()).findByRole("button", { name: "Open board: no project, 1 item" }));
    await waitFor(() => expect(main().textContent).toContain("no project · 1 open"));
    const menu = menuOf("Pair the laptop");
    expect(within(menu).getByRole<HTMLButtonElement>("menuitem", { name: "Hand off to a new worker" }).disabled).toBe(true);
  });

  it("follows the daemon: items, columns and a removed project", async () => {
    const { d, p } = seeded();
    start(d);
    await openBoard();
    act(() => void d.addBoardItem({ projectId: p.id, title: "New one" }));
    await waitFor(() => expect(card("New one")).toBeTruthy());
    act(() => void d.emit({ case: "projectRemoved", value: p.id }));
    await waitFor(() => expect(within(main()).getByRole("region", { name: /^Needs you/ }).textContent).not.toContain("aven"));
  });
});

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { AgentStatus, AvenClient, InteractionSource, InteractionVerb, OrchestrationMessageType } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { addGraphSample } from "../test/graphSample.js";
import { main, openPage, sidebar } from "../test/nav.js";
import { restoreView } from "../nav.js";
import { CARD_HEAD, cardHeight, cardLayout, linkPath } from "./layout.js";
import { buildGraph } from "./model.js";
import { loadGraphPrefs } from "./viewMode.js";
import { buildWorktreeGraph } from "./worktreeGraph.js";
import { Store } from "../store.js";

function sample() {
  const d = new FakeDaemon({ hostname: "laptop" });
  const g = addGraphSample(d);
  const graphOf = (only?: string) =>
    buildGraph({
      worktrees: [...d.worktrees.values()].filter((w) => w.projectId === g.project.id),
      sessions: d.sessions.values(),
      agents: d.agents.values(),
      dispatches: d.dispatches.values(),
      messages: d.messages.values(),
      interactions: d.interactions,
      only,
    });
  return { d, g, graphOf };
}

describe("project graph model", () => {
  it("draws the user's messages from outside Aven as You, and replies to you", () => {
    const { d, g, graphOf } = sample();
    const sent = d.addMessage({ type: OrchestrationMessageType.MESSAGE, subject: "Updater never retries", body: "See the note", fromUser: true, toAgentId: g.coord.id, toSessionId: g.coord.sessionId });
    d.addInteraction({ source: InteractionSource.USER, verb: InteractionVerb.MESSAGED, messageId: sent.id, messageType: OrchestrationMessageType.MESSAGE, targetAgentId: g.coord.id, targetSessionId: g.coord.sessionId, projectId: g.project.id, preview: "Updater never retries" });
    d.addMessage({ type: OrchestrationMessageType.REPLY, subject: "Re: Updater never retries", body: "On it", fromAgentId: g.coord.id, fromSessionId: g.coord.sessionId, toUser: true });
    const graph = graphOf();
    const coord = graph.nodes.find((n) => n.agentId === g.coord.id)!;
    // You started the coordinator: the messages ride that edge, both ways.
    const edge = graph.edges.find((e) => e.from === "src:you" && e.to === coord.id)!;
    expect(edge).toBeTruthy();
    const acts = graph.activity.get("src:you")!;
    expect(acts.filter((a) => a.edge === edge.id).map((a) => a.reverse)).toEqual(expect.arrayContaining([true, false]));
    const texts = acts.map((a) => a.text);
    expect(texts).toContain(`${coord.title} replied to you: Re: Updater never retries`);
    expect(texts).toContain(`You messaged ${coord.title}: Updater never retries`);
    // Once in the activity, though the interaction names it too.
    expect(texts.filter((t) => t.startsWith("You messaged"))).toHaveLength(1);
    // A worker you did not start: an edge of its own.
    const w = g.workers[0]!;
    d.addMessage({ type: OrchestrationMessageType.MESSAGE, subject: "Also the docs", body: "", fromUser: true, toAgentId: w.id, toSessionId: w.sessionId });
    const worker = graphOf().edges.find((e) => e.type === "messaged" && e.from === "src:you");
    expect(worker?.to).toBe(`a:${w.id}`);
  });

  it("places who opened whom: sources, the coordinator, its workers and their terminals", () => {
    const { g, graphOf } = sample();
    const graph = graphOf();
    const node = (title: string) => graph.nodes.find((n) => n.title === title)!;
    // Sources: you started the coordinator; Telegram typed into a worker; Ask Aven read a screen.
    expect(graph.nodes.filter((n) => n.id.startsWith("src:")).map((n) => n.title)).toEqual(["You", "Telegram", "Ask Aven"]);
    const coord = node("Plan the auth refactor across three workers");
    expect(coord.openedBy).toEqual({ node: "src:you", how: "opened" });
    // Workers hang off the coordinator by their dispatch; the dispatch's state rides the edge.
    for (const w of g.workers) {
      const n = graph.nodes.find((x) => x.agentId === w.id)!;
      expect(n.parent).toBe(coord.id);
      const e = graph.edges.find((x) => x.from === coord.id && x.to === n.id && x.type === "coordinates")!;
      expect(e).toBeTruthy();
    }
    expect(graph.edges.find((e) => e.type === "coordinates" && e.label === "failed")).toBeTruthy();
    // A worker's own terminal is its child; the dev server and the watcher are the coordinator's.
    expect(node("oauth mock server").parent).toBe(node("Add OAuth callback").id);
    expect(node("pnpm dev").parent).toBe(coord.id);
    // States as the app words them.
    expect(node("Add OAuth callback").state).toBe("needs-input");
    expect(node("Fix flaky e2e").state).toBe("failed");
    expect(node("playwright test").state).toBe("failed");
    // Typed edges from the interactions.
    expect(graph.edges.find((e) => e.from === "src:telegram" && e.type === "typed")?.to).toBe(node("Add OAuth callback").id);
    expect(graph.edges.find((e) => e.from === "src:assistant" && e.type === "read")?.to).toBe(node("Fix flaky e2e").id);
    // Activity, newest first, never the typed text.
    expect(graph.activity.get(node("Add OAuth callback").id)!.map((a) => a.text)[0]).toBe("Telegram typed into Add OAuth callback");
  });

  it("filters to one worktree", () => {
    const { g, graphOf } = sample();
    const graph = graphOf(g.main.id);
    expect(graph.nodes.filter((n) => !n.id.startsWith("src:")).map((n) => n.title).sort()).toEqual(["Plan the auth refactor across three workers", "pnpm dev", "vitest --watch"]);
    expect(graph.edges.every((e) => graph.nodes.some((n) => n.id === e.from) && graph.nodes.some((n) => n.id === e.to))).toBe(true);
  });

});

async function loaded(d: FakeDaemon) {
  const store = new Store();
  store.setClient(new AvenClient(d.connect()));
  await waitFor(() => expect(store.getState().loaded && store.getState().listed.has("dispatches")).toBe(true));
  return store;
}

describe("worktree graph model", () => {
  it("makes a card per worktree in sidebar order, nests what a worktree opened, and links workers across worktrees", async () => {
    const { d, g } = sample();
    const graph = buildWorktreeGraph((await loaded(d)).getState(), g.project.id);
    const names = graph.cards.map((c) => `${c.worktree.branch || "main"}@${c.depth}`);
    expect(names).toEqual(["main@0", "feat-oauth@1", "session-migrate@1", "session-backfill@2", "fix-e2e@1", "docs-typos@0"]);
    // In main: the coordinator, and the dev server and watcher it opened, one level in. The workers are not in main.
    const main = graph.cards[0]!;
    expect(main.items.map((i) => `${i.node.title}:${i.depth}`)).toEqual(["Plan the auth refactor across three workers:0", "pnpm dev:1", "vitest --watch:1"]);
    expect(graph.cards.find((c) => c.worktree.branch === "docs-typos")!.items).toEqual([]);
    // One link per worker in another worktree, leaving from the coordinator's row, newest message first.
    expect(graph.links.map((l) => l.dispatch.taskTitle)).toEqual(["Add OAuth callback", "Migrate session table", "Fix flaky e2e", "Backfill old sessions"]);
    const oauth = graph.links[0]!;
    expect(oauth.fromNode).toBe(`a:${g.coord.id}`);
    expect(oauth.messages.map((m) => `${m.verb}:${m.fromWorker}`)).toEqual(["replied:false", "asks:true"]);
    expect(graph.links[2]!.failed).toBe(true);
    expect(graph.links[3]!.stateText).toBe("reported done");
    expect(graph.pulses.get(oauth.messages[1]!.id)).toMatchObject({ link: oauth.id, reverse: true });
  });

  it("keeps a worker started in its coordinator's worktree inside that card, with no link", async () => {
    const d = new FakeDaemon();
    const p = d.addProject({ path: "/src/aven" });
    const main = [...d.worktrees.values()][0]!;
    const coord = d.addAgent({ worktreeId: main.id, kind: "claude-code", prompt: "Coordinate" });
    const w = d.addAgent({ worktreeId: main.id, kind: "claude-code", prompt: "Help", parentAgentId: coord.id }, "", coord.sessionId);
    d.addDispatch({ coordinatorAgentId: coord.id, coordinatorSessionId: coord.sessionId, workerAgentId: w.id, worktreeId: main.id, taskTitle: "Help here" });
    const graph = buildWorktreeGraph((await loaded(d)).getState(), p.id);
    expect(graph.cards).toHaveLength(1);
    expect(graph.cards[0]!.items.map((i) => `${i.node.title}:${i.depth}`)).toEqual(["Coordinate:0", "Help here:1"]);
    expect(graph.links).toEqual([]);
  });
});

describe("card layout", () => {
  const boxes = [
    { id: "main", depth: 0, h: cardHeight(3, true) },
    { id: "a", depth: 1, parent: "main", h: cardHeight(2, true) },
    { id: "b", depth: 1, parent: "main", h: cardHeight(1, false) },
    { id: "b1", depth: 2, parent: "b", h: CARD_HEAD },
    { id: "lone", depth: 0, h: CARD_HEAD },
  ];

  it("puts a first worker on its coordinator's row, later ones below, never overlapping, the same every time", () => {
    const a = cardLayout(boxes);
    const b = cardLayout(boxes.map((x) => ({ ...x })));
    expect([...a.cards.entries()]).toEqual([...b.cards.entries()]);
    const r = (id: string) => a.cards.get(id)!;
    expect(r("a").y).toBe(r("main").y);
    expect(r("a").x).toBeGreaterThan(r("main").x + r("main").w);
    expect(r("b").y).toBeGreaterThanOrEqual(r("a").y + r("a").h);
    expect(r("b1").y).toBe(r("b").y);
    expect(r("lone").y).toBeGreaterThanOrEqual(Math.max(r("main").y + r("main").h, r("b").y + r("b").h));
    const rects = [...a.cards.values()];
    for (const x of rects) for (const y of rects) if (x !== y) expect(x.x + x.w <= y.x || y.x + y.w <= x.x || x.y + x.h <= y.y || y.y + y.h <= x.y).toBe(true);
  });

  it("draws a link straight when level, else down one trunk near its source", () => {
    expect(linkPath({ x: 0, y: 10 }, { x: 200, y: 10 })).toBe("M0,10 H200");
    expect(linkPath({ x: 0, y: 10 }, { x: 200, y: 110 })).toMatch(/^M0,10 H12 Q20,10 20,18 V102 Q20,110 28,110 H200$/);
  });
});

describe("project graph view", () => {
  beforeEach(() => localStorage.clear());
  afterEach(() => localStorage.clear());

  async function openGraph() {
    const s = sample();
    const conn = fakeConnection(s.d);
    conn.connect();
    render(<App connection={conn} />);
    await within(sidebar()).findByText("shop-api");
    fireEvent.click(within(sidebar()).getByRole("button", { name: "shop-api graph" }));
    const graph = await screen.findByRole("region", { name: "Project graph" });
    await within(graph).findByRole("button", { name: /^feat-oauth/ });
    return { ...s, graph };
  }
  const card = (graph: HTMLElement, name: string) => within(graph).getByRole("group", { name });

  it("opens from the project row in the sidebar, marked current there; worktrees have no Graph switch", async () => {
    const { graph } = await openGraph();
    const btn = within(sidebar()).getByRole("button", { name: "shop-api graph" });
    expect(btn.getAttribute("aria-current")).toBe("page");
    expect(within(graph).getByRole("heading", { level: 1 }).textContent).toBe("Graph of shop-api");
    fireEvent.click(within(graph).getByRole("button", { name: /^session-migrate/ }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Project graph" })).toBeNull());
    await screen.findAllByRole("tablist", { name: /^Terminals/ });
    expect(within(main()).queryByRole("radio", { name: "Graph" })).toBeNull();
    expect(btn.getAttribute("aria-current")).toBeNull();
  });

  it("shows each worktree's agents and terminals; a row opens its terminal in its worktree", async () => {
    const { d, g, graph } = await openGraph();
    const oauth = card(graph, "feat-oauth");
    const row = within(oauth).getByRole("button", { name: /^oauth mock server, Terminal, running, in feat-oauth/ });
    expect(within(oauth).getByRole("button", { name: /^feat-oauth, Claude Code: needs input, 1 agent · 1 terminal, worker of main: Add OAuth callback/ })).toBeTruthy();
    fireEvent.click(row);
    await waitFor(() => expect(screen.queryByRole("region", { name: "Project graph" })).toBeNull());
    await waitFor(() => expect(within(main()).getAllByRole("tab", { selected: true }).map((t) => t.textContent).join()).toContain("oauth mock server"));
    expect(d.worktrees.get(g.workers[0]!.worktreeId)).toBeTruthy();
  });

  it("closes and opens a card, remembered per project, from the caret and the keyboard", async () => {
    const { g, graph } = await openGraph();
    const head = within(graph).getByRole("button", { name: /^main,/ });
    fireEvent.click(within(card(graph, "main")).getByRole("button", { name: "Hide what runs in main" }));
    await waitFor(() => expect(within(card(graph, "main")).queryByRole("button", { name: /^pnpm dev/ })).toBeNull());
    expect(loadGraphPrefs(`/${g.project.id}`).closed).toEqual([g.main.id]);
    head.focus();
    fireEvent.keyDown(head, { key: "ArrowRight" });
    await within(card(graph, "main")).findByRole("button", { name: /^pnpm dev/ });
    expect(loadGraphPrefs(`/${g.project.id}`).closed).toEqual([]);
    // Open: Right goes to its first worker's card; Left there goes back; Down walks the rows.
    fireEvent.keyDown(head, { key: "ArrowRight" });
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^feat-oauth/);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^main/);
    fireEvent.keyDown(head, { key: "ArrowDown" });
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Plan the auth refactor/);
    expect(graph.querySelectorAll(".pg-card [tabindex='0']").length).toBe(1);
  });

  it("writes the task and latest messages along each link; a new message is announced", async () => {
    const { d, g, graph } = await openGraph();
    const words = [...graph.querySelectorAll(".pg-link")].map((l) => l.textContent);
    expect(words[0]).toContain("Add OAuth callback");
    expect(words[0]).toContain("repliedYes, then report back");
    expect(words[2]).toContain("Fix flaky e2e· failed");
    act(() => {
      d.addMessage({ dispatchId: [...d.dispatches.values()][0]!.id, type: OrchestrationMessageType.QUESTION, subject: "Keep the old route?", body: "", fromAgentId: g.workers[0]!.id, toAgentId: g.coord.id });
    });
    await waitFor(() => expect(within(graph).getByRole("status").textContent).toBe("Add OAuth callback: worker asks: Keep the old route?"));
    // Unanswered: the coordinator owes a reply.
    expect(graph.querySelector(".pg-msg.open")?.textContent).toContain("Keep the old route?");
  });

  it("switches with Mod+Shift+G between a worktree and its project's graph, and has a list alternative", async () => {
    const { d, g, graph } = await openGraph();
    fireEvent.click(within(graph).getByRole("button", { name: "List view" }));
    expect(loadGraphPrefs(`/${g.project.id}`).list).toBe(true);
    const tree = within(graph).getByRole("tree", { name: "Worktrees of the project, with what runs in them" });
    const items = within(tree).getAllByRole("treeitem");
    const backfill = items.find((t) => t.getAttribute("aria-label")?.startsWith("session-backfill, 1 agent, worker of session-migrate"))!;
    expect([backfill.getAttribute("aria-level"), backfill.getAttribute("aria-posinset"), backfill.getAttribute("aria-setsize")]).toEqual(["3", "2", "2"]);
    // Right on an open worktree goes to its first row.
    items[0]!.focus();
    fireEvent.keyDown(items[0]!, { key: "ArrowRight" });
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^Plan the auth refactor/);
    fireEvent.keyDown(window, { key: "G", code: "KeyG", shiftKey: true, ctrlKey: true });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Project graph" })).toBeNull());
    await screen.findAllByRole("tablist", { name: /^Terminals/ });
    fireEvent.keyDown(window, { key: "G", code: "KeyG", shiftKey: true, ctrlKey: true });
    expect(await screen.findByRole("region", { name: "Project graph" })).toBeTruthy();
    act(() => d.setAgentStatus(g.workers[1]!.id, AgentStatus.NEEDS_INPUT, "Run it?"));
    await waitFor(() => expect(within(main()).getByText(/2 need input/)).toBeTruthy());
  });

  it("opens from the Projects page and comes back after a reload", async () => {
    const s = sample();
    const conn = fakeConnection(s.d);
    conn.connect();
    const view = render(<App connection={conn} />);
    await within(sidebar()).findByText("shop-api");
    openPage("Projects");
    fireEvent.click(await screen.findByRole("button", { name: "shop-api graph: its worktrees, agents and workers" }));
    await screen.findByRole("region", { name: "Project graph" });
    view.unmount();
    const again = fakeConnection(s.d);
    again.connect();
    render(<App connection={again} />);
    expect(await screen.findByRole("region", { name: "Project graph" })).toBeTruthy();
    expect(restoreView({ kind: "graph", projectId: "" })).toBeNull();
  });
});

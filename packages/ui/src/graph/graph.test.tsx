import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { InteractionSource, InteractionVerb } from "@aven/protocol";
import { App } from "../App.js";
import { FakeDaemon, fakeConnection } from "../test/fakeDaemon.js";
import { addGraphSample } from "../test/graphSample.js";
import { main, sidebar } from "../test/nav.js";
import { layout } from "./layout.js";
import { buildGraph } from "./model.js";
import { step } from "./ProjectGraph.js";
import { loadGraphPrefs } from "./viewMode.js";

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

  it("lays out deterministically, left to right by who opened whom, one band per worktree", () => {
    const { d, g, graphOf } = sample();
    const graph = graphOf();
    const order = [...d.worktrees.values()].filter((w) => w.projectId === g.project.id).map((w) => w.id);
    const a = layout(graph.nodes, graph.edges, order);
    const b = layout([...graph.nodes].reverse(), graph.edges, order);
    for (const [id, r] of a.nodes) expect(b.nodes.get(id)).toEqual(r);
    const at = (title: string) => a.nodes.get(graph.nodes.find((n) => n.title === title)!.id)!;
    expect(at("You").x).toBeLessThan(at("Plan the auth refactor across three workers").x);
    expect(at("Plan the auth refactor across three workers").x).toBeLessThan(at("Add OAuth callback").x);
    expect(at("Add OAuth callback").x).toBeLessThan(at("oauth mock server").x);
    expect(a.bands.map((x) => x.worktreeId)).toEqual(order);
    // No two nodes overlap.
    const rects = [...a.nodes.values()];
    for (const r of rects) for (const s of rects) if (r !== s) expect(r.x + r.w <= s.x || s.x + s.w <= r.x || r.y + r.h <= s.y || s.y + s.h <= r.y).toBe(true);
    // Arrow keys: Right follows an edge, Left goes back, Down stays in the column.
    const coord = graph.nodes.find((n) => n.title === "Plan the auth refactor across three workers")!.id;
    expect(step(coord, "ArrowLeft", a.nodes, graph.edges)).toBe("src:you");
    const right = step(coord, "ArrowRight", a.nodes, graph.edges)!;
    expect(graph.edges.some((e) => e.from === coord && e.to === right)).toBe(true);
    const dev = graph.nodes.find((n) => n.title === "pnpm dev")!.id;
    expect(a.nodes.get(step(dev, "ArrowDown", a.nodes, graph.edges)!)!.x).toBe(a.nodes.get(dev)!.x);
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
    const project = await within(sidebar()).findByText("shop-api");
    const row = project.closest("li")!;
    fireEvent.click(within(row).getAllByText("main")[0]!);
    // The coordinator's workers sit beside it in main: several tab groups.
    await screen.findAllByRole("tablist", { name: /^Terminals/ });
    fireEvent.click(within(main()).getAllByRole("radio", { name: "Graph" })[0]!);
    const graph = await screen.findByRole("region", { name: "Project graph" });
    return { ...s, graph };
  }

  it("switches with the segmented control and Mod+Shift+G, remembered per project", async () => {
    const { g, graph } = await openGraph();
    expect(within(graph).getByRole("radio", { name: "Graph" })).toHaveProperty("checked", true);
    expect(loadGraphPrefs(`/${g.project.id}`).mode).toBe("graph");
    // The terminals stay mounted underneath (no restart), hidden.
    expect(document.querySelector(".wt-main.graph-on")).toBeTruthy();
    fireEvent.keyDown(window, { key: "G", code: "KeyG", shiftKey: true, ctrlKey: true });
    await waitFor(() => expect(screen.queryByRole("region", { name: "Project graph" })).toBeNull());
    expect(loadGraphPrefs(`/${g.project.id}`).mode).toBe("terminals");
    fireEvent.keyDown(window, { key: "G", code: "KeyG", shiftKey: true, ctrlKey: true });
    expect(await screen.findByRole("region", { name: "Project graph" })).toBeTruthy();
  });

  it("names nodes with their state and relations; selecting one shows its details and actions", async () => {
    const { graph } = await openGraph();
    const worker = within(graph).getByRole("button", { name: /^Add OAuth callback, Claude Code, needs input/ });
    expect(worker.getAttribute("aria-label")).toContain("worker of Plan the auth refactor across three workers");
    // The one needing input is picked first.
    const details = within(graph).getByRole("complementary", { name: "Add OAuth callback details" });
    expect(within(details).getByText("Allow Bash(pnpm test --filter auth)?")).toBeTruthy();
    expect(within(details).getByRole("button", { name: /Open terminal/ })).toBeTruthy();
    expect(within(details).getByRole("button", { name: /Read screen/ })).toBeTruthy();
    expect(within(details).getByText("Telegram typed into Add OAuth callback")).toBeTruthy();
    fireEvent.click(within(graph).getByRole("button", { name: /^pnpm dev/ }));
    expect(within(graph).getByRole("complementary", { name: "pnpm dev details" })).toBeTruthy();
    // Stop asks first.
    fireEvent.click(within(graph).getByRole("button", { name: /Stop/ }));
    expect(within(graph).getByRole("alertdialog", { name: "Stop" })).toBeTruthy();
    fireEvent.click(within(graph).getByRole("button", { name: "Cancel" }));
    // Arrow keys move along edges; one node is in the Tab order.
    const coord = within(graph).getByRole("button", { name: /^Plan the auth refactor across three workers/ });
    coord.focus();
    fireEvent.keyDown(coord, { key: "ArrowLeft" });
    expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^You/);
    expect(graph.querySelectorAll(".pg-node[tabindex='0']").length).toBe(1);
    // The legend names every edge type.
    expect(within(graph).getByRole("list", { name: "Edge types" }).textContent).toContain("coordinates");
  });

  it("Open terminal goes back to Terminals with that tab in front", async () => {
    const { d, g, graph } = await openGraph();
    fireEvent.click(within(graph).getByRole("button", { name: /^pnpm dev/ }));
    fireEvent.click(within(graph).getByRole("button", { name: /Open terminal/ }));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Project graph" })).toBeNull());
    await screen.findAllByRole("tablist", { name: /^Terminals/ });
    await waitFor(() => expect(document.querySelector(".tab-group.focused [role=tab][aria-selected=true]")?.textContent).toContain("pnpm dev"));
    expect(d.sessions.get(g.dev.id)).toBeTruthy();
  });

  it("has a list alternative as a tree, and a live interaction is announced", async () => {
    const { d, g, graph } = await openGraph();
    fireEvent.click(within(graph).getByRole("button", { name: "Show as a list" }));
    const tree = within(graph).getByRole("tree", { name: "Terminals, agents and sources of the project" });
    expect(within(tree).getAllByRole("treeitem").some((t) => t.textContent?.includes("Fix flaky e2e"))).toBe(true);
    act(() => {
      d.addInteraction({ source: InteractionSource.TELEGRAM, verb: InteractionVerb.TYPED, targetAgentId: g.workers[0]!.id, targetSessionId: g.workers[0]!.sessionId, projectId: g.project.id });
    });
    await waitFor(() => expect(within(graph).getByRole("status").textContent).toBe("Telegram typed into Add OAuth callback"));
  });

  it("filters to this worktree", async () => {
    const { graph } = await openGraph();
    fireEvent.click(within(graph).getByRole("radio", { name: "This worktree" }));
    await waitFor(() => expect(within(graph).queryByRole("button", { name: /^Add OAuth callback/ })).toBeNull());
    expect(within(graph).getByRole("button", { name: /^pnpm dev/ })).toBeTruthy();
  });
});

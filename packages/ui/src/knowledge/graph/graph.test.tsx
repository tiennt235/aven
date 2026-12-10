import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { create } from "@bufbuild/protobuf";
import { GraphNoteSchema, SaveNotesResultSchema, VaultSchema, type GraphNote, type Vault } from "@aven/protocol";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { isExternal } from "../../urls.js";
import { generateVault } from "../../test/graphFixture.js";
import { createSimulation, settle, simData } from "./layout.js";
import {
  backlinks,
  buildGraph,
  filterValues,
  fold,
  ghostId,
  graphSummary,
  localGraph,
  neighbours,
  noteId,
  obsidianUrl,
  projectId,
  searchGraph,
  sourceId,
  sparseLinks,
  tagId,
  type NoteData,
} from "./model.js";
import { KnowledgeGraph, type GraphClient } from "./KnowledgeGraph.js";

const note = (path: string, extra: Partial<NoteData> = {}): NoteData => ({
  path,
  title: path.replace(/\.md$/, "").split("/").pop()!,
  tags: [],
  links: [],
  unresolvedLinks: [],
  source: "",
  project: "",
  kind: "",
  ...extra,
});

// a ↔ b, a → c, c → d, e alone; b links back to a (one edge per pair).
const notes: NoteData[] = [
  note("a.md", { links: ["b.md", "c.md"], tags: ["auth"], project: "aven", kind: "decision", source: "claude-code" }),
  note("b.md", { links: ["a.md"], tags: ["auth", "web"], project: "aven", kind: "pattern", source: "codex" }),
  note("c.md", { links: ["d.md", "missing.md"], unresolvedLinks: ["Ghost note"], project: "dotfiles", kind: "decision", source: "claude-code" }),
  note("d.md", { tags: ["web"], project: "dotfiles" }),
  note("e.md"),
];

beforeAll(() => {
  // jsdom has no 2D context; the canvas draws nothing in tests.
  HTMLCanvasElement.prototype.getContext = (() => null) as never;
});

describe("graph model", () => {
  it("counts degree as distinct neighbours, one edge per linked pair", () => {
    const g = buildGraph(notes);
    expect(g.nodes.map((n) => [n.id, n.degree])).toEqual([
      ["n:a.md", 2],
      ["n:b.md", 1],
      ["n:c.md", 2],
      ["n:d.md", 1],
      ["n:e.md", 0],
    ]);
    expect(g.edges).toHaveLength(3);
    expect(g.edges.every((e) => e.kind === "link")).toBe(true);
  });

  it("filters by project, tag and kind, dropping edges to filtered-out notes", () => {
    expect(buildGraph(notes, { project: "aven" }).nodes.map((n) => n.id)).toEqual(["n:a.md", "n:b.md"]);
    expect(buildGraph(notes, { tag: "web" }).nodes.map((n) => n.id)).toEqual(["n:b.md", "n:d.md"]);
    expect(buildGraph(notes, { tag: "web" }).edges).toEqual([]);
    const decisions = buildGraph(notes, { kind: "decision" });
    expect(decisions.nodes.map((n) => n.id)).toEqual(["n:a.md", "n:c.md"]);
    expect(decisions.edges).toEqual([{ source: "n:a.md", target: "n:c.md", kind: "link" }]);
    expect(buildGraph(notes, { project: "aven", kind: "pattern" }).nodes.map((n) => n.id)).toEqual(["n:b.md"]);
  });

  it("adds tag, source and unresolved nodes only when asked", () => {
    const g = buildGraph(notes, { showTags: true, showSources: true, showUnresolved: true });
    expect(g.byId.get(tagId("auth"))).toMatchObject({ kind: "tag", label: "#auth", degree: 2 });
    expect(g.byId.get(projectId("aven"))).toMatchObject({ kind: "project", degree: 2 });
    expect(g.byId.get(sourceId("claude-code"))).toMatchObject({ kind: "source", degree: 2 });
    expect(g.byId.get(ghostId("Ghost note"))).toMatchObject({ kind: "ghost", degree: 1 });
    expect(new Set(g.edges.map((e) => e.kind))).toEqual(new Set(["link", "tag", "source", "unresolved"]));
    // A resolved-looking path with no note is not an edge.
    expect(g.byId.has(noteId("missing.md"))).toBe(false);
    // Note degree now counts the extra nodes too.
    expect(g.byId.get(noteId("a.md"))!.degree).toBe(2 + 1 + 2);
  });

  it("calls a vault sparse when fewer than half its notes have a link", () => {
    const n = (path: string, links: string[] = []) => ({ path, title: path, tags: [], links, unresolvedLinks: [], source: "", project: "", kind: "" });
    expect(sparseLinks([n("a.md", ["b.md"]), n("b.md"), n("c.md"), n("d.md"), n("e.md")])).toBe(true);
    expect(sparseLinks([n("a.md", ["b.md"]), n("b.md", ["c.md"]), n("c.md"), n("d.md")])).toBe(false);
    expect(sparseLinks([n("a.md", ["missing.md", "a.md"]), n("b.md")])).toBe(true);
    expect(sparseLinks([n("a.md")])).toBe(false);
  });

  it("gives neighbour sets in both directions", () => {
    const g = buildGraph(notes);
    expect(neighbours(g, noteId("a.md"))).toEqual(new Set(["n:b.md", "n:c.md"]));
    expect(neighbours(g, noteId("d.md"))).toEqual(new Set(["n:c.md"]));
    expect(neighbours(g, noteId("e.md")).size).toBe(0);
    expect(neighbours(g, "n:nope").size).toBe(0);
  });

  it("cuts a local graph at depth 1 or 2, keeping only edges inside it", () => {
    const g = buildGraph(notes);
    const d1 = localGraph(g, noteId("b.md"), 1);
    expect(d1.nodes.map((n) => n.id)).toEqual(["n:a.md", "n:b.md"]);
    expect(d1.byId.get("n:a.md")!.degree).toBe(1);
    const d2 = localGraph(g, noteId("b.md"), 2);
    expect(d2.nodes.map((n) => n.id)).toEqual(["n:a.md", "n:b.md", "n:c.md"]);
    expect(d2.edges).toHaveLength(2);
    expect(localGraph(g, noteId("e.md"), 2).nodes.map((n) => n.id)).toEqual(["n:e.md"]);
    expect(localGraph(g, "n:nope", 2).nodes).toEqual([]);
    // Around a project (the worktree Knowledge panel): its notes and theirs.
    const p = localGraph(buildGraph(notes, { showSources: true }), projectId("dotfiles"), 1);
    expect(p.nodes.map((n) => n.id).sort()).toEqual(["n:c.md", "n:d.md", "p:dotfiles"]);
  });

  it("searches labels and paths, ignoring case and Vietnamese diacritics", () => {
    const g = buildGraph([note("Ghi chú/Lỗi đăng nhập.md", { title: "Lỗi đăng nhập" }), note("x/Retry.md")]);
    expect(searchGraph(g, "loi dang")).toEqual(["n:Ghi chú/Lỗi đăng nhập.md"]);
    expect(searchGraph(g, "ĐĂNG")).toEqual(["n:Ghi chú/Lỗi đăng nhập.md"]);
    expect(searchGraph(g, "ghi chu")).toEqual(["n:Ghi chú/Lỗi đăng nhập.md"]);
    expect(searchGraph(g, "RETRY")).toEqual(["n:x/Retry.md"]);
    expect(searchGraph(g, "  ")).toEqual([]);
    expect(fold("Đồng bộ")).toBe("dong bo");
  });

  it("lists filter values, backlinks and a summary", () => {
    expect(filterValues(notes)).toEqual({ projects: ["aven", "dotfiles"], tags: ["auth", "web"], kinds: ["decision", "pattern"] });
    expect(backlinks(notes).get("a.md")).toEqual(["b.md"]);
    expect(backlinks(notes).get("c.md")).toEqual(["a.md"]);
    expect(graphSummary(buildGraph(notes, { showTags: true }))).toBe(
      "Knowledge graph: 5 notes, 3 links, 2 tags. The list view has the same notes.",
    );
  });
});

describe("obsidianUrl", () => {
  it("names the vault by its folder and encodes spaces, unicode and Vietnamese", () => {
    expect(obsidianUrl("/home/dev/.aven/vaults/team-notes", "Inbox/Retry budgets.md")).toBe(
      "obsidian://open?vault=team-notes&file=Inbox%2FRetry%20budgets.md",
    );
    expect(obsidianUrl("/Users/me/Ghi chú/", "Dự án/Lỗi đăng nhập.md")).toBe(
      "obsidian://open?vault=Ghi%20ch%C3%BA&file=D%E1%BB%B1%20%C3%A1n%2FL%E1%BB%97i%20%C4%91%C4%83ng%20nh%E1%BA%ADp.md",
    );
    expect(obsidianUrl("C:\\Users\\me\\Brain", "a&b=c #1?.md")).toBe("obsidian://open?vault=Brain&file=a%26b%3Dc%20%231%3F.md");
    // Round trip, and the open-external allow-list accepts it.
    const u = new URL(obsidianUrl("/v/Ghi chú", "Dự án/Lỗi đăng nhập.md"));
    expect(u.searchParams.get("vault")).toBe("Ghi chú");
    expect(u.searchParams.get("file")).toBe("Dự án/Lỗi đăng nhập.md");
    expect(isExternal(u.toString())).toBe(true);
  });
});

describe("5k-note vault", () => {
  it("builds and settles the layout off screen", () => {
    const vault = generateVault(5000);
    const t0 = performance.now();
    const g = buildGraph(vault, { showTags: true, showSources: true });
    const build = performance.now() - t0;
    expect(g.nodes.filter((n) => n.kind === "note")).toHaveLength(5000);
    expect(g.edges.length).toBeGreaterThan(5000);
    const { nodes, links } = simData(g, new Map());
    const sim = createSimulation(nodes, links);
    const t1 = performance.now();
    settle(sim);
    const layout = performance.now() - t1;
    expect(sim.alpha()).toBeLessThan(sim.alphaMin());
    expect(nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))).toBe(true);
    console.info(`5k vault: build ${build.toFixed(0)} ms, settle ${layout.toFixed(0)} ms (${nodes.length} nodes, ${links.length} edges)`);
  }, 90_000); // seconds of layout in jsdom; the full suite runs it beside the Go tests
});

function vault(extra: { name?: string; path?: string } = {}): Vault {
  return create(VaultSchema, { id: "v1", name: "team-notes", path: "/home/dev/.aven/vaults/team notes", ...extra });
}

function client(graph: NoteData[], vaults: Vault[] = [vault()]): GraphClient & { getVaultGraph: ReturnType<typeof vi.fn> } {
  return {
    listVaults: vi.fn(async () => vaults),
    getVaultGraph: vi.fn(async () => graph.map((n) => create(GraphNoteSchema, n)) as GraphNote[]),
  } as never;
}

describe("KnowledgeGraph", () => {
  it("lists the notes; arrows move between rows and Enter opens the details", async () => {
    render(<KnowledgeGraph client={client(notes)} />);
    await screen.findByRole("img", { name: /Knowledge graph: 5 notes, 3 links/ });
    fireEvent.click(screen.getByRole("tab", { name: "List" }));
    const list = screen.getByRole("list", { name: "Notes, 5" });
    const rows = within(list).getAllByRole("button");
    expect(rows.map((r) => r.querySelector(".kg-row-title")!.textContent)).toEqual(["a", "b", "c", "d", "e"]);
    expect(rows.map((r) => r.tabIndex)).toEqual([0, -1, -1, -1, -1]);
    rows[0]!.focus();
    fireEvent.keyDown(rows[0]!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rows[1]);
    fireEvent.keyDown(rows[1]!, { key: "End" });
    expect(document.activeElement).toBe(rows[4]);
    fireEvent.keyDown(rows[4]!, { key: "Home" });
    expect(document.activeElement).toBe(rows[0]);
    fireEvent.keyDown(rows[0]!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(rows[0]);
    // Enter on a focused button clicks it.
    fireEvent.click(rows[2]!);
    const detail = screen.getByRole("complementary", { name: "Note: c" });
    expect(within(detail).getByText("c.md")).toBeTruthy();
    expect(within(within(detail).getByRole("region", { name: "Links out" })).getByRole("button", { name: "d" })).toBeTruthy();
    expect(within(within(detail).getByRole("region", { name: "Links in" })).getByRole("button", { name: "a" })).toBeTruthy();
    expect(within(detail).getByText("[[Ghost note]]")).toBeTruthy();
    expect(screen.getByRole("button", { name: /^c, c\.md,/ }).getAttribute("aria-current")).toBe("true");
    // Following a link selects that note.
    fireEvent.click(within(detail).getByRole("button", { name: "a" }));
    expect(screen.getByRole("complementary", { name: "Note: a" })).toBeTruthy();
  });

  it("shows tag edges by default when the vault has few links, until the user sets them", async () => {
    const sparse: NoteData[] = ["a", "b", "c", "d"].map((p) => ({ path: `${p}.md`, title: p, tags: ["markets"], links: [], unresolvedLinks: [], source: "", project: "", kind: "" }));
    render(<KnowledgeGraph client={client(sparse)} />);
    await screen.findByRole("img", { name: /4 notes, 0 links, 1 tag/ });
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    const tags = screen.getByRole("checkbox", { name: "Tags" }) as HTMLInputElement;
    expect(tags.checked).toBe(true);
    fireEvent.click(tags);
    expect(tags.checked).toBe(false);
    // A linked vault starts without them.
    cleanup();
    render(<KnowledgeGraph client={client(notes)} />);
    await screen.findByRole("img");
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    expect((screen.getByRole("checkbox", { name: "Tags" }) as HTMLInputElement).checked).toBe(false);
  });

  it("shares search and filters between the list and the canvas", async () => {
    render(<KnowledgeGraph client={client(notes)} />);
    await screen.findByRole("img");
    // Search, Filters, Graph / List: the selects and toggles live in the Filters popover.
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: "aven" } });
    expect(screen.getByRole("img").getAttribute("aria-label")).toMatch(/^Knowledge graph: 2 notes, 1 link\b/);
    expect(screen.getByRole("button", { name: "Filters, 1 on" })).toBeTruthy();
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: "" } });
    fireEvent.change(screen.getByRole("searchbox", { name: "Search notes" }), { target: { value: "D" } });
    expect(screen.getByRole("status").textContent).toBe("1 match");
    fireEvent.click(screen.getByRole("tab", { name: "List" }));
    expect(within(screen.getByRole("list", { name: "Notes, 1" })).getByText("d")).toBeTruthy();
    // Enter in search selects the first match.
    fireEvent.keyDown(screen.getByRole("searchbox", { name: "Search notes" }), { key: "Enter" });
    expect(screen.getByRole("complementary", { name: "Note: d" })).toBeTruthy();
    fireEvent.click(screen.getByRole("checkbox", { name: "Tags" }));
    fireEvent.click(screen.getByRole("tab", { name: "Graph" }));
    expect(screen.getByRole("img", { name: /Knowledge graph/ }).getAttribute("aria-label")).toMatch(/2 tags/);
  });

  it("opens a note in Obsidian through openExternal, with the vault folder's name", async () => {
    const open = vi.fn();
    render(<KnowledgeGraph client={client(notes)} openExternal={open} />);
    await screen.findByRole("img");
    fireEvent.click(screen.getByRole("tab", { name: "List" }));
    fireEvent.click(screen.getByRole("button", { name: /^a, a\.md,/ }));
    fireEvent.click(screen.getByRole("button", { name: "Open in Obsidian" }));
    expect(open).toHaveBeenCalledWith("obsidian://open?vault=team%20notes&file=a.md");
  });

  it("exports the shown notes to a canvas at their layout positions", async () => {
    const c = client(notes) as unknown as GraphClient & { exportGraphCanvas: ReturnType<typeof vi.fn> };
    c.exportGraphCanvas = vi.fn(async () => create(SaveNotesResultSchema, { commitSha: "fedcba9876543210", paths: ["Aven/Graph 2026-12-09.canvas"] }));
    render(<KnowledgeGraph client={c} />);
    await screen.findByRole("img");
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.change(screen.getByRole("combobox", { name: "Project" }), { target: { value: "aven" } });
    fireEvent.click(screen.getByRole("button", { name: "Export to Canvas" }));
    expect((await screen.findByText(/Saved/)).textContent).toBe("Saved Graph 2026-12-09.canvas · fedcba9");
    const req = c.exportGraphCanvas.mock.calls[0]![0];
    expect(req.vaultId).toBe(vault().id);
    expect(req.positions.map((p: { path: string }) => p.path).sort()).toEqual(["a.md", "b.md"]);
    expect(req.positions.every((p: { x: number; y: number }) => Number.isFinite(p.x) && Number.isFinite(p.y))).toBe(true);
    // The list view has no layout: a grid of the shown notes.
    fireEvent.click(screen.getByRole("tab", { name: "List" }));
    fireEvent.click(screen.getByRole("button", { name: "Export to Canvas" }));
    await waitFor(() => expect(c.exportGraphCanvas).toHaveBeenCalledTimes(2));
    expect(c.exportGraphCanvas.mock.calls[1]![0].positions).toEqual([
      { path: "a.md", x: 0, y: 0 },
      { path: "b.md", x: 1, y: 0 },
    ]);
  });

  it("previews the selected note's text from the vault's working copy", async () => {
    const readFile = vi.fn(async () => ({ data: new TextEncoder().encode("---\nkind: decision\n---\n# A\n\nBody of a.") }));
    const c = { ...client(notes), readFile } as unknown as GraphClient;
    render(<KnowledgeGraph client={c} />);
    await screen.findByRole("img");
    fireEvent.click(screen.getByRole("tab", { name: "List" }));
    fireEvent.click(screen.getByRole("button", { name: /^a, a\.md,/ }));
    const text = await screen.findByRole("region", { name: "Note text" });
    expect(await within(text).findByText("Body of a.")).toBeTruthy();
    expect(within(text).queryByText(/kind: decision/)).toBeNull();
    expect(readFile).toHaveBeenCalledWith({ path: "/home/dev/.aven/vaults/team notes/a.md", length: 65536 });
  });

  it("hides Export to Canvas when the client cannot export", async () => {
    render(<KnowledgeGraph client={client(notes)} />);
    await screen.findByRole("img");
    expect(screen.queryByRole("button", { name: "Export to Canvas" })).toBeNull();
  });

  it("hides Open in Obsidian on web and phone clients (no openExternal)", async () => {
    render(<KnowledgeGraph client={client(notes)} />);
    await screen.findByRole("img");
    fireEvent.click(screen.getByRole("tab", { name: "List" }));
    fireEvent.click(screen.getByRole("button", { name: /^a, a\.md,/ }));
    expect(screen.getByRole("complementary", { name: "Note: a" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Open in Obsidian" })).toBeNull();
  });

  it("says when no vault is connected, when it has no notes, and when reading fails", async () => {
    const { unmount } = render(<KnowledgeGraph client={client(notes, [])} />);
    expect(await screen.findByText("No vault connected")).toBeTruthy();
    unmount();
    const r2 = render(<KnowledgeGraph client={client([])} />);
    expect(await screen.findByText("team-notes has no notes yet")).toBeTruthy();
    r2.unmount();
    const bad = client(notes);
    bad.getVaultGraph.mockRejectedValueOnce(new Error("vault folder is gone"));
    render(<KnowledgeGraph client={bad} />);
    expect((await screen.findByRole("alert")).textContent).toMatch(/Could not read team-notes: vault folder is gone/);
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("img", { name: /5 notes/ })).toBeTruthy();
  });
});

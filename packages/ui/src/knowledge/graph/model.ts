import type { GraphNote } from "@aven/protocol";

/**
 * The knowledge graph as nodes and edges, built from get_vault_graph.
 * Notes link to notes with [[wikilinks]] (solid edges). Optional extra
 * nodes, like Obsidian's: tags (dotted edges), sources (the note's project
 * and the session kind that wrote it; dashed edges) and unresolved link
 * targets ("ghost" notes).
 */
export type NodeKind = "note" | "tag" | "project" | "source" | "ghost";
export type EdgeKind = "link" | "tag" | "source" | "unresolved";

/** The plain fields of a GraphNote; tests and fixtures pass these. */
export type NoteData = Pick<GraphNote, "path" | "title" | "tags" | "links" | "unresolvedLinks" | "source" | "project" | "kind">;

export interface GraphNode {
  id: string;
  kind: NodeKind;
  label: string;
  /** Set on note nodes. */
  note?: NoteData;
  /** Distinct neighbours in this graph. */
  degree: number;
}

export interface GraphEdge {
  source: string;
  target: string;
  kind: EdgeKind;
}

export interface Graph {
  nodes: GraphNode[];
  edges: GraphEdge[];
  byId: Map<string, GraphNode>;
  /** Neighbour ids of every node (edges are undirected here). */
  adjacent: Map<string, Set<string>>;
}

export interface GraphFilters {
  /** Only notes of this project; "" = all. */
  project: string;
  tag: string;
  kind: string;
}

export interface GraphOptions extends GraphFilters {
  showTags: boolean;
  showSources: boolean;
  showUnresolved: boolean;
}

export const DEFAULT_OPTIONS: GraphOptions = {
  project: "",
  tag: "",
  kind: "",
  showTags: false,
  showSources: false,
  showUnresolved: false,
};

export const noteId = (path: string) => `n:${path}`;
export const tagId = (tag: string) => `t:${tag}`;
export const projectId = (project: string) => `p:${project}`;
export const sourceId = (source: string) => `s:${source}`;
export const ghostId = (title: string) => `u:${title}`;

/**
 * A vault where fewer than half the notes have a resolved link: the graph
 * shows tag edges by default there, so related notes still sit together.
 */
export function sparseLinks(notes: readonly NoteData[]): boolean {
  if (notes.length < 2) return false;
  const paths = new Set(notes.map((n) => n.path));
  const linked = new Set<string>();
  for (const n of notes)
    for (const l of n.links)
      if (paths.has(l) && l !== n.path) {
        linked.add(n.path);
        linked.add(l);
      }
  return linked.size * 2 < notes.length;
}

/** Notes that pass the project, tag and kind filters. */
export function filterNotes(notes: readonly NoteData[], f: GraphFilters): NoteData[] {
  return notes.filter(
    (n) => (!f.project || n.project === f.project) && (!f.tag || n.tags.includes(f.tag)) && (!f.kind || n.kind === f.kind),
  );
}

/** The graph of the notes that pass the filters, with the optional node kinds the options turn on. */
export function buildGraph(notes: readonly NoteData[], options: Partial<GraphOptions> = {}): Graph {
  const o = { ...DEFAULT_OPTIONS, ...options };
  const kept = filterNotes(notes, o);
  const nodes: GraphNode[] = [];
  const byId = new Map<string, GraphNode>();
  const edges: GraphEdge[] = [];
  const adjacent = new Map<string, Set<string>>();
  const pairs = new Set<string>();

  const node = (id: string, kind: NodeKind, label: string, note?: NoteData) => {
    let n = byId.get(id);
    if (!n) {
      n = { id, kind, label, degree: 0, ...(note ? { note } : {}) };
      byId.set(id, n);
      nodes.push(n);
      adjacent.set(id, new Set());
    }
    return n;
  };
  const edge = (a: string, b: string, kind: EdgeKind) => {
    if (a === b) return;
    // One edge per pair: A→B and B→A draw as one line, like Obsidian.
    const key = a < b ? `${a}\0${b}` : `${b}\0${a}`;
    if (pairs.has(key)) return;
    pairs.add(key);
    edges.push({ source: a, target: b, kind });
    adjacent.get(a)!.add(b);
    adjacent.get(b)!.add(a);
  };

  for (const n of kept) node(noteId(n.path), "note", n.title || basename(n.path), n);
  for (const n of kept) {
    const id = noteId(n.path);
    for (const l of n.links) if (byId.has(noteId(l))) edge(id, noteId(l), "link");
    if (o.showUnresolved) for (const u of n.unresolvedLinks) edge(id, node(ghostId(u), "ghost", u).id, "unresolved");
    if (o.showTags) for (const t of n.tags) edge(id, node(tagId(t), "tag", `#${t}`).id, "tag");
    if (o.showSources) {
      if (n.project) edge(id, node(projectId(n.project), "project", n.project).id, "source");
      if (n.source) edge(id, node(sourceId(n.source), "source", n.source).id, "source");
    }
  }
  for (const n of nodes) n.degree = adjacent.get(n.id)!.size;
  return { nodes, edges, byId, adjacent };
}

/** Ids next to id; empty for an unknown id. */
export function neighbours(g: Graph, id: string): Set<string> {
  return g.adjacent.get(id) ?? new Set();
}

/** The part of g within depth steps of center (center included); empty when center is not in g. */
export function localGraph(g: Graph, center: string, depth: number): Graph {
  if (!g.byId.has(center)) return { nodes: [], edges: [], byId: new Map(), adjacent: new Map() };
  const dist = new Map<string, number>([[center, 0]]);
  let frontier = [center];
  for (let d = 1; d <= depth && frontier.length; d++) {
    const next: string[] = [];
    for (const id of frontier)
      for (const m of neighbours(g, id))
        if (!dist.has(m)) {
          dist.set(m, d);
          next.push(m);
        }
    frontier = next;
  }
  const byId = new Map<string, GraphNode>();
  const adjacent = new Map<string, Set<string>>();
  const nodes = g.nodes.filter((n) => dist.has(n.id)).map((n) => ({ ...n }));
  for (const n of nodes) {
    byId.set(n.id, n);
    adjacent.set(n.id, new Set());
  }
  const edges = g.edges.filter((e) => dist.has(e.source) && dist.has(e.target));
  for (const e of edges) {
    adjacent.get(e.source)!.add(e.target);
    adjacent.get(e.target)!.add(e.source);
  }
  for (const n of nodes) n.degree = adjacent.get(n.id)!.size;
  return { nodes, edges, byId, adjacent };
}

/** Ids of the nodes whose label or note path contains q (case and accents ignored); empty for an empty query. */
export function searchGraph(g: Graph, q: string): string[] {
  const needle = fold(q.trim());
  if (!needle) return [];
  // The path without ".md", or every note would match "m" and "d".
  return g.nodes
    .filter((n) => fold(n.label).includes(needle) || (n.note && fold(n.note.path.replace(/\.md$/i, "")).includes(needle)))
    .map((n) => n.id);
}

/** Lowercase without diacritics, so "dang" finds "Đăng" and "cafe" finds "café". */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").replace(/đ/g, "d").replace(/Đ/g, "D").toLowerCase();
}

/** Values the filters offer, sorted. */
export function filterValues(notes: readonly NoteData[]): { projects: string[]; tags: string[]; kinds: string[] } {
  const p = new Set<string>();
  const t = new Set<string>();
  const k = new Set<string>();
  for (const n of notes) {
    if (n.project) p.add(n.project);
    if (n.kind) k.add(n.kind);
    for (const x of n.tags) t.add(x);
  }
  const sort = (s: Set<string>) => [...s].sort((a, b) => a.localeCompare(b));
  return { projects: sort(p), tags: sort(t), kinds: sort(k) };
}

/** Paths of the notes that link to each note, over the whole vault. */
export function backlinks(notes: readonly NoteData[]): Map<string, string[]> {
  const m = new Map<string, string[]>();
  for (const n of notes)
    for (const l of n.links) {
      if (l === n.path) continue;
      const list = m.get(l) ?? [];
      list.push(n.path);
      m.set(l, list);
    }
  return m;
}

/** One sentence for the canvas's accessible name. */
export function graphSummary(g: Graph): string {
  const count = (k: NodeKind) => g.nodes.filter((n) => n.kind === k).length;
  const links = g.edges.filter((e) => e.kind === "link").length;
  const parts = [plural(count("note"), "note"), plural(links, "link")];
  const tags = count("tag");
  const sources = count("project") + count("source");
  const ghosts = count("ghost");
  if (tags) parts.push(plural(tags, "tag"));
  if (sources) parts.push(plural(sources, "source"));
  if (ghosts) parts.push(plural(ghosts, "unresolved link target"));
  return `Knowledge graph: ${parts.join(", ")}. The list view has the same notes.`;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? "" : "s"}`;
}

export function basename(path: string): string {
  const b = path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path;
  return b.replace(/\.md$/i, "");
}

/**
 * Obsidian's "open a note" URL. Obsidian names a vault after its folder,
 * so vault is the folder's base name, not Aven's vault name.
 */
export function obsidianUrl(vaultPath: string, notePath: string): string {
  const folder = vaultPath.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
  return `obsidian://open?vault=${encodeURIComponent(folder)}&file=${encodeURIComponent(notePath)}`;
}

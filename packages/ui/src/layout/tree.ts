/**
 * The worktree main area as a layout tree: a leaf is a tab group (its own
 * strip and the tab in front), an inner node splits its children side by
 * side ("row") or stacked ("column") with a size for each. Pure functions;
 * WorktreeView keeps one value per worktree (useLayout.ts) and renders it
 * (SplitView.tsx).
 *
 * Tabs are keys: "s:<session id>" for a terminal or agent session,
 * "f:<path>" for a file or diff tab.
 */

export type TabKey = string;

export interface Group {
  kind: "group";
  id: string;
  tabs: TabKey[];
  /** The tab in front; null only while the group is empty (the one group of a worktree with no tabs). */
  active: TabKey | null;
}

export interface Split {
  kind: "split";
  id: string;
  /** row: children side by side (a horizontal split); column: stacked (a vertical split). */
  dir: "row" | "column";
  children: Node[];
  /** Fractions of the split, one per child, summing to 1. */
  sizes: number[];
}

export type Node = Group | Split;

export interface Layout {
  root: Node;
  /** The group new tabs open into and the keyboard acts on. */
  focused: string;
}

/** Where a tab lands beside a group. */
export type Side = "left" | "right" | "top" | "bottom";
/** A direction between groups (keyboard and the tab menu). */
export type Dir = "left" | "right" | "up" | "down";

export const sideOfDir: Record<Dir, Side> = { left: "left", right: "right", up: "top", down: "bottom" };

export const sessionKey = (id: string): TabKey => `s:${id}`;
export const fileKey = (path: string): TabKey => `f:${path}`;
export function parseKey(k: TabKey): { kind: "session" | "file"; id: string } {
  return { kind: k.startsWith("s:") ? "session" : "file", id: k.slice(2) };
}

export function single(tabs: TabKey[] = [], id = "g1"): Layout {
  return { root: { kind: "group", id, tabs: [...tabs], active: tabs.at(-1) ?? null }, focused: id };
}

/** Every group, in reading order (left to right, top to bottom within each split). */
export function groups(l: Layout | Node): Group[] {
  const n = "root" in l ? l.root : l;
  return n.kind === "group" ? [n] : n.children.flatMap((c) => groups(c));
}

export function findGroup(l: Layout, id: string): Group | undefined {
  return groups(l).find((g) => g.id === id);
}

export function groupOf(l: Layout, key: TabKey): Group | undefined {
  return groups(l).find((g) => g.tabs.includes(key));
}

export function focusedGroup(l: Layout): Group {
  return findGroup(l, l.focused) ?? groups(l)[0]!;
}

/** The tab in front of the focused group: what the rest of the app calls the active tab. */
export function focusedTab(l: Layout): TabKey | null {
  return focusedGroup(l).active;
}

function allIds(n: Node): string[] {
  return n.kind === "group" ? [n.id] : [n.id, ...n.children.flatMap(allIds)];
}

/** A fresh node id ("g" for groups, "n" for splits). */
export function newId(l: Layout, prefix: "g" | "n"): string {
  const used = new Set(allIds(l.root));
  let max = 0;
  for (const id of used) {
    const m = /^[a-z](\d+)$/.exec(id);
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `${prefix}${max + 1}`;
}

function mapNode(n: Node, fn: (g: Group) => Node): Node {
  if (n.kind === "group") return fn(n);
  return { ...n, children: n.children.map((c) => mapNode(c, fn)) };
}

function mapGroup(l: Layout, id: string, fn: (g: Group) => Node): Layout {
  return { ...l, root: mapNode(l.root, (g) => (g.id === id ? fn(g) : g)) };
}

function evenSizes(n: number): number[] {
  return Array.from({ length: n }, () => 1 / n);
}

function scaled(sizes: number[]): number[] {
  // A broken size (zero, negative, NaN) gets an even share before scaling.
  const ok = sizes.map((s) => (Number.isFinite(s) && s > 0 ? s : 1 / sizes.length));
  const sum = ok.reduce((a, b) => a + b, 0);
  return ok.map((s) => s / sum);
}

/**
 * Removes empty groups (all but a last one), collapses splits with one child
 * into that child, flattens a split into a parent of the same direction, and
 * keeps sizes summing to 1. When the focused group goes, focus moves to the
 * group nearest where it was.
 */
function collapse(l: Layout): Layout {
  let focused = l.focused;
  const order = groups(l).map((g) => g.id);
  const gone: string[] = [];
  const walk = (n: Node): Node | null => {
    if (n.kind === "group") {
      if (n.tabs.length > 0) return n;
      gone.push(n.id);
      return null;
    }
    const kids: Node[] = [];
    const sizes: number[] = [];
    n.children.forEach((c, i) => {
      const w = walk(c);
      if (!w) return;
      const s = n.sizes[i] ?? 1 / n.children.length;
      if (w.kind === "split" && w.dir === n.dir) {
        // Same direction: its children become ours, sharing its size.
        w.children.forEach((cc, j) => {
          kids.push(cc);
          sizes.push(s * (w.sizes[j] ?? 1 / w.children.length));
        });
      } else {
        kids.push(w);
        sizes.push(s);
      }
    });
    if (kids.length === 0) return null;
    if (kids.length === 1) return kids[0]!;
    const next = scaled(sizes);
    // Unchanged sizes keep their exact values, so normalize stays idempotent.
    return { ...n, children: kids, sizes: next.every((s, i) => Math.abs(s - (sizes[i] ?? 0)) < 1e-12) ? sizes : next };
  };
  const root = walk(l.root);
  if (!root) {
    // Nothing left: one empty group, keeping the focused group's id.
    const id = order.includes(focused) ? focused : (order[0] ?? "g1");
    return { root: { kind: "group", id, tabs: [], active: null }, focused: id };
  }
  const left = groups(root).map((g) => g.id);
  if (!left.includes(focused)) {
    // Nearest surviving group in reading order: the one before it, else after.
    const at = order.indexOf(focused);
    const before = order.slice(0, Math.max(0, at)).reverse().find((id) => left.includes(id));
    const after = order.slice(at + 1).find((id) => left.includes(id));
    focused = before ?? after ?? left[0]!;
  }
  return { root, focused };
}

/** How normalize places new tabs that an agent opened (placeChild). */
export interface Placement {
  /** The tab that asked for this one, when it should open beside it. */
  parentOf: (key: TabKey) => TabKey | undefined;
  space?: Space;
  /** The room is not measured yet: the layout is shown but not kept, so the first one kept has had the room check. */
  measuring?: boolean;
}

/**
 * Brings a layout in line with the tabs that exist: keys that are gone drop
 * out (the tab beside a removed active tab comes to front), a key in two
 * groups stays in the first, new keys open in the focused group (or, with
 * `place`, beside their parent: placeChild), empty groups go and their
 * splits collapse. Idempotent.
 */
export function normalize(l: Layout, existing: readonly TabKey[], place?: Placement): Layout {
  const have = new Set(existing);
  const seen = new Set<TabKey>();
  let next: Layout = {
    ...l,
    root: mapNode(l.root, (g) => {
      const tabs = g.tabs.filter((k) => have.has(k) && !seen.has(k) && (seen.add(k), true));
      return { ...g, tabs, active: frontAfter(g, tabs) };
    }),
  };
  if (!findGroup(next, next.focused)) next = { ...next, focused: groups(next)[0]!.id };
  const missing = existing.filter((k) => !seen.has(k));
  // Children first meet the layout here: in order (oldest first), so a parent is placed before its children.
  if (missing.length === 0) return collapse(next);
  if (!place || !missing.some((k) => place.parentOf(k) !== undefined)) {
    next = mapGroup(next, next.focused, (g) => ({ ...g, tabs: [...g.tabs, ...missing], active: g.active ?? missing.at(-1)! }));
    return collapse(next);
  }
  // One at a time, oldest first, but a parent always before its children (a resumed agent's session is newer
  // than the terminals it opened before): each child lands where it would have opened live.
  next = collapse(next);
  let plain: TabKey | undefined;
  for (const k of parentsFirst(missing, place.parentOf)) {
    const parent = place.parentOf(k);
    if (parent !== undefined && groupOf(next, parent)) {
      const siblings = existing.filter((s) => s !== k && place.parentOf(s) === parent);
      next = placeChild(next, parent, k, siblings, place.space, place.parentOf);
      continue;
    }
    plain = k;
    next = mapGroup(next, next.focused, (g) => ({ ...g, tabs: [...g.tabs, k] }));
  }
  if (plain) next = mapGroup(next, next.focused, (g) => ({ ...g, active: g.active ?? plain }));
  return collapse(next);
}

/** `keys` in order, except that a key's parent (when also in `keys`) comes before it. */
function parentsFirst(keys: readonly TabKey[], parentOf: (k: TabKey) => TabKey | undefined): TabKey[] {
  const pending = new Set(keys);
  const out: TabKey[] = [];
  const visit = (k: TabKey, path: Set<TabKey>) => {
    if (!pending.has(k) || path.has(k)) return;
    path.add(k);
    const parent = parentOf(k);
    if (parent !== undefined) visit(parent, path);
    if (pending.delete(k)) out.push(k);
  };
  for (const k of keys) visit(k, new Set());
  return out;
}

/** The tab in front after the group's tabs became `tabs`: the same one, else its neighbour. */
function frontAfter(g: Group, tabs: TabKey[]): TabKey | null {
  if (g.active && tabs.includes(g.active)) return g.active;
  if (tabs.length === 0) return null;
  const at = g.active ? g.tabs.indexOf(g.active) : -1;
  if (at < 0) return tabs.at(-1)!;
  // The tab that was after it, else the one before.
  const after = g.tabs.slice(at + 1).find((k) => tabs.includes(k));
  return after ?? g.tabs.slice(0, at).reverse().find((k) => tabs.includes(k)) ?? tabs.at(-1)!;
}

export function focus(l: Layout, groupId: string): Layout {
  if (l.focused === groupId || !findGroup(l, groupId)) return l;
  return { ...l, focused: groupId };
}

/** Brings key to front in its group and focuses that group. */
export function activate(l: Layout, key: TabKey): Layout {
  const g = groupOf(l, key);
  if (!g) return l;
  if (g.active === key && l.focused === g.id) return l;
  return { ...mapGroup(l, g.id, (x) => ({ ...x, active: key })), focused: g.id };
}

function removeKey(l: Layout, key: TabKey): Layout {
  return { ...l, root: mapNode(l.root, (g) => (g.tabs.includes(key) ? { ...g, tabs: g.tabs.filter((k) => k !== key), active: frontAfter(g, g.tabs.filter((k) => k !== key)) } : g)) };
}

/**
 * Moves key into group `to` at index (the end when omitted), in front and
 * focused. Within one group it reorders. The group it left collapses when
 * empty.
 */
export function moveTab(l: Layout, key: TabKey, to: string, index?: number): Layout {
  const from = groupOf(l, key);
  const target = findGroup(l, to);
  if (!from || !target) return l;
  let at = index ?? target.tabs.length;
  if (from.id === to) {
    const cur = from.tabs.indexOf(key);
    if (at > cur) at -= 1;
    if (at === cur && from.active === key && l.focused === to) return l;
  }
  const removed = removeKey(l, key);
  const placed = mapGroup(removed, to, (g) => {
    const tabs = [...g.tabs];
    tabs.splice(Math.max(0, Math.min(at, tabs.length)), 0, key);
    return { ...g, tabs, active: key };
  });
  return collapse({ ...placed, focused: to });
}

/**
 * Moves key out of its group into a new group on `side` of group `target`
 * (its own group or another). A group's only tab cannot split its own group.
 */
export function splitWith(l: Layout, key: TabKey, target: string, side: Side): Layout {
  const from = groupOf(l, key);
  const t = findGroup(l, target);
  if (!from || !t) return l;
  if (from.id === target && from.tabs.length < 2) return l;
  const id = newId(l, "g");
  const fresh: Group = { kind: "group", id, tabs: [key], active: key };
  const dir: Split["dir"] = side === "left" || side === "right" ? "row" : "column";
  const before = side === "left" || side === "top";
  const splitId = newId(l, "n");
  const removed = removeKey(l, key);
  const insert = (n: Node, parent: Split | null): Node => {
    if (n.kind === "group") {
      if (n.id !== target) return n;
      // Not inside a split of this direction: the group becomes a two-way split.
      if (parent && parent.dir === dir) return n;
      return { kind: "split", id: splitId, dir, children: before ? [fresh, n] : [n, fresh], sizes: [0.5, 0.5] };
    }
    const children: Node[] = [];
    const sizes: number[] = [];
    n.children.forEach((c, i) => {
      const s = n.sizes[i] ?? 1 / n.children.length;
      if (c.kind === "group" && c.id === target && n.dir === dir) {
        // A sibling in this split: the target gives up half its size.
        if (before) children.push(fresh, c);
        else children.push(c, fresh);
        sizes.push(s / 2, s / 2);
      } else {
        children.push(insert(c, n));
        sizes.push(s);
      }
    });
    return { ...n, children, sizes };
  };
  return collapse({ root: insert(removed.root, null), focused: id });
}

/** Rectangles of every group in the unit square (x, y, w, h in 0..1). */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function rects(l: Layout): Map<string, Rect> {
  const out = new Map<string, Rect>();
  const walk = (n: Node, r: Rect) => {
    if (n.kind === "group") return void out.set(n.id, r);
    let off = 0;
    n.children.forEach((c, i) => {
      const s = n.sizes[i] ?? 1 / n.children.length;
      walk(c, n.dir === "row" ? { x: r.x + off * r.w, y: r.y, w: s * r.w, h: r.h } : { x: r.x, y: r.y + off * r.h, w: r.w, h: s * r.h });
      off += s;
    });
  };
  walk(l.root, { x: 0, y: 0, w: 1, h: 1 });
  return out;
}

const EPS = 1e-6;

/** The group beside groupId in a direction: touching that edge, with the most overlap (then the nearest centre). */
export function neighbor(l: Layout, groupId: string, dir: Dir): Group | undefined {
  const all = rects(l);
  const r = all.get(groupId);
  if (!r) return undefined;
  let best: { id: string; overlap: number; dist: number } | undefined;
  for (const [id, o] of all) {
    if (id === groupId) continue;
    const touches =
      dir === "left" ? Math.abs(o.x + o.w - r.x) < EPS : dir === "right" ? Math.abs(r.x + r.w - o.x) < EPS : dir === "up" ? Math.abs(o.y + o.h - r.y) < EPS : Math.abs(r.y + r.h - o.y) < EPS;
    if (!touches) continue;
    const horiz = dir === "left" || dir === "right";
    const overlap = horiz ? Math.min(r.y + r.h, o.y + o.h) - Math.max(r.y, o.y) : Math.min(r.x + r.w, o.x + o.w) - Math.max(r.x, o.x);
    if (overlap <= EPS) continue;
    const dist = horiz ? Math.abs(o.y + o.h / 2 - (r.y + r.h / 2)) : Math.abs(o.x + o.w / 2 - (r.x + r.w / 2));
    if (!best || overlap > best.overlap + EPS || (Math.abs(overlap - best.overlap) <= EPS && dist < best.dist)) best = { id, overlap, dist };
  }
  return best ? findGroup(l, best.id) : undefined;
}

/**
 * "Move to group left/right/up/down": into the neighbouring group, or, with
 * none there, into a new group on that side (needs another tab to stay behind).
 */
export function moveToward(l: Layout, key: TabKey, dir: Dir): Layout {
  const g = groupOf(l, key);
  if (!g) return l;
  const n = neighbor(l, g.id, dir);
  if (n) return moveTab(l, key, n.id);
  return splitWith(l, key, g.id, sideOfDir[dir]);
}

/** Whether moveToward would change anything (the menu disables the item otherwise). */
export function canMoveToward(l: Layout, key: TabKey, dir: Dir): boolean {
  const g = groupOf(l, key);
  if (!g) return false;
  return Boolean(neighbor(l, g.id, dir)) || g.tabs.length > 1;
}

/**
 * Closes a group without closing its tabs: they join the group beside it
 * (the one before it in its split, else after), which takes focus.
 */
export function closeGroup(l: Layout, groupId: string): Layout {
  const all = groups(l);
  if (all.length < 2) return l;
  const g = all.find((x) => x.id === groupId);
  if (!g) return l;
  const dest = nearestSibling(l.root, groupId) ?? all.find((x) => x.id !== groupId)!;
  const emptied = mapGroup(l, groupId, (x) => ({ ...x, tabs: [], active: null }));
  const merged = mapGroup(emptied, dest.id, (x) => ({ ...x, tabs: [...x.tabs, ...g.tabs], active: g.active ?? x.active }));
  return collapse({ ...merged, focused: dest.id });
}

/** The group closest to groupId in its parent split: the last group of the sibling before it, else the first of the one after. */
function nearestSibling(n: Node, groupId: string): Group | undefined {
  if (n.kind === "group") return undefined;
  const i = n.children.findIndex((c) => c.kind === "group" && c.id === groupId);
  if (i >= 0) {
    const prev = n.children[i - 1];
    if (prev) return groups(prev).at(-1);
    const nxt = n.children[i + 1];
    return nxt ? groups(nxt)[0] : undefined;
  }
  for (const c of n.children) {
    const hit = nearestSibling(c, groupId);
    if (hit) return hit;
  }
  return undefined;
}

export function findSplit(l: Layout, id: string): Split | undefined {
  const walk = (n: Node): Split | undefined => (n.kind === "group" ? undefined : n.id === id ? n : n.children.map(walk).find(Boolean));
  return walk(l.root);
}

function mapSplit(l: Layout, id: string, fn: (s: Split) => Split): Layout {
  const walk = (n: Node): Node => (n.kind === "group" ? n : n.id === id ? fn(n) : { ...n, children: n.children.map(walk) });
  return { ...l, root: walk(l.root) };
}

/**
 * Moves the divider after child `index` of split `splitId` by `delta` (a
 * fraction of the split), keeping both sides at least `min` (also a fraction).
 */
export function resize(l: Layout, splitId: string, index: number, delta: number, min = 0.1): Layout {
  return mapSplit(l, splitId, (s) => {
    const a = s.sizes[index];
    const b = s.sizes[index + 1];
    if (a === undefined || b === undefined) return s;
    const lo = Math.min(min, (a + b) / 2);
    const na = Math.max(lo, Math.min(a + b - lo, a + delta));
    if (Math.abs(na - a) < 1e-9) return s;
    const sizes = [...s.sizes];
    sizes[index] = na;
    sizes[index + 1] = a + b - na;
    return { ...s, sizes };
  });
}

/** Double-click on a divider: every child of the split the same size. */
export function equalize(l: Layout, splitId: string): Layout {
  return mapSplit(l, splitId, (s) => ({ ...s, sizes: evenSizes(s.children.length) }));
}

/** Where a pointer over a group's body drops a tab: an outer edge zone (the outer quarter) splits, the middle moves. */
export type Zone = "center" | Side;

export function dropZone(r: { left: number; top: number; width: number; height: number }, x: number, y: number, edge = 0.25): Zone {
  if (r.width <= 0 || r.height <= 0) return "center";
  const fx = (x - r.left) / r.width;
  const fy = (y - r.top) / r.height;
  const d: [Side, number][] = [
    ["left", fx],
    ["right", 1 - fx],
    ["top", fy],
    ["bottom", 1 - fy],
  ];
  const near = d.filter(([, v]) => v < edge).sort((a, b) => a[1] - b[1]);
  return near[0]?.[0] ?? "center";
}

/** Where a pointer over a strip inserts a tab: before the first tab whose middle is right of it. */
export function insertIndex(tabMids: readonly number[], x: number): number {
  const i = tabMids.findIndex((m) => x < m);
  return i < 0 ? tabMids.length : i;
}

/** A file opened beside a session keeps both this wide, or it opens as a tab of the session's own group. */
export const MIN_FILE_W = 320;

/**
 * Puts a file tab beside the session it was opened from (a link in its
 * chat or terminal), in front and focused, so the session stays in view:
 * into the group that already shows files (right of the session's first,
 * then in reading order), else a new group right of the session's. With no
 * room for that, or without `space` (phones), into the session's group. A
 * file already open elsewhere is shown where it is.
 */
export function openBeside(l: Layout, key: TabKey, source: TabKey, space?: Space): Layout {
  const src = groupOf(l, source) ?? focusedGroup(l);
  const at = groupOf(l, key);
  if (at && (at.id !== src.id || !space)) return activate(l, key);
  const added = at ? l : mapGroup(l, src.id, (g) => ({ ...g, tabs: [...g.tabs, key] }));
  if (!space) return activate(added, key);
  const right = neighbor(l, src.id, "right");
  const holdsFiles = (g: Group | undefined): g is Group => Boolean(g && g.id !== src.id && g.tabs.some((k) => parseKey(k).kind === "file"));
  const target = [right, ...groups(l)].find(holdsFiles);
  if (target) return moveTab(added, key, target.id);
  if ((rects(l).get(src.id)!.w * space.w) / 2 < MIN_FILE_W) return activate(added, key);
  return splitWith(added, key, src.id, "right");
}

// --- Placement of a child beside its parent (docs/agent-cli.md, DESIGN.md Tab groups) ---

/** Smallest group: 160px wide, 96px tall (dividers and placement keep to it). */
export const MIN_W = 160;
export const MIN_H = 96;

/** The main area's size in pixels; placement skips the size check without it (phones, before the first measure). */
export interface Space {
  w: number;
  h: number;
}

function parentOf(root: Node, id: string): { parent: Split; index: number } | undefined {
  if (root.kind === "group") return undefined;
  const i = root.children.findIndex((c) => c.id === id);
  if (i >= 0) return { parent: root, index: i };
  for (const c of root.children) {
    const hit = parentOf(c, id);
    if (hit) return hit;
  }
  return undefined;
}

/** The ancestors of node id, nearest first, each with the index of the child on the way down. */
function ancestors(root: Node, id: string): { split: Split; index: number }[] {
  const out: { split: Split; index: number }[] = [];
  let cur = id;
  for (let hit = parentOf(root, cur); hit; hit = parentOf(root, cur)) {
    out.push({ split: hit.parent, index: hit.index });
    cur = hit.parent.id;
  }
  return out;
}

/**
 * Puts `fresh` after node `at`: into at's parent split when that runs in
 * `dir` (a row: `at` gives up half its size; a column: every child the same
 * height), else `at` becomes a two-way split. Same-direction nesting
 * flattens in collapse.
 */
function insertAfter(l: Layout, at: string, dir: Split["dir"], fresh: Group): Layout {
  const splitId = newId(l, "n");
  const walk = (n: Node, parent: Split | null): Node => {
    if (n.id === at && !(parent && parent.dir === dir)) return { kind: "split", id: splitId, dir, children: [n, fresh], sizes: [0.5, 0.5] };
    if (n.kind === "group") return n;
    const i = n.children.findIndex((c) => c.id === at);
    if (i >= 0 && n.dir === dir) {
      const children = [...n.children.slice(0, i + 1), fresh, ...n.children.slice(i + 1)];
      const s = n.sizes[i] ?? 1 / n.children.length;
      const sizes = dir === "column" ? evenSizes(children.length) : [...n.sizes.slice(0, i), s / 2, s / 2, ...n.sizes.slice(i + 1)];
      return { ...n, children, sizes };
    }
    return { ...n, children: n.children.map((c) => walk(c, n)) };
  };
  return collapse({ root: walk(l.root, null), focused: l.focused });
}

const has = (n: Node, ids: ReadonlySet<string>) => groups(n).some((g) => ids.has(g.id));

/** Whether every group that a placement made smaller is still at least MIN_W x MIN_H. */
function fits(before: Layout, after: Layout, space: Space): boolean {
  const old = rects(before);
  for (const [id, r] of rects(after)) {
    const o = old.get(id);
    if (o && r.w >= o.w - EPS && r.h >= o.h - EPS) continue;
    if (r.w * space.w < MIN_W - 0.5 || r.h * space.h < MIN_H - 0.5) return false;
  }
  return true;
}

/**
 * Places a new tab `child` beside the tab `parent` that asked for it (an
 * agent's `aven terminal open` or `aven agent start`), without moving focus:
 *
 * - P (the parent's group) with no child yet: a new group right of P, [P | C1].
 * - Later children stack below the last earlier child still in that right
 *   column, every child of the column the same height: [P | (C1 / C2 / C3)].
 * - The rule nests: a child of C1 goes right of C1, [P | ((C1 | G1) / C2)].
 *   A sibling goes below the previous sibling together with its
 *   descendants: when they were flattened into P's row ([P | C1 | G1]),
 *   that run becomes its own row first, keeping its ratios.
 * - Children the user closed or moved: the column right of P while one is
 *   still there; else the column of the first surviving child (below the
 *   last child in it); with none left, right of P again.
 * - A split that would make a group smaller than MIN_W x MIN_H in `space`
 *   is not made: the child becomes a tab of the group of the child it would
 *   have gone beside (else P's group), in front there unless that group is
 *   focused or is P's own.
 *
 * `siblings` are the parent's earlier children, oldest first; ones not in
 * the layout are ignored. `parentOfKey` names each tab's parent, to find a
 * sibling's descendants. A child already in the layout, or a parent that
 * is not, leaves the layout unchanged.
 */
/**
 * The node holding `cell` together with the rest of its family: when cell
 * sits in a row whose neighbouring children hold only `family` tabs (a
 * sibling's own children, flattened into the same row), that contiguous run
 * is wrapped into a row node of its own, keeping its ratios, so a column
 * can split the family as one.
 */
function wrapFamily(l: Layout, cell: Node, family: ReadonlySet<TabKey>): { layout: Layout; cell: string } {
  const at = parentOf(l.root, cell.id);
  if (!at || at.parent.dir !== "row") return { layout: l, cell: cell.id };
  const kin = (n: Node) => groups(n).every((g) => g.tabs.length > 0 && g.tabs.every((k) => family.has(k)));
  const kids = at.parent.children;
  let a = at.index;
  let b = at.index;
  while (a > 0 && kin(kids[a - 1]!)) a--;
  while (b < kids.length - 1 && kin(kids[b + 1]!)) b++;
  if (a === b) return { layout: l, cell: cell.id };
  if (a === 0 && b === kids.length - 1) return wrapFamily(l, at.parent, family);
  const sizes = kids.map((_, i) => at.parent.sizes[i] ?? 1 / kids.length);
  const sum = sizes.slice(a, b + 1).reduce((x, y) => x + y, 0);
  const id = newId(l, "n");
  const run: Split = { kind: "split", id, dir: "row", children: kids.slice(a, b + 1), sizes: sizes.slice(a, b + 1).map((s) => s / sum) };
  const replaced: Split = {
    ...at.parent,
    children: [...kids.slice(0, a), run, ...kids.slice(b + 1)],
    sizes: [...sizes.slice(0, a), sum, ...sizes.slice(b + 1)],
  };
  const walk = (n: Node): Node => (n.kind === "group" ? n : n.id === replaced.id ? replaced : { ...n, children: n.children.map(walk) });
  return { layout: { ...l, root: walk(l.root) }, cell: id };
}

export function placeChild(l: Layout, parent: TabKey, child: TabKey, siblings: readonly TabKey[], space?: Space, parentOfKey?: (k: TabKey) => TabKey | undefined): Layout {
  const p = groupOf(l, parent);
  if (!p || groupOf(l, child)) return l;
  const sib = siblings.filter((k) => k !== child && k !== parent);
  const sibGroups = sib.map((k) => groupOf(l, k)).filter((g): g is Group => Boolean(g) && g!.id !== p.id);
  const sibIds = new Set(sibGroups.map((g) => g.id));
  const fresh: Group = { kind: "group", id: newId(l, "g"), tabs: [child], active: child };

  let next: Layout | null = null;
  /** The group of the child it goes beside: the fallback when there is no room. */
  let near: Group | undefined;
  if (sibGroups.length > 0) {
    // The column right of P: the node after P's branch in its nearest row.
    const row = ancestors(l.root, p.id).find((a) => a.split.dir === "row");
    const right = row?.split.children[row.index + 1];
    let column: Node | undefined = right && has(right, sibIds) ? right : undefined;
    if (!column) {
      // Moved elsewhere: the column of the first surviving child.
      const first = sibGroups[0]!;
      const col = ancestors(l.root, first.id).find((a) => a.split.dir === "column");
      column = col ? col.split : first;
    }
    // Below the last cell of the column that holds a child.
    const cells = column.kind === "split" && column.dir === "column" ? column.children : [column];
    const cell = [...cells].reverse().find((c) => has(c, sibIds))!;
    near = [...groups(cell)].reverse().find((g) => sibIds.has(g.id));
    // Below the previous sibling together with its descendants.
    const prev = new Set(sib.filter((k) => groups(cell).some((g) => g.tabs.includes(k))));
    const inFamily = (k: TabKey) => {
      const seen = new Set<TabKey>();
      for (let c: TabKey | undefined = k; c !== undefined && !seen.has(c); c = parentOfKey?.(c)) {
        if (prev.has(c)) return true;
        seen.add(c);
      }
      return false;
    };
    const family = new Set(groups(l).flatMap((g) => g.tabs).filter(inFamily));
    const w = wrapFamily(l, cell, family);
    next = insertAfter(w.layout, w.cell, "column", fresh);
  } else {
    next = insertAfter(l, p.id, "row", fresh);
  }
  if (!space || space.w <= 0 || space.h <= 0 || fits(l, next, space)) return next;

  // No room for another group: a tab of the nearest child's group, else P's.
  const into = near ?? p;
  const front = into.id !== l.focused && into.id !== p.id;
  return mapGroup(l, into.id, (g) => ({ ...g, tabs: [...g.tabs, child], active: front ? child : (g.active ?? child) }));
}

// --- Persistence ---

function validNode(n: unknown, depth = 0): n is Node {
  if (!n || typeof n !== "object" || depth > 32) return false;
  const o = n as Record<string, unknown>;
  if (typeof o.id !== "string") return false;
  if (o.kind === "group") return Array.isArray(o.tabs) && o.tabs.every((t) => typeof t === "string") && (o.active === null || typeof o.active === "string");
  if (o.kind !== "split") return false;
  return (
    (o.dir === "row" || o.dir === "column") &&
    Array.isArray(o.children) &&
    Array.isArray(o.sizes) &&
    o.children.length === o.sizes.length &&
    o.sizes.every((s) => typeof s === "number") &&
    o.children.every((c) => validNode(c, depth + 1))
  );
}

/** A stored layout, or null when it is not one (an old shape, hand edits). */
export function parseLayout(v: unknown): Layout | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  if (!validNode(o.root) || typeof o.focused !== "string") return null;
  const l: Layout = { root: o.root, focused: o.focused };
  const ids = allIds(l.root);
  if (new Set(ids).size !== ids.length) return null;
  return collapse({ ...l, root: mapNode(l.root, (g) => ({ ...g, active: g.active && g.tabs.includes(g.active) ? g.active : (g.tabs.at(-1) ?? null) })) });
}

export function sameLayout(a: Layout, b: Layout): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

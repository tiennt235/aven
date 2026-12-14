import { useCallback, useEffect, useRef, useState } from "react";
import { activate as activateKey, focusedTab, groups, normalize, parseLayout, sameLayout, single, type Layout, type Placement, type TabKey } from "./tree.js";

/**
 * Tab-group layouts per worktree, kept per device (localStorage
 * `aven.layout`, `{ "<machine>/<worktree id>": Layout }`, the last 50).
 * Sessions that no longer exist drop out when the layout meets the live
 * tabs (normalize); an empty layout is never written, so a reload that has
 * not listed the sessions yet keeps the stored one.
 */
const KEY = "aven.layout";
const MAX = 50;

function readAll(): Record<string, unknown> {
  try {
    const raw = globalThis.localStorage?.getItem(KEY);
    const v: unknown = raw ? JSON.parse(raw) : {};
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function loadLayout(key: string): Layout | null {
  return parseLayout(readAll()[key]);
}

export function saveLayout(key: string, l: Layout): void {
  try {
    const all = readAll();
    delete all[key];
    all[key] = l;
    const keys = Object.keys(all);
    for (const k of keys.slice(0, Math.max(0, keys.length - MAX))) delete all[k];
    globalThis.localStorage?.setItem(KEY, JSON.stringify(all));
  } catch {
    // Storage full or blocked: the layout lasts for this run only.
  }
}

const hasTabs = (l: Layout) => groups(l).some((g) => g.tabs.length > 0);

/**
 * The layout of one worktree, met with its live tabs, and the two-way link
 * to the app's single "active tab" (the tab in front of the focused group):
 * when the app activates a tab (palette, sidebar, Files), its group comes
 * to front and takes focus; when the layout changes what is in front of the
 * focused group (a click, a move, a close), the app is told.
 */
export function useLayout({
  storeKey,
  tabs,
  appActive,
  onAppActivate,
  place,
}: {
  storeKey: string;
  /** Every tab of the worktree, in strip order (sessions, then files). */
  tabs: readonly TabKey[];
  /** The app's active tab for this worktree. */
  appActive: TabKey | undefined;
  /** Tell the app which tab is now in front of the focused group. */
  onAppActivate: (key: TabKey) => void;
  /** Tabs an agent opened go beside the tab that asked, the first time this layout meets them (placeChild). */
  place?: Placement;
}) {
  const [st, setSt] = useState(() => ({ key: storeKey, layout: loadLayout(storeKey) ?? single() }));
  let stored = st.layout;
  if (st.key !== storeKey) {
    stored = loadLayout(storeKey) ?? single();
    setSt({ key: storeKey, layout: stored });
  }
  const tabsRef = useRef(tabs);
  tabsRef.current = tabs;
  const placeRef = useRef(place);
  placeRef.current = place;
  const layout = normalize(stored, tabs, place);

  // New tabs are placed for good, and gone ones forgotten, once there are tabs to place.
  useEffect(() => {
    if (!sameLayout(layout, st.layout) && hasTabs(layout) && !placeRef.current?.measuring) setSt((s) => (s.key === storeKey ? { ...s, layout } : s));
  });
  useEffect(() => {
    if (st.key === storeKey && hasTabs(st.layout)) saveLayout(storeKey, st.layout);
  }, [st, storeKey]);

  /** Applies an operation to the live layout. */
  const update = useCallback(
    (fn: (l: Layout) => Layout) =>
      setSt((s) => {
        const next = fn(normalize(s.layout, tabsRef.current, placeRef.current));
        return sameLayout(next, s.layout) ? s : { ...s, layout: next };
      }),
    [],
  );

  // The two-way link (see above). The layout's change wins when both moved in one render.
  const front = focusedTab(layout);
  const sync = useRef<{ key: string; front: TabKey | null; applied: TabKey | undefined } | null>(null);
  const tell = useRef(onAppActivate);
  tell.current = onAppActivate;
  useEffect(() => {
    const prev = sync.current;
    if (!prev || prev.key !== storeKey) {
      // First render of this worktree: the app's remembered tab decides, below.
      sync.current = { key: storeKey, front, applied: undefined };
    } else if (front !== prev.front) {
      prev.front = front;
      if (front && front !== appActive) {
        prev.applied = front;
        tell.current(front);
        return;
      }
    }
    const s = sync.current!;
    if (appActive && appActive !== s.applied && tabsRef.current.includes(appActive)) {
      s.applied = appActive;
      if (appActive !== front) update((l) => activateKey(l, appActive));
    }
  });

  return { layout, update };
}

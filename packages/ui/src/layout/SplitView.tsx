import { Fragment, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Check } from "lucide-react";
import { Icon } from "../icons.js";
import { MenuButton, MenuItem } from "../primitives/Menu.js";
import { dropZone, equalize, focus, groups, insertIndex, MIN_H, MIN_W, moveTab, resize, splitWith, type Group, type Layout, type Node, type Split, type TabKey, type Zone } from "./tree.js";

/** A tab's content: rendered once, kept mounted, and moved between groups without remounting. */
export interface PaneSpec {
  key: TabKey;
  render: (visible: boolean, focused: boolean) => ReactNode;
}

type Target = { group: string; kind: "strip"; index: number; x: number } | { group: string; kind: "body"; zone: Zone };

/** Under this much travel a press on a tab stays a click. */
const DRAG_PX = 5;

/**
 * The worktree main area as tab groups split horizontally and vertically, to
 * any depth (DESIGN.md, Tab groups). Tabs drag between strips (an insertion
 * marker), onto a group's centre (move) or its outer quarter (split that
 * way); dividers resize with the pointer or the arrow keys. Each tab's pane
 * lives in a node of its own that moves to the group showing it, so
 * terminals keep their xterm, scrollback and stream.
 */
export function SplitView({
  layout,
  update,
  narrow,
  renderStrip,
  renderTop,
  renderEmpty,
  panes,
  ghost,
  groupLabel,
  groupNew,
  onMoved,
}: {
  layout: Layout;
  update: (fn: (l: Layout) => Layout) => void;
  /** Phones: only the focused group shows, with a group switcher. */
  narrow: boolean;
  /** The strip of one group: its tablist and what ends it. */
  renderStrip: (g: Group, n: number, count: number) => ReactNode;
  /** Between the strip and the panes: confirms and banners of that group. */
  renderTop: (g: Group) => ReactNode;
  /** A group with no tabs (only ever the one group of a worktree). */
  renderEmpty: () => ReactNode;
  panes: PaneSpec[];
  /** The drag ghost of a tab: its glyph and label. */
  ghost: (key: TabKey) => ReactNode;
  /** A group's name in the phone switcher: its tab in front. */
  groupLabel: (g: Group) => string;
  /** Whether a group holds a tab marked new (the switcher button shows the mark when another group does). */
  groupNew?: (g: Group) => boolean;
  /** After a drop moved a tab: focus its pane. */
  onMoved?: (key: TabKey) => void;
}) {
  const all = groups(layout);
  const shown = narrow ? all.filter((g) => g.id === layout.focused) : all;
  const shownIds = new Set(shown.map((g) => g.id));
  const groupOfKey = new Map<TabKey, Group>();
  for (const g of all) for (const k of g.tabs) groupOfKey.set(k, g);

  // --- Panes: one host node per tab, moved into the group that shows it ---
  const hosts = useRef(new Map<TabKey, HTMLDivElement>());
  const hostFor = (k: TabKey) => {
    let h = hosts.current.get(k);
    if (!h) {
      h = document.createElement("div");
      h.className = "pane-host";
      hosts.current.set(k, h);
    }
    return h;
  };
  useEffect(() => {
    const live = new Set(panes.map((p) => p.key));
    for (const [k, h] of hosts.current) {
      if (live.has(k)) continue;
      h.remove();
      hosts.current.delete(k);
    }
  });

  // --- Dragging a tab ---
  const root = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ key: TabKey; x: number; y: number; target: Target | null } | null>(null);
  const pending = useRef<{ key: TabKey; sx: number; sy: number; el: HTMLElement; pointerId: number; started: boolean } | null>(null);
  const suppressClick = useRef(false);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const hit = (x: number, y: number, key: TabKey): Target | null => {
    for (const el of root.current?.querySelectorAll<HTMLElement>("[data-group]") ?? []) {
      const id = el.dataset.group!;
      const bar = el.querySelector<HTMLElement>("[data-role=bar]");
      const body = el.querySelector<HTMLElement>("[data-role=body]");
      const br = bar?.getBoundingClientRect();
      if (br && inside(br, x, y)) {
        const rs = [...bar!.querySelectorAll<HTMLElement>("[data-tab]")].map((t) => t.getBoundingClientRect());
        const index = insertIndex(
          rs.map((r) => r.left + r.width / 2),
          x,
        );
        const at = index < rs.length ? rs[index]!.left : (rs.at(-1)?.right ?? br.left);
        return { group: id, kind: "strip", index, x: at - br.left };
      }
      const r = body?.getBoundingClientRect();
      if (r && inside(r, x, y)) {
        const zone = dropZone(r, x, y);
        const g = layoutRef.current && groups(layoutRef.current).find((x) => x.id === id);
        const own = g?.tabs.includes(key);
        // Its own group's centre, or splitting a group by its only tab, would change nothing.
        if (own && (zone === "center" || g!.tabs.length < 2)) return null;
        return { group: id, kind: "body", zone };
      }
    }
    return null;
  };

  const endDrag = useRef<(drop: boolean, x?: number, y?: number) => void>(() => {});
  endDrag.current = (drop, x, y) => {
    const p = pending.current;
    pending.current = null;
    window.removeEventListener("pointermove", onMove);
    window.removeEventListener("pointerup", onUp);
    window.removeEventListener("pointercancel", onCancel);
    window.removeEventListener("keydown", onKey, true);
    if (!p?.started) return;
    p.el.classList.remove("drag-source");
    try {
      p.el.releasePointerCapture?.(p.pointerId);
    } catch {
      // Already released.
    }
    setDrag(null);
    // The click that ends a drag is not a click on the tab.
    suppressClick.current = true;
    setTimeout(() => (suppressClick.current = false), 0);
    if (!drop || x === undefined || y === undefined) return;
    const t = hit(x, y, p.key);
    if (!t) return;
    if (t.kind === "strip") update((l) => moveTab(l, p.key, t.group, t.index));
    else if (t.zone === "center") update((l) => moveTab(l, p.key, t.group));
    else update((l) => splitWith(l, p.key, t.group, t.zone as Exclude<Zone, "center">));
    onMovedRef.current?.(p.key);
  };
  const onMovedRef = useRef(onMoved);
  onMovedRef.current = onMoved;

  // Stable listeners for the window while a press may become a drag.
  const listeners = useRef<{ move: (e: PointerEvent) => void; up: (e: PointerEvent) => void; cancel: () => void; key: (e: globalThis.KeyboardEvent) => void } | null>(null);
  if (!listeners.current) {
    listeners.current = {
      move: (e) => {
        const p = pending.current;
        if (!p) return;
        if (!p.started) {
          if (Math.hypot(e.clientX - p.sx, e.clientY - p.sy) < DRAG_PX) return;
          p.started = true;
          p.el.classList.add("drag-source");
          try {
            p.el.setPointerCapture?.(p.pointerId);
          } catch {
            // Capture is a nicety: window listeners see the moves anyway.
          }
        }
        e.preventDefault();
        setDrag({ key: p.key, x: e.clientX, y: e.clientY, target: hit(e.clientX, e.clientY, p.key) });
      },
      up: (e) => endDrag.current(true, e.clientX, e.clientY),
      cancel: () => endDrag.current(false),
      key: (e) => {
        if (e.key !== "Escape" || !pending.current?.started) return;
        e.preventDefault();
        e.stopPropagation();
        endDrag.current(false);
      },
    };
  }
  const { move: onMove, up: onUp, cancel: onCancel, key: onKey } = listeners.current;
  useEffect(() => () => endDrag.current(false), []);

  const onStripPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0 || e.pointerType === "touch") return;
    const t = e.target as HTMLElement;
    if (t.closest(".tab-close")) return;
    const tab = t.closest<HTMLElement>("[data-tab]");
    if (!tab?.dataset.tab) return;
    endDrag.current(false);
    pending.current = { key: tab.dataset.tab, sx: e.clientX, sy: e.clientY, el: tab, pointerId: e.pointerId, started: false };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey, true);
  };

  const focusGroup = (id: string) => {
    if (layoutRef.current.focused !== id) update((l) => focus(l, id));
  };

  const renderGroup = (g: Group) => {
    const n = all.indexOf(g) + 1;
    const t = drag?.target?.group === g.id ? drag.target : null;
    const many = all.length > 1;
    return (
      <section
        key={g.id}
        className={`tab-group ${many && g.id === layout.focused ? "focused" : ""} ${many ? "in-split" : ""}`.trim()}
        data-group={g.id}
        aria-label={many ? `Group ${n} of ${all.length}` : undefined}
        onFocusCapture={() => focusGroup(g.id)}
        onPointerDownCapture={() => focusGroup(g.id)}
      >
        <div className="wt-tabbar" data-role="bar" onPointerDown={onStripPointerDown}>
          {narrow && many ? <GroupSwitcher all={all} current={g} label={groupLabel} fresh={all.filter((x) => x.id !== g.id && groupNew?.(x)).length} onPick={focusGroup} /> : null}
          {renderStrip(g, n, all.length)}
          {t?.kind === "strip" ? <div className="drop-marker" style={{ left: t.x }} aria-hidden /> : null}
        </div>
        {renderTop(g)}
        <div className="group-body" data-role="body">
          {g.tabs.map((k) => (
            <Slot key={k} host={hostFor(k)} />
          ))}
          {g.tabs.length === 0 ? renderEmpty() : null}
          {t?.kind === "body" ? <div className={`drop-preview ${t.zone}`} aria-hidden /> : null}
        </div>
      </section>
    );
  };

  const renderNode = (node: Node): ReactNode => {
    if (node.kind === "group") return shownIds.has(node.id) ? renderGroup(node) : null;
    if (narrow) return node.children.map(renderNode);
    return (
      <div key={node.id} className={`split split-${node.dir}`} data-split={node.id}>
        {node.children.map((c, i) => (
          <Fragment key={c.id}>
            {i > 0 ? <Splitter split={node} index={i - 1} update={update} /> : null}
            <div className="split-child" style={{ flex: `${node.sizes[i]} 1 0px` }}>
              {renderNode(c)}
            </div>
          </Fragment>
        ))}
      </div>
    );
  };

  return (
    <div
      className={`split-view ${drag ? "dragging" : ""}`.trim()}
      ref={root}
      onClickCapture={(e) => {
        if (!suppressClick.current) return;
        suppressClick.current = false;
        e.preventDefault();
        e.stopPropagation();
      }}
    >
      {renderNode(layout.root)}
      {panes.map((p) => {
        const g = groupOfKey.get(p.key);
        const visible = Boolean(g && shownIds.has(g.id) && g.active === p.key);
        return createPortal(p.render(visible, Boolean(g && g.id === layout.focused)), hostFor(p.key), p.key);
      })}
      {drag
        ? createPortal(
            <div className="tab-ghost" style={{ left: drag.x + 12, top: drag.y + 10 }} aria-hidden>
              {ghost(drag.key)}
            </div>,
            document.body,
          )
        : null}
    </div>
  );
}

function inside(r: DOMRect, x: number, y: number) {
  return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
}

/** Puts a pane's host node in this group's body. */
function Slot({ host }: { host: HTMLDivElement }) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.appendChild(host);
    return () => {
      if (host.parentNode === el) el.removeChild(host);
    };
  }, [host]);
  return <div className="pane-slot" ref={ref} />;
}

/** Phones: which group shows. */
function GroupSwitcher({ all, current, label, fresh, onPick }: { all: Group[]; current: Group; label: (g: Group) => string; fresh: number; onPick: (id: string) => void }) {
  const n = all.indexOf(current) + 1;
  return (
    <MenuButton
      label={
        fresh > 0 ? (
          <>
            {`${n}/${all.length}`}
            <span className="tab-new-mark" aria-hidden />
          </>
        ) : (
          `${n}/${all.length}`
        )
      }
      buttonLabel={`Group ${n} of ${all.length}: switch group${fresh > 0 ? `, ${fresh} with new tabs` : ""}`} menuLabel="Tab groups" buttonClassName="group-switch" menuClassName="group-switch-menu">
      {(close) =>
        all.map((g, i) => (
          <MenuItem
            key={g.id}
            role="menuitemradio"
            aria-checked={g.id === current.id}
            onClick={() => {
              close();
              onPick(g.id);
            }}
          >
            <span className="group-switch-n">{i + 1}</span>
            <span className="grow">{label(g)}</span>
            {g.id === current.id ? (
              <span className="group-switch-check" aria-hidden>
                <Icon icon={Check} />
              </span>
            ) : null}
          </MenuItem>
        ))
      }
    </MenuButton>
  );
}

/**
 * The divider after child `index` of a split: drag it, or focus it and use
 * the arrow keys along the split (10px, Shift 30px), Home and End for the
 * limits; a double click makes every child of the split the same size.
 */
function Splitter({ split, index, update }: { split: Split; index: number; update: (fn: (l: Layout) => Layout) => void }) {
  const el = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pos: number; px: number } | null>(null);
  const [live, setLive] = useState(false);
  const row = split.dir === "row";
  const extent = () => {
    const r = el.current?.parentElement?.getBoundingClientRect();
    return r ? (row ? r.width : r.height) : 0;
  };
  const minFrac = () => {
    const px = extent();
    return px > 0 ? Math.min(0.45, (row ? MIN_W : MIN_H) / px) : 0.1;
  };
  const a = split.sizes[index] ?? 0;
  const b = split.sizes[index + 1] ?? 0;
  const min = minFrac();
  const down = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    drag.current = { pos: row ? e.clientX : e.clientY, px: extent() };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setLive(true);
  };
  const move = (e: ReactPointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.px <= 0) return;
    const pos = row ? e.clientX : e.clientY;
    const delta = (pos - d.pos) / d.px;
    d.pos = pos;
    update((l) => resize(l, split.id, index, delta, minFrac()));
  };
  const up = () => {
    drag.current = null;
    setLive(false);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const px = extent();
    const step = (e.shiftKey ? 30 : 10) / (px > 0 ? px : 500);
    const back = row ? "ArrowLeft" : "ArrowUp";
    const fwd = row ? "ArrowRight" : "ArrowDown";
    const delta = e.key === back ? -step : e.key === fwd ? step : e.key === "Home" ? -(a + b) : e.key === "End" ? a + b : null;
    if (delta === null) return;
    e.preventDefault();
    update((l) => resize(l, split.id, index, delta, minFrac()));
  };
  return (
    <div
      ref={el}
      className={`splitter splitter-${split.dir} ${live ? "dragging" : ""}`.trim()}
      role="separator"
      aria-orientation={row ? "vertical" : "horizontal"}
      aria-label={row ? "Resize groups side by side" : "Resize stacked groups"}
      aria-valuemin={Math.round(min * 100)}
      aria-valuemax={Math.round((a + b - min) * 100)}
      aria-valuenow={Math.round(a * 100)}
      aria-valuetext={`${Math.round(a * 100)}% and ${Math.round(b * 100)}%`}
      tabIndex={0}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={key}
      onDoubleClick={() => update((l) => equalize(l, split.id))}
    />
  );
}

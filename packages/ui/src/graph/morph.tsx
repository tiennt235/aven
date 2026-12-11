import { useLayoutEffect, useRef } from "react";
import type { Rect } from "./layout.js";

/** One element that moves between the two views: a terminal pane and its node. */
export interface MorphPair {
  key: string;
  from: Rect;
  to: Rect;
  label: string;
}

/** The switch's length: DESIGN.md Motion, Project graph. */
export const MORPH_MS = 300;
const EASE = "cubic-bezier(0.22, 1, 0.36, 1)";
/** The frames' fade once they land. */
export const FADE_MS = 80;
const TRAVEL = MORPH_MS / (MORPH_MS + FADE_MS);

/** Every visible element carrying `attr` (data-pane="s:<id>", data-node-session="<id>"), by session id, in coordinates relative to `root`. */
export function measure(root: Element | null | undefined, selector: string, idOf: (el: HTMLElement) => string | undefined): Map<string, Rect> {
  const out = new Map<string, Rect>();
  if (!root) return out;
  const base = root.getBoundingClientRect();
  for (const el of root.querySelectorAll<HTMLElement>(selector)) {
    const id = idOf(el);
    if (!id || el.closest("[hidden]")) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 2 || r.height < 2) continue;
    out.set(id, { x: r.left - base.left, y: r.top - base.top, w: r.width, h: r.height });
  }
  return out;
}

export const paneSessions = (root: Element | null | undefined) =>
  measure(root, "[data-pane]", (el) => (el.dataset.pane?.startsWith("s:") ? el.dataset.pane.slice(2) : undefined));
export const nodeSessions = (root: Element | null | undefined) => measure(root, "[data-node-session]", (el) => el.dataset.nodeSession);

/**
 * Frames that travel from one view's rects to the other's (FLIP: both ends
 * measured, the frames animated between them over MORPH_MS with Aven's
 * ease-out), then fade and call onDone. A backdrop, when given, fades out
 * with them so the view underneath shows through as they land. Without the
 * Web Animations API (tests) it ends at once.
 */
export function MorphLayer({ pairs, backdrop = false, onDone }: { pairs: readonly MorphPair[]; backdrop?: boolean; onDone: () => void }) {
  const root = useRef<HTMLDivElement>(null);
  const done = useRef(onDone);
  done.current = onDone;
  useLayoutEffect(() => {
    const el = root.current;
    const frames = [...(el?.querySelectorAll<HTMLElement>("[data-morph]") ?? [])];
    if (!el || typeof el.animate !== "function") {
      done.current();
      return;
    }
    const anims: Animation[] = [];
    for (const f of frames) {
      const p = pairs.find((x) => x.key === f.dataset.morph);
      if (!p) continue;
      const box = (r: Rect) => ({ left: `${r.x}px`, top: `${r.y}px`, width: `${r.w}px`, height: `${r.h}px` });
      // The frame travels (MORPH_MS) then fades (FADE_MS) as what it became shows through.
      anims.push(f.animate([{ ...box(p.from), opacity: 1, easing: EASE }, { ...box(p.to), opacity: 1, offset: TRAVEL }, { ...box(p.to), opacity: 0 }], { duration: MORPH_MS + FADE_MS, fill: "forwards" }));
      // Its label leaves before it lands, so it never sits over the title underneath.
      const label = f.querySelector<HTMLElement>(".morph-label");
      if (label) anims.push(label.animate([{ opacity: 1 }, { opacity: 1, offset: 0.35 }, { opacity: 0, offset: 0.65 }, { opacity: 0 }], { duration: MORPH_MS + FADE_MS, fill: "forwards" }));
    }
    // The backdrop hides the view underneath until the frames land, then fades with them: it shows once.
    const bd = el.querySelector<HTMLElement>(".morph-backdrop");
    if (bd) anims.push(bd.animate([{ opacity: 1 }, { opacity: 1, offset: TRAVEL }, { opacity: 0 }], { duration: MORPH_MS + FADE_MS, fill: "forwards" }));
    let cancelled = false;
    void Promise.all(anims.map((a) => a.finished.catch(() => {}))).then(() => {
      if (!cancelled) done.current();
    });
    return () => {
      cancelled = true;
      anims.forEach((a) => a.cancel());
    };
    // One run per mount: the pairs are fixed for a switch.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return (
    <div className="morph-layer" ref={root} aria-hidden>
      {backdrop ? <div className="morph-backdrop" /> : null}
      {pairs.map((p) => (
        <div key={p.key} className="morph-frame" data-morph={p.key} style={{ left: p.from.x, top: p.from.y, width: p.from.w, height: p.from.h }}>
          <span className="morph-label">{p.label}</span>
        </div>
      ))}
    </div>
  );
}

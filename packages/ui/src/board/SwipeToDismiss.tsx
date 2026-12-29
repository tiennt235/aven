import { X } from "lucide-react";
import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { Icon, ICON } from "../icons.js";

/** The revealed action's width; as .board-swipe-action's label. */
const REVEAL = 88;
/** A finger moves this far before it is a swipe or a scroll. */
const SLOP = 8;
/** Past this share of the card's width, letting go dismisses at once. */
const COMMIT = 0.5;
/** --duration-control: the card is out of sight before it goes. */
const SLIDE_MS = 160;

const reducedMotion = () => globalThis.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

/**
 * A phone's card that a finger pushes left: a short swipe leaves the Dismiss button in view, a long one dismisses.
 * Vertical moves stay the list's (touch-action). The card's menu has the same action for everyone else.
 */
export function SwipeToDismiss({ title, disabled, onDismiss, children }: { title: string; disabled: boolean; /** Answers false when it failed: the card comes back. */ onDismiss: () => Promise<boolean>; children: ReactNode }) {
  /** How far left of its place the card is. */
  const [left, setLeft] = useState(0);
  const [held, setHeld] = useState(false);
  const [width, setWidth] = useState(0);
  /** Dismissing: nothing stops it but a failure. */
  const [leaving, setLeaving] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const touch = useRef<{ id: number; x: number; y: number; from: number; swiping: boolean } | null>(null);
  /** The click a swipe ends with is no tap on the card. */
  const swiped = useRef(false);
  const armed = leaving || (held && width > 0 && left > width * COMMIT);
  const uncovered = left > 0 || held;

  // A touch anywhere else puts the card back.
  const open = left > 0 && !held && !leaving;
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => !root.current?.contains(e.target as Node) && setLeft(0);
    document.addEventListener("pointerdown", away, true);
    return () => document.removeEventListener("pointerdown", away, true);
  }, [open]);

  const dismiss = () => {
    if (leaving) return;
    setLeaving(true);
    setLeft((root.current?.offsetWidth ?? 0) + REVEAL);
    const send = async () => {
      if (await onDismiss()) return;
      setLeaving(false);
      setLeft(0);
    };
    setTimeout(() => void send(), reducedMotion() ? 0 : SLIDE_MS);
  };

  const down = (e: ReactPointerEvent) => {
    swiped.current = false;
    if (e.pointerType !== "touch" || !e.isPrimary || disabled || leaving || (e.target as HTMLElement).closest("textarea")) return;
    touch.current = { id: e.pointerId, x: e.clientX, y: e.clientY, from: left, swiping: false };
  };
  const move = (e: ReactPointerEvent) => {
    const t = touch.current;
    if (!t || e.pointerId !== t.id) return;
    const dx = t.x - e.clientX;
    if (!t.swiping) {
      const dy = Math.abs(e.clientY - t.y);
      if (Math.max(Math.abs(dx), dy) < SLOP) return;
      if (dy >= Math.abs(dx)) {
        touch.current = null; // a scroll
        return;
      }
      t.swiping = swiped.current = true;
      t.x = e.clientX; // from here on, so the card does not jump
      setWidth(root.current?.offsetWidth ?? 0);
      setHeld(true);
      return;
    }
    setLeft(Math.max(0, t.from + dx));
  };
  const end = (e: ReactPointerEvent, cancelled = false) => {
    const t = touch.current;
    if (!t || e.pointerId !== t.id) return;
    touch.current = null;
    if (!t.swiping) return;
    setHeld(false);
    const at = Math.max(0, t.from + t.x - e.clientX);
    if (cancelled) setLeft(t.from);
    else if (width > 0 && at > width * COMMIT) dismiss();
    else setLeft(at > REVEAL / 2 ? REVEAL : 0);
  };

  return (
    <div ref={root} className={`board-swipe ${held ? "held" : ""} ${uncovered ? "uncovered" : ""} ${armed ? "armed" : ""}`}>
      <button type="button" className="board-swipe-action" aria-hidden={!uncovered} aria-label={`Dismiss ${title}`} disabled={disabled} onClick={dismiss}>
        <span>
          <Icon icon={X} size={ICON.sm} /> Dismiss
        </span>
      </button>
      <div
        className="board-swipe-card"
        style={left > 0 ? { transform: `translateX(${-left}px)` } : undefined}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={end}
        onPointerCancel={(e) => end(e, true)}
        onClickCapture={(e) => {
          if (!swiped.current && left === 0) return;
          // A tap on a card that is pushed aside puts it back and does nothing else.
          e.preventDefault();
          e.stopPropagation();
          if (!swiped.current && !leaving) setLeft(0);
          swiped.current = false;
        }}
      >
        {children}
      </div>
    </div>
  );
}

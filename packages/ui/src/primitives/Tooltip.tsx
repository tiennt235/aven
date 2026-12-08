import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { useOverlay } from "../overlay.js";
import "./primitives.css";

/** Hover delay before a tooltip shows; keyboard focus shows it at once. */
const DELAY_MS = 450;

/**
 * Tooltip behaviour for one control: spread anchorProps on it and render
 * tooltip next to it (a portal, so it adds nothing to the layout). Shown on
 * hover after a delay and on keyboard focus; hidden on leave, blur, press
 * and Escape. With describe, the control is aria-describedby the tooltip;
 * leave it off when the text is the control's accessible name already.
 */
export function useTooltip<T extends HTMLElement>(label: string, describe = true) {
  const anchor = useRef<T>(null);
  const tip = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number; above: boolean } | null>(null);
  const id = useId();
  useOverlay(tip, open);

  const clear = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
  };
  const show = (delay: number) => {
    clear();
    if (delay === 0) setOpen(true);
    else timer.current = setTimeout(() => setOpen(true), delay);
  };
  const hide = () => {
    clear();
    setOpen(false);
  };
  useEffect(() => clear, []);

  useEffect(() => {
    if (!open) return;
    const key = (e: KeyboardEvent) => e.key === "Escape" && hide();
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [open]);

  // Below the control, centered; above it when there is no room below. Clamped to the viewport.
  useLayoutEffect(() => {
    if (!open || !anchor.current || !tip.current) return setPos(null);
    const a = anchor.current.getBoundingClientRect();
    const t = tip.current.getBoundingClientRect();
    const above = a.bottom + 6 + t.height > window.innerHeight;
    const left = Math.min(Math.max(4, a.left + a.width / 2 - t.width / 2), window.innerWidth - t.width - 4);
    setPos({ left, top: above ? a.top - 6 - t.height : a.bottom + 6, above });
  }, [open]);

  const active = Boolean(label);
  const anchorProps = {
    ref: anchor,
    "aria-describedby": active && describe && open ? id : undefined,
    onMouseEnter: () => active && show(DELAY_MS),
    onMouseLeave: hide,
    onFocus: (e: { target: EventTarget }) => active && focusVisible(e.target as Element) && show(0),
    onBlur: hide,
    onMouseDown: hide,
  };
  const tooltip =
    active && open
      ? createPortal(
          <div
            ref={tip}
            id={id}
            role="tooltip"
            className={`tooltip ${pos?.above ? "above" : ""}`}
            style={pos ? { left: pos.left, top: pos.top } : { visibility: "hidden", left: 0, top: 0 }}
          >
            {label}
          </div>,
          document.body,
        )
      : null;
  return { anchorProps, tooltip };
}

/** A tooltip around any content, for controls that are not an IconButton. */
export function Tooltip({ label, children, describe = true }: { label: string; children: ReactNode; describe?: boolean }) {
  const { anchorProps, tooltip } = useTooltip<HTMLSpanElement>(label, describe);
  if (!label) return <>{children}</>;
  return (
    <span className="tooltip-anchor" {...anchorProps}>
      {children}
      {tooltip}
    </span>
  );
}

/** Keyboard focus, not a click. Engines without :focus-visible count every focus. */
function focusVisible(el: Element): boolean {
  try {
    return el.matches(":focus-visible");
  } catch {
    return true;
  }
}

import { useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import "./primitives.css";

/**
 * A column's resize handle (role="separator"): drag it, or focus it and use the arrow keys (Shift for bigger
 * steps), Home and End for the minimum and maximum; a double click goes back to the default width. edge is
 * the side of the column it sits on: "right" grows to the right (the sidebar), "left" grows to the left (the
 * worktree details).
 */
export function ResizeHandle({
  edge,
  label,
  value,
  min,
  max,
  initial,
  onChange,
  className = "",
}: {
  edge: "left" | "right";
  label: string;
  value: number;
  min: number;
  max: number;
  /** The default width, for the double click. */
  initial: number;
  onChange: (w: number) => void;
  className?: string;
}) {
  const drag = useRef<{ x: number; w: number } | null>(null);
  const [live, setLive] = useState(false);
  const clamp = (w: number) => Math.round(Math.min(max, Math.max(min, w)));
  const sign = edge === "right" ? 1 : -1;
  const down = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, w: value };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    setLive(true);
  };
  const move = (e: PointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    onChange(clamp(drag.current.w + sign * (e.clientX - drag.current.x)));
  };
  const up = () => {
    drag.current = null;
    setLive(false);
  };
  const key = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 30 : 10;
    const next = { ArrowRight: value + sign * step, ArrowLeft: value - sign * step, Home: min, End: max }[e.key];
    if (next === undefined) return;
    e.preventDefault();
    onChange(clamp(next));
  };
  return (
    <div
      className={`resize-handle ${edge} ${live ? "dragging" : ""} ${className}`.trim()}
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
      onKeyDown={key}
      onDoubleClick={() => onChange(initial)}
    />
  );
}

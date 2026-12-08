import { useEffect, useRef, type ReactNode } from "react";
import { useOverlay } from "../overlay.js";
import "./primitives.css";

/**
 * A button with a non-modal panel next to it (transfers, later the
 * notification inbox). The caller owns open, so other code can open it (a
 * transfer just started). It does not take focus when it opens; Escape
 * (from the button or inside) and a click outside close it.
 */
export function Popover({
  open,
  onOpenChange,
  trigger,
  label,
  children,
  placement = "down",
  className = "",
  buttonClassName = "btn ghost",
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Button content. */
  trigger: ReactNode;
  /** Accessible name of the button and the panel. */
  label: string;
  children: ReactNode;
  placement?: "down" | "up";
  className?: string;
  buttonClassName?: string;
}) {
  const root = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  useOverlay(panel, open);

  useEffect(() => {
    if (!open) return;
    const down = (e: MouseEvent) => root.current?.contains(e.target as Node) || onOpenChange(false);
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || !root.current?.contains(document.activeElement)) return;
      e.preventDefault();
      onOpenChange(false);
      button.current?.focus();
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
  }, [open, onOpenChange]);

  return (
    <div className={`popover-root ${className}`.trim()} ref={root}>
      <button ref={button} type="button" className={buttonClassName} aria-label={label} aria-expanded={open} onClick={() => onOpenChange(!open)}>
        {trigger}
      </button>
      {open ? (
        <div ref={panel} className={`popover ${placement}`} role="dialog" aria-label={label}>
          {children}
        </div>
      ) : null}
    </div>
  );
}

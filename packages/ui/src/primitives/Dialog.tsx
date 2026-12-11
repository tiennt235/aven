import { X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useOverlay } from "../overlay.js";
import { focusables } from "./focus.js";
import { IconButton } from "./IconButton.js";
import "./primitives.css";

/**
 * A modal dialog over a dimmed page. Focus moves into it when it opens (the
 * first [autofocus] element, else the first field or button after the
 * title bar, else the dialog itself), Tab and Shift+Tab stay inside it, and
 * focus returns to where it was when it closes. Escape or a click on the
 * backdrop closes it.
 *
 * `alert` makes it an alertdialog (a question that interrupts, such as a
 * confirm), described by the element `describedBy` names. `returnFocus`
 * replaces the return to the opener: it runs after the dialog has gone,
 * for callers whose opener may be gone too (a tab that closed).
 */
export function Dialog({
  title,
  onClose,
  children,
  wide,
  className = "",
  alert,
  describedBy,
  returnFocus,
}: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  wide?: boolean;
  className?: string;
  alert?: boolean;
  describedBy?: string;
  returnFocus?: () => void;
}) {
  const backdrop = useRef<HTMLDivElement>(null);
  const dialog = useRef<HTMLDivElement>(null);
  const titleId = useId();
  useOverlay(backdrop);

  // Where focus was when the dialog opened, read at first render: React's
  // autoFocus moves focus into the dialog before any effect runs.
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  const returnRef = useRef(returnFocus);
  returnRef.current = returnFocus;

  // Initial focus, and focus restore on close.
  useLayoutEffect(() => {
    const el = dialog.current!;
    if (!el.contains(document.activeElement)) {
      const body = el.querySelector<HTMLElement>(".dialog-body");
      const target =
        el.querySelector<HTMLElement>("[autofocus], [data-autofocus]") ?? (body ? focusables(body)[0] : undefined) ?? el;
      target.focus();
    }
    return () => {
      const back = returnRef.current;
      // After the commit that removed the dialog, so the caller sees the new page; only when it
      // has gone (StrictMode runs this cleanup once with the dialog still mounted).
      if (back) return void setTimeout(() => !el.isConnected && back());
      if (opener && opener.isConnected && opener !== document.body) opener.focus();
    };
  }, [opener]);

  // Escape closes, wherever focus is inside the dialog.
  useEffect(() => {
    const key = (e: globalThis.KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) onClose();
    };
    document.addEventListener("keydown", key);
    return () => document.removeEventListener("keydown", key);
  }, [onClose]);

  const trap = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "Tab") return;
    const items = focusables(dialog.current!);
    if (items.length === 0) {
      e.preventDefault();
      return;
    }
    const first = items[0]!;
    const last = items.at(-1)!;
    const active = document.activeElement;
    if (e.shiftKey && (active === first || active === dialog.current)) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && active === last) {
      e.preventDefault();
      first.focus();
    }
  };

  return (
    <div className="modal-backdrop" ref={backdrop} onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={dialog}
        className={`modal ${wide ? "wide" : ""} ${className}`.trim()}
        role={alert ? "alertdialog" : "dialog"}
        aria-modal="true"
        aria-labelledby={titleId}
        aria-describedby={describedBy}
        tabIndex={-1}
        onKeyDown={trap}
      >
        <header className="modal-head">
          <h2 id={titleId}>{title}</h2>
          <IconButton icon={X} label="Close dialog" onClick={onClose} />
        </header>
        <div className="modal-body dialog-body">{children}</div>
      </div>
    </div>
  );
}

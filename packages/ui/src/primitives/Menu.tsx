import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState, type ButtonHTMLAttributes, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon, ICON } from "../icons.js";
import { useOverlay } from "../overlay.js";
import { moveFocus } from "./focus.js";
import { useTooltip } from "./Tooltip.js";
import "./primitives.css";

const ITEM = '[role^="menuitem"]:not([disabled])';

/**
 * A button that opens a menu below it. Opening focuses the first item (or
 * an [autofocus] field inside); ArrowUp/ArrowDown/Home/End move between
 * items; Escape closes and returns focus to the button; Tab or a click
 * outside closes. children gets close() for items that act and then close.
 */
export function MenuButton({
  label,
  menuLabel,
  children,
  disabled,
  buttonClassName = "btn",
  menuClassName = "",
  onOpenChange,
  buttonLabel,
  placement = "down",
  defaultOpen = false,
  tooltip = false,
}: {
  /** Button text; a chevron follows it. The button's accessible name is this text. */
  label: ReactNode;
  /** Accessible name of the menu. */
  menuLabel: string;
  children: (close: () => void) => ReactNode;
  disabled?: boolean;
  buttonClassName?: string;
  menuClassName?: string;
  onOpenChange?: (open: boolean) => void;
  /** Accessible name when the label is not plain text (an icon, a status dot). */
  buttonLabel?: string;
  /** Open above the button (a bottom bar) instead of below. */
  placement?: "down" | "up";
  /** Open on mount (another control asked for this menu). */
  defaultOpen?: boolean;
  /** Show buttonLabel as a tooltip: for an icon label (an icon menu button, like an IconButton). */
  tooltip?: boolean;
}) {
  const [open, setOpenState] = useState(defaultOpen);
  const root = useRef<HTMLDivElement>(null);
  const { anchorProps, tooltip: tip } = useTooltip<HTMLButtonElement>(tooltip ? (buttonLabel ?? "") : "", false);
  const button = anchorProps.ref;
  const menu = useRef<HTMLDivElement>(null);
  useOverlay(menu, open);

  const setOpen = (v: boolean) => {
    setOpenState(v);
    onOpenChange?.(v);
  };
  const close = (refocus = false) => {
    setOpen(false);
    if (refocus) button.current?.focus();
  };

  // Focus the first item on open; close on a click outside.
  useEffect(() => {
    if (!open) return;
    const el = menu.current;
    if (el && !el.contains(document.activeElement)) {
      (el.querySelector<HTMLElement>("[autofocus]") ?? el.querySelector<HTMLElement>(ITEM) ?? el).focus();
    }
    const down = (e: MouseEvent) => root.current?.contains(e.target as Node) || close();
    // Escape with focus outside the menu (the menu's own handler takes it first when focus is inside).
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        e.preventDefault();
        close(true);
      }
    };
    document.addEventListener("mousedown", down);
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("mousedown", down);
      document.removeEventListener("keydown", key);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  const onMenuKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return close(true);
    }
    if (e.key === "Tab") return close();
    // Arrow keys belong to fields (a prompt textarea) when one has focus.
    if (!(e.target as HTMLElement).matches('[role^="menuitem"]')) return;
    const items = [...(menu.current?.querySelectorAll<HTMLElement>(ITEM) ?? [])];
    if (moveFocus(items, e.key, true)) e.preventDefault();
  };

  const onButtonKey = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !open) {
      e.preventDefault();
      setOpen(true);
    }
  };

  return (
    <div className="menu-root" ref={root}>
      <button
        ref={button}
        type="button"
        className={`${buttonClassName} menu-button`}
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label={buttonLabel}
        disabled={disabled}
        onClick={() => (open ? close() : setOpen(true))}
        onKeyDown={onButtonKey}
        onMouseEnter={anchorProps.onMouseEnter}
        onMouseLeave={anchorProps.onMouseLeave}
        onFocus={anchorProps.onFocus}
        onBlur={anchorProps.onBlur}
        onMouseDown={anchorProps.onMouseDown}
      >
        <span>{label}</span>
        <Icon icon={ChevronDown} size={ICON.sm} />
      </button>
      {open ? null : tip}
      {open ? (
        <div ref={menu} className={`menu ${placement === "up" ? "menu-up" : ""} ${menuClassName}`.trim()} role="menu" aria-label={menuLabel} tabIndex={-1} onKeyDown={onMenuKey}>
          {children(() => close(true))}
        </div>
      ) : null}
    </div>
  );
}

/** A menu entry; role="menuitemradio" with aria-checked for a choice among several. */
export function MenuItem({ className = "", children, role = "menuitem", ...rest }: ButtonHTMLAttributes<HTMLButtonElement>) {
  return (
    <button type="button" role={role} tabIndex={-1} className={`menu-item ${className}`.trim()} {...rest}>
      {children}
    </button>
  );
}

export function MenuSeparator() {
  return <div className="menu-sep" role="separator" />;
}

/** A small heading inside a menu. */
export function MenuLabel({ children }: { children: ReactNode }) {
  return (
    <div className="menu-label" role="presentation">
      {children}
    </div>
  );
}

/**
 * A menu the caller opens and places: an anchored menu whose button lives
 * elsewhere, or a right-click menu (ContextMenu). Same keyboard as
 * MenuButton: focus goes to the first item, Up/Down/Home/End move, Escape
 * closes and gives focus back to where it was, Tab or a click outside
 * closes.
 */
export function MenuPanel({
  label,
  onClose,
  children,
  className = "",
  style,
  restoreFocus = true,
  ignoreOutside,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  style?: CSSProperties;
  /** Give focus back to the element that had it when the menu opened (default). */
  restoreFocus?: boolean;
  /** Mousedowns on these elements (the menu's own toggle button) do not close it. */
  ignoreOutside?: string;
}) {
  const el = useRef<HTMLDivElement>(null);
  const [opener] = useState(() => document.activeElement as HTMLElement | null);
  useOverlay(el);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  useEffect(() => {
    const menu = el.current!;
    (menu.querySelector<HTMLElement>(ITEM) ?? menu).focus();
    const down = (e: MouseEvent) => {
      const t = e.target as HTMLElement;
      if (menu.contains(t) || (ignoreOutside && t.closest?.(ignoreOutside))) return;
      closeRef.current();
    };
    document.addEventListener("mousedown", down);
    return () => {
      document.removeEventListener("mousedown", down);
      // Only when focus was in the menu: by now React has removed it, which leaves focus on body.
      const active = document.activeElement;
      const lost = !active || active === document.body || menu.contains(active);
      if (restoreFocus && lost && opener?.isConnected && opener !== document.body) opener.focus();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const onKey = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return closeRef.current();
    }
    if (e.key === "Tab") return closeRef.current();
    if (!(e.target as HTMLElement).matches('[role^="menuitem"]')) return;
    const items = [...e.currentTarget.querySelectorAll<HTMLElement>(ITEM)];
    if (moveFocus(items, e.key, true)) e.preventDefault();
  };

  return (
    <div ref={el} className={`menu ${className}`.trim()} role="menu" aria-label={label} tabIndex={-1} style={style} onKeyDown={onKey}>
      {children}
    </div>
  );
}

/** Where a contextmenu event asks for its menu: the pointer, or the focused element for Shift+F10 and the Menu key. */
export function menuPoint(e: { clientX: number; clientY: number; target: EventTarget }): { x: number; y: number } {
  if (e.clientX !== 0 || e.clientY !== 0) return { x: e.clientX, y: e.clientY };
  const r = (e.target as HTMLElement).getBoundingClientRect?.();
  return r ? { x: r.left + 8, y: r.bottom } : { x: 0, y: 0 };
}

const MENU_W = 220;

/** A right-click menu at a viewport point, kept on screen. */
export function ContextMenu({
  x,
  y,
  label,
  onClose,
  children,
  className = "",
  ignoreOutside,
}: {
  x: number;
  y: number;
  label: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  /** Mousedowns on these elements (the menu's own toggle button) do not close it. */
  ignoreOutside?: string;
}) {
  const vw = globalThis.innerWidth || 1024;
  const vh = globalThis.innerHeight || 768;
  const left = Math.max(4, Math.min(x, vw - MENU_W - 4));
  // Near the bottom edge it opens upward from the point. top: auto, or
  // .menu's own top would apply too and squeeze the menu below the window.
  const style: CSSProperties = y > vh - 240 ? { position: "fixed", left, top: "auto", bottom: Math.max(4, vh - y) } : { position: "fixed", left, top: y };
  // In a portal: an animated (transformed) ancestor would move a fixed menu off the pointer.
  return createPortal(
    <MenuPanel label={label} onClose={onClose} className={`context-menu ${className}`.trim()} style={style} {...(ignoreOutside ? { ignoreOutside } : {})}>
      {children}
    </MenuPanel>,
    document.body,
  );
}

import { ChevronDown } from "lucide-react";
import { useEffect, useRef, useState, type ButtonHTMLAttributes, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { Icon, ICON } from "../icons.js";
import { useOverlay } from "../overlay.js";
import { moveFocus } from "./focus.js";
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
}) {
  const [open, setOpenState] = useState(defaultOpen);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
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
      >
        <span>{label}</span>
        <Icon icon={ChevronDown} size={ICON.sm} />
      </button>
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

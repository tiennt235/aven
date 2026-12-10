import { forwardRef, isValidElement, useImperativeHandle, type ButtonHTMLAttributes, type ReactElement } from "react";
import type { LucideIcon } from "lucide-react";
import { Icon, ICON } from "../icons.js";
import { useTooltip } from "./Tooltip.js";

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "aria-label" | "title"> {
  /** A Lucide icon, or a rendered mark (`<Octicon …/>`, `<BrandMark …/>`) for a third-party product. */
  icon: LucideIcon | ReactElement;
  /** Accessible name, also shown as the tooltip. While busy, pass the busy wording ("Refreshing…"). */
  label: string;
  iconSize?: number;
  /** Show the label as a tooltip (default true). */
  tooltip?: boolean;
  /** What the action does, when the label alone does not say it: after the label in the tooltip, and the accessible description. */
  description?: string;
  /** A keyboard shortcut shown after the label in the tooltip ("Save · ⌘S"); also pass aria-keyshortcuts. */
  shortcut?: string;
  /** Working: the icon spins (static under reduced motion), the button is disabled and aria-busy. */
  busy?: boolean;
}

/** A square button holding only an icon: the label is its accessible name and its tooltip. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, label, iconSize = ICON.md, tooltip = true, description, shortcut, busy = false, disabled, className = "", type = "button", onMouseEnter, onMouseLeave, onFocus, onBlur, onMouseDown, ...rest },
  ref,
) {
  const { anchorProps, tooltip: tip } = useTooltip<HTMLButtonElement>(tooltip ? `${label}${description ? `: ${description}` : ""}${shortcut ? ` · ${shortcut}` : ""}` : "", false);
  useImperativeHandle(ref, () => anchorProps.ref.current!, [anchorProps.ref]);
  return (
    <>
      <button
        ref={anchorProps.ref}
        type={type}
        className={`icon-btn ${className}`.trim()}
        aria-label={label}
        aria-busy={busy || undefined}
        aria-description={description}
        disabled={busy || disabled}
        onMouseEnter={(e) => (anchorProps.onMouseEnter(), onMouseEnter?.(e))}
        onMouseLeave={(e) => (anchorProps.onMouseLeave(), onMouseLeave?.(e))}
        onFocus={(e) => (anchorProps.onFocus(e), onFocus?.(e))}
        onBlur={(e) => (anchorProps.onBlur(), onBlur?.(e))}
        onMouseDown={(e) => (anchorProps.onMouseDown(), onMouseDown?.(e))}
        {...rest}
      >
        {isValidElement(icon) ? icon : <Icon icon={icon as LucideIcon} size={iconSize} />}
      </button>
      {tip}
    </>
  );
});

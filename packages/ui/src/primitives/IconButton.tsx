import { forwardRef, useImperativeHandle, type ButtonHTMLAttributes } from "react";
import type { LucideIcon } from "lucide-react";
import { Icon, ICON } from "../icons.js";
import { useTooltip } from "./Tooltip.js";

export interface IconButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "children" | "aria-label" | "title"> {
  icon: LucideIcon;
  /** Accessible name, also shown as the tooltip. */
  label: string;
  iconSize?: number;
  /** Show the label as a tooltip (default true). */
  tooltip?: boolean;
}

/** A square button holding only an icon: the label is its accessible name and its tooltip. */
export const IconButton = forwardRef<HTMLButtonElement, IconButtonProps>(function IconButton(
  { icon, label, iconSize = ICON.md, tooltip = true, className = "", type = "button", onMouseEnter, onMouseLeave, onFocus, onBlur, onMouseDown, ...rest },
  ref,
) {
  const { anchorProps, tooltip: tip } = useTooltip<HTMLButtonElement>(tooltip ? label : "", false);
  useImperativeHandle(ref, () => anchorProps.ref.current!, [anchorProps.ref]);
  return (
    <>
      <button
        ref={anchorProps.ref}
        type={type}
        className={`icon-btn ${className}`.trim()}
        aria-label={label}
        onMouseEnter={(e) => (anchorProps.onMouseEnter(), onMouseEnter?.(e))}
        onMouseLeave={(e) => (anchorProps.onMouseLeave(), onMouseLeave?.(e))}
        onFocus={(e) => (anchorProps.onFocus(e), onFocus?.(e))}
        onBlur={(e) => (anchorProps.onBlur(), onBlur?.(e))}
        onMouseDown={(e) => (anchorProps.onMouseDown(), onMouseDown?.(e))}
        {...rest}
      >
        <Icon icon={icon} size={iconSize} />
      </button>
      {tip}
    </>
  );
});

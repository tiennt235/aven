import { useId } from "react";
import { useTheme } from "../theme/engine.js";
import { MARK_DARK, MARK_LIGHT, MARK_VIEWBOX } from "./markSvg.js";

/**
 * The Aven mark (brand/aven-mark.svg), inline so it scales crisply at 16 to 40px. Light schemes get the
 * on-light tone (deeper greens that hold on sage paper). Decorative by default: give `label` when the
 * mark is the only thing naming Aven.
 */
export function AvenMark({ size = 18, label, className }: { size?: number; label?: string; className?: string }) {
  const prefix = `am${useId().replace(/[^a-zA-Z0-9_-]/g, "")}-`;
  const light = useTheme().applied.scheme === "light";
  const html = (light ? MARK_LIGHT : MARK_DARK).replaceAll("@", prefix);
  return (
    <svg
      className={className ? `aven-mark ${className}` : "aven-mark"}
      width={size}
      height={size}
      viewBox={MARK_VIEWBOX}
      data-tone={light ? "light" : "dark"}
      {...(label ? { role: "img", "aria-label": label } : { "aria-hidden": true })}
      focusable="false"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

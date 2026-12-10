import type { ComponentType } from "react";
import type { LucideIcon } from "lucide-react";

/** Icon sizes: 16px in controls and rows, 18px in the main navigation, 14px in dense tab strips. */
export const ICON = { sm: 14, md: 16, nav: 18, lg: 20 } as const;

/**
 * A Lucide icon at the UI's size and stroke (1.75, currentColor). Decorative:
 * the button or row around it carries the accessible name.
 */
export function Icon({ icon: Glyph, size = ICON.md }: { icon: LucideIcon; size?: number }) {
  return <Glyph className="icon" size={size} strokeWidth={1.75} aria-hidden="true" focusable="false" />;
}

/** A Primer Octicon component (`@primer/octicons-react`), GitHub's own icons. */
export type OcticonGlyph = ComponentType<{ size?: number; className?: string; "aria-hidden"?: boolean | "true" | "false"; focusable?: string; style?: React.CSSProperties }>;

/**
 * A GitHub Octicon at a Lucide size: the 16-unit glyph is drawn at 15/16 of the box with the rest as padding, so its
 * filled 1.5-unit strokes sit at the optical size and weight of a 1.75-stroke Lucide icon at the same px.
 * Decorative, like Icon. Used for GitHub only (pull request states, Open on GitHub, Create PR).
 */
export function Octicon({ icon: Glyph, size = ICON.md }: { icon: OcticonGlyph; size?: number }) {
  const inner = (size * 15) / 16;
  return <Glyph className="icon octicon" size={inner} style={{ padding: (size - inner) / 2, boxSizing: "content-box" }} aria-hidden="true" focusable="false" />;
}

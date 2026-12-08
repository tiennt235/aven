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

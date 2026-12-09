import type { CSSProperties } from "react";
import type { Scheme, Variant } from "./tokens.js";

/**
 * A small picture of a theme: page, shelf, a panel with two text lines,
 * the accent, three state marks and a terminal line in its ANSI colors.
 * Decorative: the card or block it sits in names the theme.
 */
export function ThemeSwatch({ variant: v, scheme, className = "" }: { variant: Variant; scheme: Scheme; className?: string }) {
  const style = {
    "--sw-bg": v.background,
    "--sw-surface": v.surface,
    "--sw-elevated": v["surface-elevated"],
    "--sw-border": v.border,
    "--sw-fg": v.foreground,
    "--sw-muted": v["muted-foreground"],
    "--sw-accent": v["aven-accent"],
    "--sw-term": v["term-bg"],
    colorScheme: scheme,
  } as CSSProperties;
  return (
    <span className={`theme-swatch ${className}`} style={style} aria-hidden>
      <span className="sw-shelf">
        <span className="sw-row on" />
        <span className="sw-row" />
        <span className="sw-row" />
      </span>
      <span className="sw-main">
        <span className="sw-panel">
          <span className="sw-line" />
          <span className="sw-line short" />
          <span className="sw-marks">
            <span className="sw-button" />
            <i style={{ background: v.success }} />
            <i style={{ background: v.warning }} className="diamond" />
            <i style={{ background: v.danger }} className="square" />
          </span>
        </span>
        <span className="sw-term">
          <b style={{ background: v.ansi.green }} />
          <b style={{ background: v.ansi.blue }} />
          <b style={{ background: v.ansi.yellow }} />
          <b style={{ background: v.ansi.red }} />
          <b style={{ background: v["term-fg"] }} className="long" />
        </span>
      </span>
    </span>
  );
}

/**
 * The semantic color tokens a theme sets: the names of the custom
 * properties in styles.css, without the leading "--". theme.schema.json
 * and the daemon's get_theme tool list the same names (tests check both).
 */
export const TOKENS = [
  "background",
  "surface",
  "surface-elevated",
  "surface-hover",
  "foreground",
  "muted-foreground",
  "subtle-foreground",
  "border",
  "border-strong",
  "control-border",
  "aven-accent",
  "aven-accent-hover",
  "on-accent",
  "success",
  "warning",
  "danger",
  "on-danger",
  "info",
  "on-attention",
  "attention-bg",
  "merged",
  "term-bg",
  "term-fg",
  "term-cursor",
  "term-selection",
] as const;
export type Token = (typeof TOKENS)[number];

/** The terminal's 16 ANSI colors, in xterm's ITheme names. */
export const ANSI = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const;
export type AnsiName = (typeof ANSI)[number];

/** What each token is for: shown to agents (get_theme) and in the docs. */
export const TOKEN_ROLES: Record<Token, string> = {
  background: "page behind panels",
  surface: "shelves: sidebar, tab strips, bars",
  "surface-elevated": "panels, menus, inputs, the active row",
  "surface-hover": "hover fill of rows and icon buttons",
  foreground: "primary text (4.5:1 on the three layers)",
  "muted-foreground": "secondary text (4.5:1)",
  "subtle-foreground": "placeholders, tertiary text (4.5:1)",
  border: "dividers and panel edges",
  "border-strong": "hovered panels, scrollbars",
  "control-border": "edges of inputs and selects (3:1)",
  "aven-accent": "primary buttons, selection, focus, links (4.5:1 as text)",
  "aven-accent-hover": "hover of primary buttons",
  "on-accent": "text on the accent (4.5:1)",
  success: "running agents, connected machines, passing checks",
  warning: "waiting agents (needs you), pending checks",
  danger: "errors, failed checks, destructive buttons",
  "on-danger": "text on danger",
  info: "completed agents",
  "on-attention": "text on the warning fill",
  "attention-bg": "tint of rows that need the user",
  merged: "merged pull requests",
  "term-bg": "terminal background",
  "term-fg": "terminal text",
  "term-cursor": "terminal cursor",
  "term-selection": "terminal selection (may be translucent: #rrggbbaa or rgba())",
};

export type Scheme = "light" | "dark";
export type Variant = Record<Token, string> & { ansi: Record<AnsiName, string> };

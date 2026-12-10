---
name: Aven
description: "Aven — Work, connected. A calm, dense workspace for one developer running many coding agents."
colors:
  background: "#f4f6f2"
  surface: "#eaeee7"
  surface-elevated: "#ffffff"
  surface-hover: "#e1e7de"
  foreground: "#161d18"
  muted-foreground: "#535e56"
  subtle-foreground: "#636e66"
  border: "#d8ded5"
  border-strong: "#bec7bb"
  control-border: "#7d887f"
  aven-accent: "#4a6844"
  aven-accent-hover: "#3d5838"
  on-accent: "#ffffff"
  success: "#2b6c47"
  warning: "#85570e"
  danger: "#ae3838"
  on-danger: "#ffffff"
  info: "#2b6688"
  attention-bg: "#f7eddb"
  merged: "#6f4fae"
  term-bg: "#fafbf9"
  dark-background: "#111513"
  dark-surface: "#191f1b"
  dark-surface-elevated: "#222a24"
  dark-surface-hover: "#29332b"
  dark-foreground: "#edf1eb"
  dark-muted-foreground: "#a1aca2"
  dark-subtle-foreground: "#869288"
  dark-border: "#303a32"
  dark-border-strong: "#414d43"
  dark-control-border: "#69756b"
  dark-aven-accent: "#a3b99b"
  dark-aven-accent-hover: "#b9cbaf"
  dark-on-accent: "#111513"
  dark-success: "#83b89a"
  dark-warning: "#d6ad70"
  dark-danger: "#d98282"
  dark-on-danger: "#111513"
  dark-info: "#86afc5"
  dark-attention-bg: "#2a2619"
  dark-merged: "#b59ce4"
  dark-term-bg: "#0f1311"
typography:
  display:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "20px"
    fontWeight: 600
    lineHeight: 1.25
  title:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.3
  body:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.4
  secondary:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.35
  caption:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.3
  micro:
    fontFamily: "Inter, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 600
    letterSpacing: "0.06em"
  code:
    fontFamily: "JetBrains Mono, ui-monospace, Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
rounded:
  sm: "5px"
  md: "7px"
  lg: "10px"
  xl: "14px"
  pill: "999px"
spacing:
  "1": "2px"
  "2": "4px"
  "3": "6px"
  "4": "8px"
  "5": "12px"
  "6": "16px"
  "7": "24px"
  "8": "32px"
components:
  button:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.foreground}"
    typography: "{typography.caption}"
    rounded: "{rounded.md}"
    padding: "4px 10px"
  button-primary:
    backgroundColor: "{colors.aven-accent}"
    textColor: "{colors.on-accent}"
    typography: "{typography.caption}"
    rounded: "{rounded.md}"
    padding: "4px 10px"
  button-primary-hover:
    backgroundColor: "{colors.aven-accent-hover}"
    textColor: "{colors.on-accent}"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.md}"
    padding: "4px 10px"
  input:
    backgroundColor: "{colors.surface-elevated}"
    textColor: "{colors.foreground}"
    rounded: "{rounded.md}"
    padding: "5px 8px"
  panel:
    backgroundColor: "{colors.surface-elevated}"
    rounded: "{rounded.lg}"
    padding: "16px 20px"
  nav-row:
    backgroundColor: "transparent"
    textColor: "{colors.foreground}"
    typography: "{typography.secondary}"
    rounded: "{rounded.md}"
    padding: "4px 8px"
    height: "26px"
  nav-row-active:
    backgroundColor: "{colors.surface-elevated}"
  tag:
    textColor: "{colors.muted-foreground}"
    rounded: "{rounded.pill}"
    padding: "1px 7px"
  badge-attention:
    backgroundColor: "{colors.warning}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.pill}"
    padding: "0 6px"
  menu:
    backgroundColor: "{colors.surface-elevated}"
    rounded: "{rounded.lg}"
    padding: "4px"
  modal:
    backgroundColor: "{colors.surface-elevated}"
    rounded: "{rounded.xl}"
---

# Design System: Aven

## Overview

**Brand: Aven — Work, connected.** "Work should create knowledge, not just output." Calm, not sterile; technical, not intimidating; intelligent, not futuristic; organic, not corporate; powerful without noise.

**Creative North Star: "The Quiet Control Room"**

Aven is the room the developer glances into between other work: many agents on many machines, and the one question that matters is "who needs me?". The interface stays still and low-contrast until something changes. Then that thing (an agent waiting for input, a failed check, a dropped machine) is the only colored, shaped mark on screen. Terminals are the content; everything else is a thin frame around them.

Density is a feature. Rows are 24 to 28px, type runs 11 to 20px, and panels are bordered flat surfaces with no decoration. The palette is a green-grey family: deep moss charcoal in dark mode (the brief's own values) and pale sage paper in light mode, derived from the same hues. One muted sage accent is the only brand color. It marks selection, primary actions and focus. Dark is the reference theme. That look is the default theme, Aven Green; five more built-in themes and the user's own theme files swap the token values (see Themes), and the mode follows the OS unless the user picks Light or Dark.

References for quality only, never to copy: Linear (hierarchy, interaction), Cursor (developer workflow), Vercel (restraint), Obsidian (connected knowledge). Avoid AI gradients, glows, oversized rounded cards, excess whitespace, excess accent, chatbot layouts, and decoration that carries no information.

The source of truth is `packages/ui/src/styles.css` (tokens at the top) plus the per-feature files `home/home.css`, `instant/instant.css`, `knowledge/knowledge.css`, `profiles/profiles.css` and `access/access.css`, which use the same tokens. `packages/ui/src/tokens.test.ts` checks every token pair below for WCAG AA in both themes.

**Key Characteristics:**
- One sans family (Inter) for every UI role; one monospace (JetBrains Mono) for terminals, paths, branches, ports and code. Both are bundled.
- Color only for state and the single accent; neutrals everywhere else.
- Every state mark has its own shape, so status reads without color.
- Thin borders and subtle surface steps instead of shadows; shadows only on things that float (menus, the instant-session window, dialogs).
- Keyboard-reachable, with a visible focus ring on every control.

## Colors

A green-grey neutral family, one sage accent, and a small fixed state vocabulary. Light and dark each have their own values (frontmatter keys prefixed `dark-`). The values below are Aven Green, the default theme; `styles.css` keeps them as the fallback, and `tokens.test.ts` checks they equal the theme's.

### Layers
- **Background** `--background` (`#f4f6f2` / `#111513`): the page, behind panels and around the terminals' chrome.
- **Surface** `--surface` (`#eaeee7` / `#191f1b`): shelves, meaning the sidebar, tab strips and exit bars. One step from Background.
- **Surface elevated** `--surface-elevated` (`#ffffff` / `#222a24`): panels, menus, inputs, the active sidebar row.
- **Surface hover** `--surface-hover` (`#e1e7de` / `#29332b`): the hover fill of rows and icon buttons, on any layer.
- **Terminal** `--term-bg` (`#fafbf9` / `#0f1311`): the xterm background. The theme also passes `--term-fg`, `--term-cursor` and `--term-selection` to xterm. Programs pick their own truecolor text (Claude Code's subtle grey is 2.1 to 2.6:1 on these backgrounds); the terminal's minimum contrast (4.5:1 by default, Settings › Terminal) lifts such text, so a theme does not need to fight it.
- **Terminal grid:** no CSS transform on the xterm element to pixel-snap it. Chromium already puts a composited WebGL canvas on a device pixel at a fractional layout position; a fractional translate turns that off and resamples every glyph.

### Text and lines
- **Foreground** `--foreground` (`#161d18` / `#edf1eb`) and **Muted** `--muted-foreground` (`#535e56` / `#a1aca2`): primary and secondary text.
- **Subtle** `--subtle-foreground` (`#636e66` / `#869288`): placeholders, hollow marks and tertiary text. It is AA on the three layers but not on `--surface-hover`.
- **Border** `--border` (`#d8ded5` / `#303a32`): dividers and panel edges. **Border strong** `--border-strong`: hovered panels and scrollbars.
- **Control border** `--control-border` (`#7d887f` / `#69756b`): the edges of inputs and selects, at 3:1 or more on every layer (WCAG 1.4.11). Dividers keep `--border`.

### Accent
- **Sage** `--aven-accent` (`#4a6844` / `#a3b99b`), hover `--aven-accent-hover` (`#3d5838` / `#b9cbaf`): primary buttons, the active tab's top edge, selected rows (as a 10 to 12% tint, `--selected`), focus rings and links. Text on it uses `--on-accent`.

### State
- **Success** `--success` (`#2b6c47` / `#83b89a`): running agents, connected machines, passing checks, open PRs.
- **Warning** `--warning` (`#85570e` / `#d6ad70`): waiting agents (`--attention` is an alias, the "needs you" color, with `--attention-bg` for rows that need the user), connecting machines, pending checks, uncommitted changes.
- **Info** `--info` (`#2b6688` / `#86afc5`): completed agents.
- **Danger** `--danger` (`#ae3838` / `#d98282`): failed agents, errors, failed checks, closed PRs, destructive buttons (text `--on-danger`).
- **Merged** `--merged` (`#6f4fae` / `#b59ce4`): merged PRs only. It is the one hue outside the brief, kept for the GitHub convention.
- **Status aliases** used by the status marks: `--status-running` (success), `--status-waiting` (warning), `--status-completed` (info), `--status-failed` (danger), `--status-idle` (muted).

### Contrast

Measured with WCAG 2.1 relative luminance, and enforced by `tokens.test.ts`.

| Token | Light on background / surface / elevated | Dark on background / surface / elevated |
|---|---|---|
| foreground | 15.8 / 14.6 / 17.2 | 16.1 / 14.7 / 12.9 |
| muted-foreground | 6.2 / 5.8 / 6.8 | 7.8 / 7.1 / 6.3 |
| subtle-foreground | 4.9 / 4.5 / 5.3 | 5.7 / 5.2 / 4.5 |
| aven-accent | 5.8 / 5.3 / 6.3 | 8.7 / 8.0 / 7.0 |
| success | 5.8 / 5.4 / 6.3 | 8.1 / 7.4 / 6.5 |
| warning | 5.7 / 5.3 / 6.2 | 8.8 / 8.0 / 7.1 |
| danger | 5.6 / 5.2 / 6.1 | 6.5 / 6.0 / 5.2 |
| info | 5.7 / 5.3 / 6.3 | 7.8 / 7.1 / 6.3 |
| merged | 5.7 / 5.3 / 6.2 | 7.8 / 7.1 / 6.2 |
| control-border (3:1) | 3.4 / 3.1 / 3.7 | 3.8 / 3.5 / 3.1 |

On fills: white on the accent is 6.3:1 and white on danger 6.1:1 (light). `#111513` on the accent is 8.7:1, on warning 8.8:1 and on danger 6.5:1 (dark).

**Changes from the brief, recorded:** the brief's `--subtle-foreground` `#707d73` is 4.27 / 3.89 / 3.42:1, which fails AA for text, so dark uses `#869288`. `--control-border` is added, because the brief's `--border` (1.4:1) and `--border-strong` (1.9:1) are too faint for control edges. Light values are not in the brief; they are derived from its hues.

### Named Rules
**The State-Only Color Rule.** Hue appears only for the accent and the state colors above. Decoration, section headers and icons stay neutral. One recorded exception: project monograms (see Project icon) wear one of eight muted identity tints, light enough (dark enough in dark mode) that none reads as a state.

**The No Subtle On Hover Rule.** `--subtle-foreground` drops below AA on `--surface-hover`. Rows that change fill on hover carry muted or foreground text.

## Themes

Themes swap the values of the semantic tokens, never the token set or the components. Source: `packages/ui/src/theme/` (tokens, built-ins, validation, engine, Appearance); the file format is in `docs/themes.md` and `theme.schema.json`.

- **Built-in:** Aven Green (default), Graphite (ink and chalk, no hue), Clay (warm neutrals, terracotta), Harbor (navy and blue), High contrast (7:1 text, strong borders) and Paper (light only, white and teal). Each has light and dark unless named; each passes the Contrast table's checks in `tokens.test.ts`, plus every ANSI color at 4.5:1 on `--term-bg` and 7:1 for High contrast.
- **Tokens:** the 25 semantic tokens (`tokens.ts`: layers, text and lines, accent, state, attention, merged, terminal) and the 16 ANSI colors. Derived values (`--selected`, `--focus`, `--scrim`, the shadows) are computed from them, so a theme cannot make them inconsistent.
- **Applying:** the engine writes one `<style id="aven-theme">` of `:root:root` variables and sets `data-scheme` and `color-scheme` on `<html>`. The last applied CSS is cached in localStorage so the first paint already wears the theme. Terminals, the code editor and the knowledge graph repaint through `onThemeChange`; nothing else listens, because everything else reads variables.
- **Accent override:** replaces `--aven-accent` and derives its hover and `--on-accent`. A color that would read below 4.5:1 as a link is mixed toward the foreground until it passes, and Appearance says so.
- **Settings › Appearance** (first panel of Settings): the themes as a radiogroup of cards (a swatch of background, surface, accent, the four states and a terminal line, then the name and modes), Mode as a three-way segmented control (disabled with a note for one-mode themes), the accent color input with Reset, contrast warnings for user themes, Import theme…, Export current theme and Delete (inline confirm) for user themes, and the folder path with Open folder on desktop. Broken files are listed with their errors, not dropped silently.
- **Agent-made themes:** Aven's `create_theme` and `apply_theme` cards show the same swatch, the problems, contrast warnings and the JSON collapsed; Run saves and applies on the device that clicked.

### Named Rules
**The Tokens Only Rule.** A theme changes token values only. A component that needs a color a theme cannot set is using a raw value; give it a token instead.

## Typography

**UI Font:** Inter (variable, 100 to 900), fallback `system-ui, -apple-system, "Segoe UI", "Noto Sans", sans-serif`.
**Code Font:** JetBrains Mono (variable, 100 to 800), fallback `ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, monospace`. The terminal is different: its stack (`packages/ui/src/fonts.ts`) puts the native monospace of the OS first (SF Mono / Menlo, Cascadia Mono / Consolas, DejaVu Sans Mono / Ubuntu Mono / Noto Sans Mono), then JetBrains Mono, then symbol and emoji fallbacks. Settings › Terminal can name another family; defaults are 13px on macOS and 14px elsewhere, line height 1, regular and bold (700, VS Code's default; the bundled face is variable and the native ones have a real bold, so nothing is synthesised), and a minimum contrast of 4.5:1.

Both are SIL OFL 1.1, bundled as woff2 in `packages/ui/src/fonts/`: Latin, Latin Extended and Vietnamese, plus Inter Latin italic for markdown and a JetBrains Mono symbols subset (box drawing, blocks, arrows, the marks agent CLIs print), cut from the 2.304 release with pyftsubset. Inter comes from `@fontsource-variable/inter` 5.3.1; only the files are copied, with no runtime package. No network font loading: the app renders the same offline.

**Character:** Inter is a neutral, screen-first grotesque with a tall x-height, so 11 to 13px rows stay legible. It is the brief's choice, and its plainness lets state marks carry the color. Display text is Inter semibold.

Tokens: `--font-ui` and `--font-code`.

### Hierarchy
- **Display** (600, 20px): page titles of host, agents, settings, profiles, knowledge.
- **Title** (600, 16px): dialog titles, profile and knowledge panel titles.
- **Panel title** (600, 14px, foreground, sentence case): the heading of each `.panel`.
- **Body** (400, 14px, 1.4): default text; prose blocks keep under 75ch.
- **Secondary** (400, 13px): sidebar rows, dashboard rows, file rows, menus.
- **Caption** (400, 12px): buttons, tabs, tags, quiet notes, timestamps.
- **Micro** (600, 11px, uppercase, +0.06em, muted): sidebar groups and table column heads only.
- **Code** (12px; 13px in fact lists): paths, branches, ports, SHAs, commands. Terminals use 13px.

Scale tokens: `--text-2xs` 11 · `--text-xs` 12 · `--text-sm` 13 · `--text-md` 14 · `--text-lg` 16 · `--text-xl` 20. Weights: 400, 500, 600.

### Named Rules
**The Six Steps Rule.** No font size outside the six tokens (the pairing code, 24px, is the one display exception).

**The Mono Means Data Rule.** Monospace is for things the user might type or copy: paths, branches, ports, commands. Not for decoration.

**The Tabular Numbers Rule.** Columns of numbers, ages and sizes use `font-variant-numeric: tabular-nums`.

**The Plain Label Rule.** Labels, headings, menu items and buttons are sentence case ("Add project", "Open agent profiles"); proper names keep their capitals (Knowledge, GitHub, Claude Code). A trailing ellipsis means the control opens a dialog or a picker that asks for more ("Start with profile…", "Browse…"); an inline confirmation, a page or a plain action gets none ("Remove", "Machines"). An ellipsis in progress text ("Refreshing…") stays.

## Layout

- **Shell:** a status bar along the bottom (25px: a rule over 24px buttons; 37px on phones) (see Status bar), above it a sidebar spanning the rest of the window height, 240px by default and resizable from 200 to 400px by its right edge (a ResizeHandle, see Resize handle; the width is kept per device in `aven.nav`, the shell's `--sidebar-w`), a 64px icon rail when collapsed (remembered per client, no handle), and a fluid main area. There is no top bar: every page names itself with its own h1 (the worktree view's is visually hidden), Projects, Agents and Knowledge put a back-to-Home arrow before it, and the Needs you count lives on the sidebar's Home row. Connection state shows only when it is not fine: after a second of connecting, a status line with a spinner and Retry now; disconnected, an alert banner, one sentence with the reason in parentheses and the time the state dates from: "Not connected to the Aven daemon (connection reset by peer). Showing the last known state, as of 14:02." and Retry (`useLostAt` keeps that time for the banner and Home alike); a selected remote down, a line naming it with a Machines button. "Connected" is never written anywhere. The worktree view is flush (no padding) so terminals reach the edges; other views pad 28px 32px with content capped at 720 to 960px.
- **Spacing scale:** 2, 4, 6, 8, 12, 16, 24, 32px (`--space-1` to `--space-8`); paddings, margins and gaps use these steps (or 20/28px page and panel insets). Odd values are only for positioning a mark, never for spacing.
- **Touch targets:** every standalone control is at least 24px tall (WCAG 2.5.8): small buttons, link buttons, crumbs, tree carets, checkbox labels. Links inside a sentence are exempt. Rows use 4 to 6px vertical padding; panels 16px 20px; gaps between panels 16px.
- **Worktree view:** no header row. The terminal tab strip is the only chrome band above the terminals; it ends in the worktree's actions (see Worktree terminals), with the context panel on the right. The h1 is visually hidden; the branch, path · sha, main checkout and uncommitted changes are in the sidebar row's tooltip (kept short), whose context menu also copies the path; the full facts are the context panel's Info tab. The terminal takes all remaining height.
- **Instant sessions:** a 46px button anywhere in the window (`instant/fab.ts` `frameArea`: the viewport above the status bar, below a phone's top bar, left of a docked assistant column), by default in the bottom-right corner 16px inside it, and a floating, resizable window above content; on narrow screens a bottom sheet. The window's corners, not the main area's: with the worktree details open, a main-area corner floated the button in the middle of the screen. It follows the frame as panels open, close or resize and as the window resizes (a ResizeObserver on `<main>`, window resize, a 700ms poll), with a `--duration-panel` transition on left/top (0 under reduced motion). It moves beside overlays that opt in (an embedded web view, a sheet marked `data-fab-avoid`; the docked details and their side sheet do not, and the phone's bottom sheet of worktree details hides it instead: the sheet's scrim covers the terminals, so the button fades out while the sheet is open and back when it closes, `--duration-panel`, fixed in place so nothing jumps, 0ms under reduced motion), sideways away from its corner when there is room, else up or down; bars across a column (page and worktree headers, the tab strip, the details' tabs, the details' footers: the Ports link and the Changes commit box, the sidebar's brand row and bottom tools) move it above or below, never sideways, so it never lands in the sidebar or mid-screen and never covers Commit. Over the details (bottom-right corner) their lists (Files tree, Changes groups, PR, Info, Ports) end with a 78px gutter (`instant.css`) so the last row scrolls clear of it, and the Ports footer is sticky so the button keeps one place. Its own text is `--text-sm` (`font: inherit`), never the UA button default. Bars along the bottom edge (exit bar) keep 84px right padding so it never covers their controls. The instant window's default place leaves 96px under it for the button. Only the button moves; the window keeps the place the user gave it.
- Moving it: a drag (the pointer is captured on press, so a quick drag whose first move already leaves the button still moves it; under 5px of travel it stays a click, and a drag never opens the menu) leaves it where it is dropped, clamped inside the frame. It is kept per device as its offset from the corner nearest to it (localStorage `aven.instant.fab`, `{corner, dx, dy}`), so it keeps its distance from that corner as the window resizes and is clamped back inside when the window gets smaller; the avoid rules above still apply wherever it sits. It is never part of a window drag region (`-webkit-app-region: no-drag`: macOS's inset title bar makes the sidebar and tab strip drag the window) and takes touch drags (`touch-action: none`). Clicking the button never opens a menu: with nothing running it starts a terminal at once, else it shows or hides the window (also Ctrl/Cmd+Shift+\`); the name says which ("New instant terminal", "Show/Hide instant sessions") and the tooltip adds "Right-click for more". Right-click, the Menu key, Shift+F10 or a long press opens its menu: the KindRow (every kind), sessions running in the background, then Move to corner (a ChevronRight that turns ChevronDown; Top left, Top right, Bottom left, Bottom right as menuitemradio, checked with an accent Check only while the button sits in that corner at the 16px inset), Move with arrow keys and Reset position (bottom right); picking any closes the menu. Move with arrow keys focuses the button and arrows move it 16px (Shift: 64px) until Enter, Escape or a blur; meanwhile a tooltip-styled hint beside it reads "Arrow keys move it · Enter when done" and the button's `aria-description` says the same. In a top corner the button goes below the page header and the tab strip, and its menu opens below it. Phones (<= 640px): always bottom right at 14px, not draggable, no position items.
- **Breakpoints:** every screen is checked at 390, 768, 1024 and 1440px wide.
  - 1100px: Home's status column drops below the projects.
  - 1024px: the worktree context panel becomes a sheet over the terminals.
  - 900px: Agents rows stack kind/age, place, detail.
  - 720px: the drawer, one-column grids, the stacked Agents table and 36px touch targets.
  - Machines' ports and forwards stack when their panel is 640px wide or less (a container query: under it the fixed columns leave Process and Target no room), so phones, the 720px drawer layout and a docked assistant get the list. A 1024 window with the sidebar keeps the table (the panel is about 680px).
  - The Projects page table stacks each row when its panel is under 760px wide (project, counts with their names, path or branch, pull requests).
- **Narrow (<= 720px):** the sidebar becomes a full-width drawer (slides from the left over a scrim, Escape closes; the rail preference is ignored here). A 48px phone bar appears above the page: the menu button, the current place (it stands in for the page's h1, which is visually hidden there) and the waiting count. The worktree view is that bar, then the tab strip with its actions. Rows and buttons grow to 36px touch targets, and every control in the drawer is at least 36px; the drawer has no collapse toggle (there is no rail to collapse to) and no shortcut hints (`.palette-kbd`, also hidden on any touch-first screen, `pointer: coarse`), their keys staying in tooltips and `aria-keyshortcuts`; multi-column grids collapse to one column; Machines' ports and forwards become a stacked list, one block per port or forward (a forward: target and connections, then the local address and its state, then the error, then the actions).
- macOS desktop sets `data-titlebar="inset"` on `<html>`, which adds 40px above the sidebar for the traffic lights; other shells do not pay for it. The window drags by the sidebar's top, a 28px strip over each padded page's top (`.page-drag`, sticky), the worktree tab strip's empty space and the Files toolbars; tabs, buttons and menus are no-drag. Page-top banners (connection, background service) never go under the strip: on a padded page they sit right below it, elsewhere they take the page's top padding; flush pages put them above the tab strip. Two banners stack edge to edge with one border between them.

## Elevation & Depth

Flat by default: depth comes from the neutral layers (Background, Surface, Surface elevated) and 1px rules. Shadows appear only on things that float above content.

### Shadow Vocabulary
- **Pop** (`--shadow-pop`: `0 8px 24px` at 14% plus `0 1px 3px` at 6%, tinted with the background hue): menus, toasts.
- **Float** (`--shadow-float`: `0 18px 48px` at 22% plus `0 2px 6px` at 8%): the instant-session window, the narrow-screen drawer, dialogs. On dark the instant window adds `--border-strong` and a 2px black hairline outside it: the Float ring alone left its edge reading as an in-flow panel.
- Dark mode deepens both and adds a 1px foreground ring at 4 to 5% so edges stay visible on moss charcoal.
- **Scrim** (`--scrim`): behind dialogs and the narrow-screen drawer.

### Named Rules
**The Float-Only Shadow Rule.** If it does not overlap other content, it has no shadow.

## Shapes

Small, consistent radii from the brief: 5px (`sm`: chips, badges in rows, breadcrumbs), 7px (`md`: buttons, inputs, rows), 10px (`lg`: panels, menus, lists), 14px (`xl`: dialogs, the instant window, the instant button), pill for tags and count badges, and 2px (`xs`) for state marks only. Borders are 1px `--border`; selected items get a full 1px ring or tint, never a bar down one side.

## Motion

- Tokens: `--duration-fast` 120ms (hover, color), `--duration-control` 160ms (carets, toggles, buttons), `--duration-panel` 220ms (drawer, panels, sheets); easing `--ease-out` (`cubic-bezier(0.22, 1, 0.36, 1)`).
- Under `prefers-reduced-motion: reduce`, the duration tokens are 0ms and animations run once, so state changes land at once without movement.
- No entrance animations on pages; motion only shows that something opened, closed or changed state.

## Components

### Buttons
- **Shape:** 7px radius, 4px 10px padding, 12px text.
- **Default:** Surface-elevated background, 1px `--border`; hover strengthens the border.
- **Primary:** Sage fill, `--on-accent` text, 500 weight; hover uses `--aven-accent-hover`.
- **Ghost:** transparent, muted text; hover shows text color and a border. Used for header actions (Files, Browser, Remove).
- **Danger:** `--danger` fill, `--on-danger` text, only after a confirm step.
- **Icon button:** `primitives/IconButton.tsx`, 28px square, transparent, muted; hover tints; disabled is 50% opacity. 24px is the floor, for actions inside a 24px row (Changes rows and section headings): the target, not the 16px glyph, shrinks, and never below 24 (WCAG 2.5.8). 32px on narrow windows, 36px for row actions on phones. Its glyph is 16px (`ICON.md`) in headers and toolbars, 14px (`ICON.sm`) in dense rows. See Icon buttons.
- **Focus:** every control shows a 2px sage ring (`:focus-visible`).

### Icon buttons
- **The icon-button rule.** A secondary action that a glyph names without doubt is an `IconButton`, not a text button: refresh/retry (RotateCw; RefreshCw for Check now), open (ExternalLink for a URL, ArrowUpRight for a session), copy (Copy), close/cancel/dismiss/clear/remove-a-row (X), stop/end (Square), start (Play), edit (Pencil; Check while editing), preview (Eye), download (Download), save (Save), delete/remove a thing (Trash2), restart/reset (RotateCcw), bulk actions (CheckCheck mark all read, ArchiveRestore, BrushCleaning clear, ListChecks/ListX select all/none), browse a folder (FolderOpen), sync (FolderSync), manage (Server for machines, Settings2 for forwards), back (ArrowLeft).
- **The label stays.** The text the button used to show is its `label`: accessible name and tooltip, so meaning and tests by name survive. Where several rows share a screen the label names the row ("End claude-code · api / perf-cache", "Restore <title>"), or the row carries the name (`aria-label` on the row). A label that read badly alone was made whole ("All"/"None" became "Select all"/"Select none").
- **What stays text:** primary actions (Approve, Run, Create PR, Commit, Save in dialogs), confirm steps and their danger buttons ("Remove machine", "Delete <profile>", Cancel/Keep beside them), dialog buttons, and anything without a glyph nobody misreads (Disconnect, Pair a device, Send log to agent).
- **Busy:** `busy` disables the button, sets `aria-busy` and turns the icon (0.9s linear); the label becomes the busy wording ("Refreshing…", "Saving…", "Starting…"). Under reduced motion the icon stays still and the dimmed, disabled button and its label carry the state.
- **Toggle:** `aria-pressed` with a fixed label (Names | Text in Files search); on is the Selected fill and the text colour. A two-way switch whose sides are actions names the action instead: the file viewer's Markdown switch is Pencil "Edit" on the rendered view and Eye "Preview" in the editor, no `aria-pressed`.
- **Extra words:** `description` puts a longer explanation after the label in the tooltip and in `aria-description` (Restart: "Start it again with the same profile…"; Start browser: "No Chrome or Chromium found on build-01"); `shortcut` adds the keys ("Save · ⌘S", with `aria-keyshortcuts`).
- **Copied:** Copy URL turns into a success Check named "Copied" for 1.6s, beside the "Copied <url>" toast (the terminal link menu's Copy works the same way). A refused copy never shows the browser's exception: `clipboard.ts` `copyFailure` turns a window without focus or permission into "Could not copy <url>: click the window and try again." (the URL stays in the toast to copy by hand).
- An icon menu button is `MenuButton` with an icon label, `buttonLabel` and `tooltip` (Profiles' New: Plus and the chevron).

### Brand marks
- **The brand-mark rule.** A control that stands for a third-party product shows that product's mark, never a generic Lucide glyph: the agent CLIs (Claude, OpenAI, Gemini), Obsidian ("Open in Obsidian": the mark alone as an icon button in the graph's note detail, mark + text in the canvas export line), Coder ("Add as machine"), Tailscale (beside the Interface label in Remote access when the chosen address is a Tailscale one) and the CLI on Ask Aven's CLI tag, the status bar's "Start Claude Code", the PR log picker's "Send to <kind>" / "Start <kind> with the log", and a listening port whose process is an agent CLI. Obsidian, Coder and Tailscale are vendored Simple Icons paths (CC0) in the same `BrandMark`; Obsidian takes `--brand-obsidian` (#7C3AED) where it reads 3:1, Coder and Tailscale are monochrome.
- **GitHub is Octicons.** Anything GitHub uses GitHub's own Primer Octicons (`@primer/octicons-react`, MIT) through `Octicon` in `icons.tsx`, which draws the 16-unit glyph at 15/16 of the box so its filled 1.5-unit strokes match a 1.75-stroke Lucide icon at the same px (12px in badges, 14px in rows). PR state everywhere it shows (the PR panel's state tag, the sidebar, Home and Projects PR badges): GitPullRequest open, GitPullRequestDraft draft, GitMerge merged, GitPullRequestClosed closed, in the state's colour beside the words; Create PR keeps its text with GitPullRequest before it; "Open on GitHub" links take MarkGithub (the PR panel's facts end in an "Open #128 on GitHub" icon link beside Refresh; the Add project dialog's Clone from GitHub tab leads with it at 14px, as Existing folder leads with FolderOpen). Review decisions are Octicons too, never text glyphs: CheckIcon approved (success), FileDiffIcon changes requested (danger), EyeIcon review required (muted), beside the words in panels and alone in the 12px badges (the badge's name says it). **Colour only the count that needs action:** in "4/6 passed, 1 failed, 1 pending" only "1 failed" is danger, and in the Projects rollup "2 open · 1 failing · 1 pending · 1 changes requested" only "1 failing" and "1 changes requested" are; the rest stays the row's text or muted colour, and the checks dot carries the overall state.
- `kinds/kindIcons.tsx` `KindIcon` is the one map from a kind to its icon, used everywhere a kind shows (new-tab rows, Agents runs, Providers, Sessions, Profiles, the Start agent menu, the status bar's usage): the products' own marks for Claude Code (Claude), Codex (OpenAI) and Gemini CLI (Google Gemini), vendored Simple Icons paths (CC0) as inline SVG, no fetch and no dependency; Lucide SquareTerminal for terminal and shell, Globe for Browser tab, Bot for any other kind. A mark sits in a `-1.75 -1.75 27.5 27.5` viewBox so it matches a Lucide glyph's optical size at the same px.
- **Kinds are named, never shown as ids.** `kinds/kindLabel.ts` `kindLabel(id, agentKinds?)` is the one map from a kind id to its display name ("Claude Code", "Codex", "Gemini CLI", "Shell command", "Terminal", "Browser tab"; another kind takes the daemon's `displayName`, its id last): Agents rows, terminal tab labels, the palette, notifications, status-mark names, the PR panel's Send to / Start, the knowledge source line, the Ask Aven chip and cards (the daemon's card titles use the display name too: "Start agent Claude Code on fix-login"). Where a row names a kind it leads with `KindIcon`: Agents rows, palette agent rows, the Start agent card's Agent row. A profile's own name still wins over the kind ("pr-reviewer · fix-login").
- Colour: the theme engine sets `--brand-claude` (#D97757) and `--brand-gemini` (#8E75B2) per variant only where the hex reaches 3:1 against background, surface, surface-elevated and surface-hover, else currentColor; OpenAI's mark is always currentColor. Today: Claude in colour on every dark variant, monochrome on light ones; Gemini in colour except clay and high-contrast light. A disabled item's mark (missing CLI) takes the text colour. Brand colour is identity, not state: never a status, never a fill behind text. A `<select>` option cannot hold an icon, so Quick create's CLI list stays text.

### Project icon
- `projectIcon/ProjectIcon.tsx`: the mark left of a project's name; decorative (`aria-hidden`, the name carries the meaning). A rounded square, `--radius-sm`, 16px in rows and tables, 20px in the rail.
- Source, in order: the avatar of the GitHub owner of the project's origin (`Project.origin_url`, parsed by `githubOwner`: https, http, ssh, git and `git@github.com:owner/repo` forms; any other host gives none). The host daemon fetches it (`get_github_avatar`, 64px, a week on disk, misses remembered an hour), so the renderer never touches the network and remotes' projects use the host's copy; it arrives as a data URL (the web client's CSP has no `blob:`). An avatar gets a hairline edge (`--foreground` at 12%, inset) so white avatars keep their shape.
- Otherwise, or while the avatar loads, or when it fails: a monogram drawn as SVG (so its letters scale with the tile and sit outside the six-step type scale the way a brand mark does): two letters from the name split on dash, underscore, space or dot ("my-project" MP, "aven desktop" AD), or a single word's first two ("aven" AV), uppercase, Inter 650, tracking -0.02em. The tile color is FNV-1a of the lowercased name over eight muted tints (slate, teal, olive, ochre, clay, plum, rose, steel), each a light pair and a dark pair (pale tile with deep letters; deep tile with pale letters) and a 1px stroke of the letter color at 14 to 16%. Letters are 6.6:1 to 8.2:1 on their tile; `projectIcon.test.tsx` checks 4.5:1. The tints are fixed, not theme tokens: they name a project, and a theme switch must not change which project is which color.

### Resize handle
- `primitives/ResizeHandle.tsx`: a 6px `role="separator"` strip over a column's edge (the sidebar's right, 200 to 400px, 240 default; the worktree details' left, 240 to 340px, 300 default), `aria-orientation="vertical"`, `aria-valuenow/min/max`, an accessible name ("Resize sidebar"). Drag with pointer capture; focus it and use Left/Right (10px, Shift 30px), Home/End for the limits; a double click goes back to the default. Invisible at rest; on hover, while dragging and on keyboard focus it shows the accent at 45% (`--duration-fast` colour fade, 0 under reduced motion), cursor `col-resize`. The width itself changes instantly, never animated. Not shown on the rail, in the drawer or on sheets.

### Agent status
The core vocabulary of the product. Shape, color and a text label (dashboard group heading, tab label, or tooltip plus `aria-label` in the sidebar) always travel together.

| State | Shape | Color |
|---|---|---|
| starting | dashed ring | `--status-idle` (muted) |
| working (running) | filled circle, slow pulse (off with reduced motion) | `--status-running` (green) |
| needs input (waiting) | diamond with halo | `--status-waiting` (amber) |
| idle | ring | `--status-idle` (muted) |
| done (completed) | check mark | `--status-completed` (blue) |
| error (failed) | cross | `--status-failed` (red) |

One exception: a worktree row's lead mark in the sidebar draws working as a spinner (a rotating ring, static under reduced motion), so a busy worktree reads at a glance in a list of glyphs; everywhere else working is the pulsing circle.

Machine marks follow the same grammar: connected filled circle, connecting ring, disconnected square, unknown muted ring. PR check dots: passed filled circle, pending ring, failed square.

### Navigation (sidebar)
- Top to bottom: brand and the collapse toggle; Home (a 32px row whose count is Home's Needs you list, agents and PRs alike, so the two numbers always match; in the attention color, named by what the items are: "Needs you: 2 agents waiting for input, 1 pull request"; the phone bar's badge is the same and opens Home), then Machines (Server) and Agent profiles (UserRoundCog), the same 32px rows with the same active ring and accent glyph (`aria-current="page"`) while their page is open (Agent profiles: Agents › Profiles); the selected machine's project and worktree tree under "Projects · machine"; a bottom row. Projects, Agents and Knowledge are reached from Home's cards, the palette and Ctrl/Cmd+2 to 4, and each has a back arrow to Home. Only the middle scrolls. State lives in `nav.ts` (`useNav`), not in `App.tsx`.
- Tree: projects expanded by default; collapsing one is remembered in localStorage (`aven.nav`) per machine and project. A worktree row, left to right: the lead mark, the label (mono, see Worktree labels), the PR badge and the last activity. The lead mark (14px column, aligned with the caret above) is the most urgent state of the worktree's agents: a spinner while one works or starts (a 12px ring, half of it `--status-running` and half a 30% track, 2px, one turn per second; static under reduced motion), else the `StatusMark` for needs input, error, or done that the user has not seen yet; with none of those (no agent, or only idle ones) it is the branch or main-checkout glyph. Done counts as seen once the worktree is opened, per device (localStorage `aven.seenAgents`, agent id and the update it finished at). The mark's name and tooltip say which agent and state: "Claude Code: needs input", "2 agents: 1 needs input, 1 working". The last activity is right-aligned Caption text (`--text-xs`, muted, tabular, at least 3ch): "now" under a minute, then "5m", "3h", "2d", "3w", then a short date ("Nov 4"; "Nov 4, 2025" in another year); no time when the daemon knows none. It comes from `Worktree.last_activity_unix_ms` (the latest terminal output or input, agent status update, HEAD commit or watched file change) and re-renders on one shared 30 s clock (`worktreeActivity.ts`). The label ellipsizes first; the PR badge and the time never shrink. Uncommitted changes and agent states are not marked on the row: the row's tooltip lists its facts (label, branch, path · sha, main checkout, uncommitted changes, one line per agent with its detail, "Last activity 14:32 · terminal output"), and the same lines describe the row to screen readers (`aria-describedby` on a hidden element outside the button, so the name stays the lead mark and label); the time itself is `aria-hidden`. Home, the Projects page and the Agents page keep their per-agent marks and pencil; right-click, Shift+F10 or the Menu key opens Open, Copy path and Copy commit SHA, and on a linked worktree (never the main checkout), behind a separator, **Delete worktree…** in danger text, which opens the Delete worktree dialog (see Menus and dialogs).
- Worker rows: under a worktree whose agent started workers (`aven orchestration worker-start`, docs/agent-cli.md), one row per worker one step deeper than the worktrees (44px in, 24px tall, 12px muted text that turns foreground on hover): the agent status mark (the worker agent's live status while it runs; DONE "reported done", ERROR "failed", DONE "stopped" once settled, named in the mark's label), then the task title (prose, not mono), ellipsized, with a tooltip of title, status, worktree and the worker's summary. Click opens the worker's worktree. A running worker has a Square Stop icon button at the row's end, shown on row hover or focus like the project row's + (always on touch), danger color on hover; it stops at once, no confirm, as stopping an agent does elsewhere. Finished workers stay listed while their worktree exists, newest first. In the tree's keys, Left from a worker moves up to its worktree. `orchestration/Workers.tsx`, `orchestration/orchestration.css`.
- Bottom row: on desktop, first an update pill, shown only while an update downloads ("Updating · 40%") or waits ("Update ready · Restart", which installs it); its icon is the accent, the one state it reports. Then Search (the command palette), Create (quick create), the notification inbox (below); a transfers button, shown only while transfers exist, that opens the Transfers panel in a popover (it opens by itself when a drop starts a copy); then the last line: the Settings gear in the window's bottom-left corner (lucide Settings, an 18px glyph in a 32px IconButton, 36px in the drawer; name and tooltip "Settings"; no shortcut, the palette also opens it; ring and accent glyph with `aria-current="page"` while Settings is open), and right of it the workspace menu (opens upward), which only switches machines: radio items with state dots. The Machines page holds the machine list, Add machine, the selected remote's controls, the daemon facts and the ports table. When the selected machine is not connected it says it shows the last known state and leaves the ports out.
- When the background service left from the previous app version still runs terminals or agents, the desktop first updates it in place (Linux, macOS: `upgrade_daemon`, nothing stops) and says so in a quiet toast: "Background service updated to v0.5.11; your terminals and agents kept running." (plus "Not kept: …" naming anything the hand-off lost; a danger toast if it came back as a fresh process). Only when that is not possible (Windows, a service too old to know the call) or failed, a one-line attention banner sits at the top of the page area. It says why and what a restart does, in one sentence each: "The background service is still v0.5.7 (Aven is v0.5.11), and cannot update while it runs. Restarting stops 1 terminal and 1 agent; you can resume agents from Home." (the middle clause becomes "and this version of Aven cannot talk to it" on a protocol change, or "and updating it in place failed (<reason>)", the reason inline, never only in a tooltip). Then **Restart now** as the primary button and "Later" as ghost (no Later when the protocol changed).
- While a file or folder from the Files tab is dragged, a "Copy to" group of connected machines appears above the bottom row as drop targets.
- Collapsed rail: icons only with tooltips; labels stay for screen readers; count badges sit on the icon's corner. The rail shows Home, Machines, Agent profiles, a Projects icon (FolderTree, rail only), then under a 1px rule one 20px project icon per project of the selected machine (a list named "Projects on <machine>", 36px buttons, the project name as tooltip and accessible name; a click opens the main checkout; the project of the open worktree gets the active row look and `aria-current="true"`), and the bottom row, whose last line stacks the machine dot and then the gear, so Settings stays the lowest control in the bottom-left corner (a 40px row like the others). The Projects icon opens the tree in a flyout beside the rail on hover or focus (clicking it opens the Projects page); the flyout follows the button in the DOM, so Tab moves into it, and Escape closes it and returns focus to the icon. Alt+Up/Down and the palette also reach worktrees.
- Project rows: caret, the 16px project icon (pulled 3px toward the caret so the two read as one leading unit), then the name. The same 16px icon leads the project name on Home's project cards and in the Projects page table.
- Group labels in small caps; rows 26px, 13px text, 16px Lucide icons through the `Icon` wrapper in `icons.tsx` (18px in the nav, 1.75 stroke, never Unicode glyphs).
- Hover: `--surface-hover` fill. Active: Surface-elevated background with a 1px ring and `aria-current="page"`. Disabled: 45% opacity.
- No slot is added for a feature that does not exist yet (palette, notifications, quick create): no dead buttons.

### Home
Project management across every connected machine, top to bottom. Home stays minimal and never repeats the sidebar.
- No quick-action buttons. Adding a project, creating a worktree, starting an agent and opening an instant session live in the sidebar, the tab strip's + row, the instant button and the palette. The empty state ("No projects yet") keeps its Add project… button, a `--space-3` step below its help text.
- **Last known state.** Home shows every machine whose state was ever loaded (`shownEntries`): connected ones, and, while the link to the host daemon is down or a remote has dropped, their last known state, the same state the sidebar and the banner keep. Never an all-clear it cannot vouch for: disconnected, Needs you keeps its items and says "Last known state, as of 14:02" beside its heading; with no items it says "Nothing was waiting on you when the connection dropped at 14:02." A machine group that is not live says "· last known" after its name. Actions that need a daemon are off: Restart and Resume leave Needs you, End, Clear and Clear exited are disabled, forwards are inert, the Machines card says "not connected" instead of a count.
- Card heads: the title, at most one muted fact, then one "go to page" text link, the same `.link` style in every card: All projects, Manage (machines), Manage (forwards), Open (Knowledge), All agents. Nothing else on Home navigates with a button.
- Needs you: agents waiting for input first, then open PRs with failing checks, then PRs with changes requested. Each item is numbered; the digit keys 1 to 9 open it (not while typing in a field, terminal, editor, menu or dialog). An agent opens its session; a PR opens its worktree with the PR tab of the context panel. Each item leads with its state mark (the waiting diamond, or the failed mark for PRs), then for an agent its kind's mark (`KindIcon`) and display name ("Claude Code needs input", never the id "claude-code"); its whole 1px edge takes that state's tint; no side stripe. Last come agents the last daemon restart ended ("<kind> ended by restart", worktree and first prompt): plain border (nothing is asking), with **Resume conversation** (default button, first) and **Restart** (ghost) under their text; the card itself opens the worktree. Nothing restarts on its own. The cards are one roving list: Up, Down, Home and End move between cards' main buttons, and Tab reaches the current card's Resume conversation and Restart (`data-row-focus` marks a card's main button when the row is the whole card). Empty: "Nothing is waiting on you."
- Projects: one 32px line per project, a top rule between lines: the name (600), then "N waiting" with the waiting diamond when an agent there needs input, then muted counts ("6 worktrees · 3 agents · 2 open PRs"); on a narrow card the counts wrap under the name. The line opens the project's main checkout. The worktree tree is the sidebar's, not Home's. Grouped under the machine name only when more than one machine is shown. One roving list: a single Tab stop, arrows between lines.
- Beside it (below it under 1100px): machines status ("x of y connected", a dot per machine) and Knowledge candidates waiting (a count).
- Forwarded ports, under machines status, only while a forward exists: one compact row per forward, a roving list (one Tab stop: the current row, then its menu; arrows between rows). The row: the state mark (active filled dot, waiting ring, error square, unknown dashed ring) and `remote host:port → local port` in mono; under it the state word in its color, then the machine and, when the machine lists the port, the process and worktree, or the error in danger text. The row opens the forward; its … icon button ("Actions for build-01:3000") opens Open, Copy URL and Stop. Disconnected, the rows are the last known state: state "unknown", `aria-disabled`, the menu disabled, and a line above them says why. Change port… stays on the Machines page, whose Forwards table lists every machine's forwards.
- Agents, full width: every agent session (worktree and instant) on every machine; the ones that need the user first, then newest first. Plain shells are not listed: the worktree tab strip, its "N hidden" chip and the palette reach them. Columns: agent (profile, else the kind's display name with its mark), where (project / worktree label, or "instant", with the directory on a muted second line), machine (only with several), here, started, state (the agent's status mark and word: "working", "needs you"; "exited N" once the session ends), and Open / End / Clear (an exited agent's current session adds Restart and Resume conversation before Clear). An agent the last daemon restart ended keeps its row after its session went with that daemon: Here says "no session", Started is the agent's start, State is its detail ("ended by restart"), and the actions are Open (its worktree; none for an instant agent), Restart and Resume conversation, with no End or Clear (Clear exited skips it). Action buttons sit 4px apart; when a row shows Restart and Resume, the Actions column widens to fit that row and the table takes a minimum width (840 or 900px) and scrolls sideways rather than crushing Agent and Where. Filters by machine, project (including Instant), agent kind (only when more than one kind is present) and state; Clear exited forgets the exited agents that match. With no agents at all the card is its heading and one line, no filters. "All agents" opens the Agents page. "Here" says "open here" when this window shows the session in a terminal and "detached" otherwise; the daemon keeps no attach count, so it is a fact about this client (`attached.ts`). On phones each row wraps into a block.
- Every block has its Loading, Error and Empty state.

### Projects page
- One panel per connected machine (named only when several): a table of project, path, worktree count, agent count and open PRs with their check rollup and review state ("2 open · 1 failing · 1 changes requested", or "none open"). A last column holds the project's settings button (`Settings2` icon button, "<project> settings (setup script)"), which opens Project settings; on phones it sits beside the project name. The project name is a disclosure button; expanding lists its worktrees with label (opens the worktree), branch with an "uncommitted" tag beside it, status marks and the PR badge, title and review state. Then an Add project panel whose button opens the Add project dialog.


### New worktree dialog
- Every New worktree entry point (the sidebar's per-project +, Home's project cards and New worktree menu, the Create menu, the palette) opens one `Dialog`, `create/NewWorktreeModal.tsx`, 480px wide, portaled to `document.body` (the sidebar is a transformed drawer on phones and would hold a fixed dialog inside it). Nothing is inline in the sidebar.
- Fields stack as `.create-field`: a 12px semibold label above the input, a `.quiet` help line under it tied with `aria-describedby` (the help is not part of the label's name). Project (a select, only when there are several projects and none is fixed), **Name** (mono, focused, placeholder `fix-login`, "Also the branch name."), **Base** (mono, placeholder the project's default branch, "Empty: main.").
- Then the setup line (`.setup-line`: Surface, 7px radius, a 14px wrench, 12px muted text) saying what will run: "Runs `.aven/setup.sh` from the repo", "Runs the project's setup script", or "No setup script · **Create one**" (an inline link button). Create one swaps the dialog's body to the Setup script editor (title "Setup script for <project>"); Save or Cancel come back to the form with what was typed. There is no checkbox: setup always runs when there is a script.
- Create (primary, "Creating…" while busy) and Cancel (ghost); Enter submits, Escape cancels. On success the dialog closes and the worktree opens.

### Project settings
- A wide `Dialog` titled "<project> settings" (`create/ProjectSetup.tsx`), opened from the Projects page and the worktree's "No setup script" line. Its one section today is **Setup script**: a 14px semibold heading, a help line, then an "In effect" fact (muted label, 500-weight value): "From .aven/setup.sh in the repo", "Stored in Aven" or "None".
- From the repo: the script read-only in a Surface `pre` (mono 12px, 1px border, scrolls past 280px), with the note that it is changed in the repository and runs instead of a stored one.
- None: one help line on what a setup script is for and a primary **Create setup script**, which opens the editor pre-filled with steps suggested from the main checkout's files (`create/setupScript.ts`; the daemon lists the files, `get_project_setup`) and a line naming them.
- The editor: a mono 12px textarea (Cmd/Ctrl+Enter saves), then the variables the script gets as a two-column list (mono name, muted meaning; stacked under 520px) and "Stored in Aven on this machine, not committed." Save (primary, enabled when changed), Cancel or Discard changes (ghost), Remove (ghost, last), which asks inline: "Remove the stored script? New worktrees will run nothing." with **Remove script** (danger) and Cancel.

### Add project dialog
- One dialog for every entry point (sidebar +, Projects, Home, Create menu, palette), in `addProject/`. First the machine: a select of machines with their OS, the sidebar's machine by default; disconnected ones are disabled options marked "Connect first", with a line linking to Machines.
- Tabs (page-tabs style): **Existing folder**, **Clone from GitHub**, **New project**. Existing folder is a path field with Browse, which opens the in-app folder browser for that machine (`list_dir` through its daemon: starts at its home, breadcrumb, folders only, Show hidden, type-to-filter with arrows, Enter, Right, Left/Backspace and Escape; folders holding `.git` carry a `git` tag and are picked with one click). The host desktop keeps its native picker as a "System dialog…" link. A folder that is not a repository is not an error: a Surface block with a warning-tinted edge says "<path> is not a git repository." and what initializing does (`git init` on branch main, an empty first commit, files stay untracked), and the primary button becomes **Initialize git and add** (`add_project` with `init_git`) while the field names that folder; editing the path brings back Add project.
- **New folder** in the folder browser: a FolderPlus icon button after Show hidden opens an inline row under the filter (folder icon, mono name field, Create, ghost Cancel) with a help line ("Creates it in <folder> on <machine>, then opens it."). Names with / or \, a leading or trailing space, "." or "..", or a folder already listed are refused in that line before anything is sent; Enter creates (`make_dir`, no parents) and opens the new folder; Escape closes the row only. The same browser, with `pickRepos={false}` (a click on a repository opens it), is Settings › Projects folder's Browse; it starts at the nearest existing folder of the setting and puts a home path back as `~/…`. Every native folder dialog (`pickDirectory`, titled for its use) allows New Folder on macOS and typing a new folder on Windows.
- **Clone from GitHub**: `owner/repo` or any git URL; the destination is `<projects folder>/<repo>` with the folder name editable and "Change folder" saving the machine's `projects_dir` (default `~/aven/projects`, beside `~/aven/workspaces`; also in Settings › Projects folder). Progress shows git's phase and percent with Cancel clone; errors are a bordered block with the next step (destination exists, with "Add existing folder" when it is the same repository; authentication on that machine; not found; network) and git's message.
- **New project**: the same Destination row as Clone (`<projects folder>/` then a mono "Project name" field and Change folder); under it one live line: the full path in mono ("Creates /home/dev/aven/projects/my-app with git on branch main and an empty first commit."), the name problem in danger text, or, when the folder exists (`stat_path` as the name settles), "<path> already exists." with **Add that folder instead**, which switches to Existing folder with the path filled. **Create project** (`create_project`) is disabled until the name is valid and free.
- On success the dialog closes and the project's main checkout opens.
### Worktree context panel
- Right of the terminals, only while a worktree is open: icon tabs Files (FolderTree; first and the default), Changes (GitCompareArrows, with a count), Pull request (GitPullRequest), Ports (EthernetPort, with a count) and Info (Info), and a close button. **Icon tabs** (`primitives/Tabs.tsx`, `TabItem.icon`): 36x34px, a 16px icon, no visible text; the label is the tooltip and the accessible name, the count joins the name ("Ports, 1"), and shows as a 15px pill badge on the icon's top-right corner (muted foreground fill with a 2px Surface ring; the selected tab's badge takes the foreground and the terminal background ring; 99+ caps it). Selected is the tab's terminal-background fill and top edge plus `aria-selected`, never colour alone. Roving keys unchanged.
- **Scope rule.** Every tab shows the worktree selected in the sidebar, on its machine, and nothing global. A quiet 12px Surface line under the tabs names that scope: "**fix-login** · aven · devbox" (worktree in foreground semibold, then project and machine; one line, ellipsis, the whole line in the tooltip). Switching worktrees remounts the panel (WorktreeView is keyed by machine/worktree) and shared data is keyed the same way, so the panel never shows the previous worktree's data, even for a frame. Pages that are not a worktree (Home, Settings, Machines, ...) have no panel and no toggle: the panel's content belongs to one worktree, and showing the last one beside a page about everything would blur the rule. Machine-wide or global views (all ports, Knowledge) live on their own pages, reached by a link from the tab (Ports: "All ports on <machine>").
- Knowledge is not a panel tab: it stays on Home, in the palette and in "Distill selection" from terminals, which opens the Knowledge page with the source. A remembered tab key that no longer exists (knowledge) falls back to Files. 300px by default and open by default on wide windows; drag its left edge or focus the edge and use the arrow keys (Shift for 30px steps, Home/End for the limits) between 280 and 340px. Open/closed, width and tab are remembered (`aven.nav`).
- Files: the app's one file explorer (there is no separate Files view): a search box over the worktree's file tree. The palette's Files, a diff's Reveal in Files and the assistant's files page open this tab (revealing the path) and need an open worktree. Rows drag to a machine in the sidebar (a copy there); folders and the tree's empty space take files dropped from the computer (an upload) or from another machine (a copy), with a dashed accent outline while over them; files have Download.
  - **Tree** (`filetree/FileTree.tsx`, the WAI-ARIA tree pattern): the worktree root, folders first, folders listed with `list_dir` when expanded. Git-ignored entries (`git_path_status`, `git status --ignored=matching`) are hidden; "Show ignored (N)" shows them dimmed, named "…, ignored". `.git` is never shown. Each file has a Lucide icon by type (`fileIcons.ts`) and its git state as a letter beside the name: M modified (warning), A added and U untracked (success), D deleted, C conflict (danger), R renamed; the letter is the text, the name is tinted, and the item's accessible name says it ("README.md, modified"). A folder holding changes shows a muted dot and says ", contains changes" in its name. Every open folder is watched (`watch_path`, not recursive) and re-lists on change; git marks refresh on changes, window focus and every 15s. Keys: Up/Down, Home/End, Right (expand, then first child), Left (collapse, then parent), Enter (open and keep, editor focused), Space (preview), F2 rename, Delete, Shift+F10 or Menu for the context menu, letters jump by name. Context menu: Open (Expand/Collapse for folders), New file, New folder, Copy path, Copy relative path (toast "Copied …"), Download (files), Rename (inline), Delete… (a slim confirm). Renames and deletes move or close the open file tabs.
  - **Search** (`filetree/FileSearch.tsx`): one field and a Names | Text segmented control. While the field has text the results replace the tree (which stays mounted, keeping its folders open). Names: `find_files` on each key (the previous request is cancelled), best first: base-name matches, then path matches, with the matched letters marked, base name then muted folder; Up/Down move the active option (combobox + listbox), Enter opens and keeps, a click previews, a double click keeps. Text: `search_content` 200ms after the last key, cancelled when the query or an option changes; toggles Match case, Whole word, Regular expression (icon buttons, `aria-pressed`, a ring when on) and "Files to include or exclude" (two comma-separated glob fields). Results stream in grouped by file (a collapsible row with icon, name, folder and count, then one row per line: line number and the mono snippet, starting a dozen characters before the first match with "…" so the match shows in a 280px panel; matches and fuzzy letters are marked with a 28% warning tint, no other hue), under a sticky summary: "N results in M files", "…, searching…", "Stopped at N results: narrow the search." (limit 2000) or "Stopped after the time limit." A result opens the file at that line with the match selected. Cmd/Ctrl+P and Cmd/Ctrl+Shift+F open the panel on the Files tab and focus the field in that mode.
- **Changes** (`changes/ChangesPanel.tsx`, data from `changes/gitChanges.ts`): a 32px head with the summary ("2 staged · 1 unstaged · 1 untracked", "No uncommitted changes") and Refresh; then collapsible sections in this order: Conflicts (danger heading), Staged, Changes (unstaged and untracked together: what a commit would not take yet), each with its count; Staged carries an "Unstage all" (−) and Changes a "Stage all changes" (+) icon button at the heading's trailing edge (24px; "Stage all" names the listed paths, so it never marks a conflict resolved). A row is the file icon, name, muted folder (cut from the left), +/- line counts in 11px mono (success/danger; a side with no lines is left out, "+12" not "+12 −0", in the diff head too; "binary"; nothing for a pure rename) and the tree's git letter (M, A, D, R, U untracked, C conflict) at the end, the letter in the same `.git-*` colors as the Files tree; its accessible name says it in words ("src/main.ts, modified, 1 added, 1 removed"). Up/Down/Home/End move between rows. A click opens the diff as a preview tab, a double click or Enter keeps it; the row of the diff in front is tinted. Each row has its actions between the counts and the letter, as 24px icon buttons (36px at 720px and below) named with the path: Changes rows Discard (Undo2) then Stage (+), Staged rows Unstage (−), Conflicts rows "Mark resolved" (Check). With a mouse they show on hover or while focus is in the row, so Tab from a row reaches its own actions and skips the others'; touch screens always show them. A staged, unstaged or discarded row leaves its section and focus moves to the row now at its place. Discard asks first in a `.confirm.slim` alertdialog under the row: "Discard changes to <name>? This can't be undone." with **Discard changes** (danger) and Cancel; an untracked file reads "Delete <name>? It was never committed, so this can't be undone." with **Delete file**. Focus starts on Cancel; Cancel or Escape hands it back to the row's Discard. A failed staging call shows as a danger line under the head with a Dismiss icon. **Commit box**, pinned under the list on Surface behind a rule: a 3-line message textarea ("Commit message", 2 lines in the phone sheet), then a bar with a muted status line and a primary **Commit**. The status reads "Stage changes to commit them." with nothing staged, else "2 staged · Ctrl+Enter to commit" (⌘↩ on macOS), and "Committed a1b2c3d: <subject>" after a commit (the message clears). Commit is disabled with nothing staged or an empty message; Ctrl/Cmd+Enter commits from the field, plain Enter is a new line. A refusal (a hook, signing, nothing to commit) shows between the field and the bar: "Git did not commit:" in danger, then git's output verbatim in an 11px mono block on the terminal background (160px tall at most, scrolls; 96px on phones), and the message stays. The draft is kept per machine/worktree across tab and worktree switches. Commits run the user's own git (`git_commit`: hooks and signing apply, never `--no-verify`). Data: the daemon's `git_changes` (porcelain v2, numstat, 2000-entry cap with "Showing the first 2,000 changes."), shared per machine/worktree by the tab count, Changes, Info and open diff tabs; refreshed by non-recursive watches on the worktree root, its .git folder and the folders of changed files (debounced 400ms), window focus, every 15s while visible, and Refresh. Empty: "The work tree matches HEAD. Edits, new files and conflicts show here."
- **Info** (`changes/InfoPanel.tsx`): a two-column facts list (12px muted labels, values in 13px; mono for branch, upstream, sha, path and URL): Project, Machine, Branch (or "Detached HEAD"), Upstream with "n ahead, m behind" / "Up to date" / "Not tracking a remote branch", HEAD (short sha, subject, relative time), Path (wraps after slashes, with a Copy icon button beside it), Checkout (Main checkout / Linked worktree), Changes (the summary as a link to the Changes tab, or "No uncommitted changes", the Changes tab's own words), Remote (the daemon strips any password from the URL). No actions: deleting a worktree lives in the sidebar row's menu and the palette. From `worktree_info`, reloaded with the changes.
- PR: the pull request summary, checks and "Send log to agent". The PR title and check names come from GitHub and anyone who can post a status: they show through `displaySafe` (`paste.ts`: `pasteSafe` without control characters or escape sequences, line breaks as spaces), here, in the sidebar PR badge and on Projects; the raw name only picks the check for its log (the log is pasted without control characters; the row's note then adds what was removed: "Sent to claude-code. Removed 2 paste markers, 2 escape sequences."); with no PR, "No pull request for <branch>. Pull requests show here once the branch has one on GitHub." (detached: no branch to track); without GitHub sign-in, the existing "GitHub is not signed in" state. Ports: only the worktree's listening ports (the tab count is theirs) as a list sorted by port, under a head with "N ports listening" and, on a remote, the Forward port… icon button (FastForward; forwards anything the machine reaches); "All ports on <machine>" in the footer opens Machines. A row (32px, `aria-label` "Port 3000", hover and focus-within tint) is the port in mono tabular figures, the process (with its mark when it is an agent CLI), "→ <local>" when forwarded (accent; warning when waiting, danger on error), then icon buttons: Open (on a remote it forwards first), Copy URL (forwarded or host ports), Forward or Stop forward (remote), and the chevron options menu (forward to a chosen local port; on a forward: open, copy, change local port, stop). Each tab has an empty state instead of disappearing.
- At 1024px and below it is a sheet over the terminals from the right, over a scrim, closed until asked for and not remembered; on phones (<= 720px) a bottom sheet of 70vh. Sheets register with `useOverlay`, take focus on opening, and close on Escape or a scrim click. Opening a file from a sheet closes it so the file shows. Tree and result rows grow to 36px there.

### Worktree labels
One helper, `worktreeLabel(worktree, projectName)` in `model.ts`, names a worktree everywhere it is listed (sidebar, phone bar, the hidden h1, Agents, Ports, menus): its directory name, the way Orca names worktrees, because branches often share a long prefix (`user/ui-graph`, `user/ui-brief`). It falls back to the branch for the main checkout, a directory named like the project, or a generic name (`repo`, `src`, `worktree`, ...). The full branch (`worktreeBranch`) is in the sidebar row tooltip and the phone bar's tooltip.

### Keyboard shortcuts
Cmd on macOS, Ctrl elsewhere. Global ones are handled in the capture phase, so a focused form or terminal does not swallow them (`navShortcut` in `nav.ts`). The table below is `shortcuts.ts` as markdown (`shortcuts.test.ts` fails when they differ); Settings › Keyboard shortcuts lists the same table with this platform's keys (⌘ glyphs on macOS).

| Keys | Action |
|---|---|
| Cmd/Ctrl+1 … 4 | Home, Projects, Agents, Knowledge. |
| Cmd/Ctrl+K | Open or close the command palette. Not inside the code editor (Cmd/Ctrl+K starts Monaco's chords there). On Linux and Windows a focused terminal keeps Ctrl+K (readline's kill-line); the sidebar's Search button opens it from there. On macOS Cmd+K always opens it: the terminal does not bind it. |
| 1 … 9 | On Home: open the numbered Needs you item. Without modifiers, and not while typing. |
| Alt+Up / Alt+Down | Previous or next worktree in sidebar order, wrapping; worktrees of collapsed projects are skipped. Not inside the code editor (it moves lines there). |
| F6 / Shift+F6 | Move focus to the next or previous region: sidebar, page or terminals, worktree details, assistant, status bar. From a focused terminal too: it keeps Tab and Shift+Tab for its programs, so F6 is the way out. |
| Cmd/Ctrl+B | Collapse or expand the sidebar (narrow: open or close the drawer). On Linux and Windows a focused terminal keeps Ctrl+B (readline, tmux). |
| Cmd/Ctrl+Alt+B | Show or hide the worktree context panel (VS Code's secondary side bar key). On Linux and Windows a focused terminal keeps it, since Ctrl+Alt is AltGr on many layouts. |
| Cmd/Ctrl+J | Open or close the Aven assistant. On Linux and Windows a focused terminal keeps Ctrl+J (a newline there); the sidebar's Ask Aven button opens it from there. |
| Cmd/Ctrl+P | In a worktree: search its file names in the Files tab (opens the panel). On Linux and Windows a focused terminal keeps Ctrl+P (readline's previous command). |
| Cmd/Ctrl+Shift+F | In a worktree: search the text of its files in the Files tab (opens the panel). |
| Cmd/Ctrl+Shift+\` | Show or hide the instant-session window; with nothing running, start an instant terminal. |
| Cmd/Ctrl+\ | In a worktree: split right (the focused group's tab in front moves into a new group on its right). On Linux and Windows a focused terminal keeps Ctrl+\ (SIGQUIT). The tab's right-click menu has Split right too. |
| Cmd/Ctrl+Shift+\ | In a worktree: split down (the tab moves into a new group below). On Linux and Windows a focused terminal keeps it, as above. |
| Cmd/Ctrl+Alt+Left / Cmd/Ctrl+Alt+Right / Cmd/Ctrl+Alt+Up / Cmd/Ctrl+Alt+Down | In a worktree: focus the tab group on that side. Up and Down not inside the code editor (its add-cursor keys). Some Linux desktops take Ctrl+Alt+arrows for workspaces, and Chrome on macOS takes Cmd+Alt+Left and Right in the web client. |
| Cmd/Ctrl+Alt+Shift+Left / Cmd/Ctrl+Alt+Shift+Right / Cmd/Ctrl+Alt+Shift+Up / Cmd/Ctrl+Alt+Shift+Down | In a worktree: move the focused group's tab in front into the group on that side, or a new group there. The tab's right-click menu has the same moves (Move to group left, right, up, down). |
| Up / Down / Home / End | Move in the sidebar tree, lists (agents, profiles, notifications), tables (sessions, projects), menus, tabs and palette results. |
| Left / Right | In the sidebar tree: collapse or expand a project, or move between a project and its worktrees. In tab strips: the previous or next tab. |
| Enter | Open the focused row, run the palette result or menu item. |
| Shift+F10 / Menu | Open the right-click menu of the focused terminal or file. |
| Escape | Close the open menu, popover, flyout, drawer, context-panel sheet, dialog or palette; focus goes back where it was. |
| Cmd/Ctrl+Shift+D | Distill the terminal's selection into knowledge notes. |
| Cmd/Ctrl+S | Save the file open in the viewer. |
| Cmd/Ctrl+Enter | Start the agent from a first-prompt field. |

No other app shortcut uses K; Alt+arrows, Cmd/Ctrl+B and Cmd/Ctrl+K are checked against the terminal and Monaco as above. Inside the palette and menus: Up/Down move, Enter runs, Escape closes and focus returns to where it was.

### Tabs
- Surface strip, 32px; tabs separated by 1px rules; the active tab takes the terminal background and a 2px sage top edge. Exited sessions strike through their label.
- Page tabs (`.page-tabs`, the Agents and Knowledge pages): no strip surface or rules, 14px medium labels, the active tab marked by a 2px sage bottom edge. A page has one level of page tabs; a choice inside a tab (a source, a view) is a segmented control, never a second strip.
- Segmented control (`.segmented`, radios in one bordered row, the checked one raised on Surface-elevated): Settings › Appearance Mode, Knowledge › Distill's source. A view switch that owns a panel (the graph's Graph / List) keeps its tablist roles and keys and wears the same look (`.kg-mode`).

### Worktree terminals
- One tab per shell or agent session of the worktree, then + (New tab). + opens the shared KindRow (`kinds/KindRow.tsx`, the instant window's row) under it: Terminal, then every agent CLI the machine detects (ListAgentKinds without shell, each with its KindIcon, see Brand marks), Browser tab (Globe: a tab in the worktree's browser pane), then "…" (Ellipsis, "Start with a prompt or profile…"). Terminal is first and focused, so + then Enter still opens a shell; a missing CLI is `aria-disabled` with its reason in the caption; a kind that will skip its permission prompts says "Claude Code (skips permission prompts)". An icon starts that agent with no prompt and no argv (store.startAgent; the daemon applies the machine's skip_permissions). "…" opens "Start agent in <worktree>": Quick create's StartAgentForm (CLI and first prompt) and a Start with profile… button to the profile dialog.
- Under the + row's icons, a muted 12px caption (one line; two lines kept for every item when a state is long, so the row does not change height) names the one focused or under the pointer, with its state ("Claude Code (skips permission prompts)", "codex not on PATH"); it starts on Terminal and does not change the menu's width. It is the row's visible label, so the icons have no tooltips (one would open over the caption with the same words); screen readers get the name as `aria-label` and the state as `aria-description`, and the caption is `aria-hidden`.
- Opening a worktree from the sidebar or Alt+Up/Down while one of its agents needs input selects that agent's tab (`nav.ts` `waitingTab`: the remembered tab if it is one of those waiting, else the first), showing it if it was hidden; with none waiting, the last tab used.
- The worktree tab strip has no Start agent button: the + row is the one place to start an agent in a worktree. The palette's Start agent… keeps its dialog.
- An agent started with skipped permission prompts carries a muted ShieldOff icon (`role="img"`, "skips prompts", tooltip "Skips permission prompts: runs commands and edits files without asking") after its label, in tabs here and in the instant window, and after the kind in Agents › Runs rows. Icon and words, never color only.
- An agent tab's status reads "working", or with running sub-agents (Claude Code's Agent tool calls) "working · 2 sub-agents"; the same text is in the sidebar's and Home's status-mark names. The tab's tooltip adds the status detail when the agent waits or failed.
- An agent started while its worktree's setup script runs has no terminal yet, so it shows as a banner over the terminals (`create/SetupBanners.tsx`, `.agent-banner.setup-wait`): while waiting, Surface (it asks nothing, so no attention tint), the Starting mark, "Claude Code starts when setup finishes.", and ghost **Open setup terminal** (only while another tab is in front) and **Start now**. When the setup fails the agent does not start: the danger tint, `role="alert"`, "Setup failed (exit code 1). Claude Code did not start.", then Open setup terminal, Don't start (ghost) and **Start anyway** (default button). Under 720px the buttons wrap under the text.
- A worktree created with no setup script (in a project with none) gets one quiet Surface line under the tab strip, `.setup-hint`: wrench, "No setup script ran: <project> has none. **Create one**" and an × "Dismiss for this project" (remembered per project in localStorage `aven.setupHintDismissed`).
- Over the terminal, the active agent's status detail sits in a one-line banner with its `StatusBadge`: attention tint while it needs input, a 7% danger tint (`.agent-banner.error`) when it failed (e.g. a turn that ended on an API error: "API Error: Rate limit reached"). No banner while it works: the detail then is the last tool error ("Bash failed: Exit code 1"), which the agent usually handles itself; Agents › Runs shows it.
- Every tab has a 28px × (aria-label "Close <label>"), shown on hover, keyboard focus and the active tab, always on touch and phones (<= 720px); it keeps its room when hidden so labels do not move. A middle-click on a tab does what × does.
- An exited tab closes at once and is forgotten. A running one asks first, under the strip, with the instant window's `.confirm` alertdialog: "<label> is still running." **Stop it** (danger; agents stopAgent, shells killSession without forgetting: the tab shows "stopping…" and goes away when the session exits, or the strip shows the error), **Keep running in background**, **Cancel**. Focus starts on Cancel; Escape cancels and focus goes back to the tab. Settings › Terminal "Ask before closing a running terminal" (on by default, per device): off, × stops at once.
- Keep running hides the tab in this window only (`hiddenTabs.ts`, localStorage `aven.hiddenTabs`, kept across reloads). The session keeps running; Home's Agents card lists a hidden agent as detached. Opening it from the palette, Home or Agents shows the tab again. A quiet "N hidden" chip at the end of the strip opens a menu of the hidden sessions; picking one shows and selects it.
- No close-tab shortcut: Cmd/Ctrl+W is left to the window and the browser pane.
- The strip ends in the details-panel toggle only (a 28px icon button behind a 1px rule, Ctrl/Cmd+Alt+B); with tab groups it ends the strip of the group at the main area's top-right corner. The browser pane opens from + → Browser tab (a new tab in the worktree's browser pane; its own × closes it, and it closes itself when its last tab closes, by the user or a headless browser ending, so no empty placeholder stays) and the palette's Show/Hide browser; deleting the worktree from the sidebar row's menu or the palette's Remove worktree….
- An ended agent's tab (done or error, its current session) shows the agent banner (`.agent-banner.ended`: Surface, or the danger tint when it failed): the status badge, the detail ("exited with code 1", "ended by restart"), and on the right **Restart** and **Resume conversation** (ghost small buttons, `agents/Restart.tsx`; Resume only for kinds that can resume, `Agent.resumable`). Tooltips say what each does; Resume without a known Claude Code session id says it continues the latest conversation in the folder. The new session replaces the ended tab and comes to front. The instant window's banner does the same.

### Tab groups
- The worktree main area (terminal, agent, file and diff tabs; the browser pane stays its own side pane) is a layout tree (`layout/tree.ts`, pure and unit-tested; `layout/SplitView.tsx` renders it): a leaf is a tab group, its own strip and the tab in front; an inner node splits its children side by side or stacked, with a fraction each, to any depth. One group looks exactly like the old single strip (tablist "Terminals"); with more, each strip is "Terminals, group 2 of 3" and each group a `section` "Group 2 of 3".
- **The focused group** is the one + (each strip has its own, which opens into that group), the "N hidden" chip (shown in the focused group's strip; picking a hidden tab brings it back there), new tabs from the palette, Files and Changes, and the keyboard act on. Its tab in front keeps the 2px sage top edge; the other groups' tabs in front take a `--border-strong` top edge and a muted label. A click or focus anywhere in a group focuses it. The app's one "active tab" (the sidebar, palette, `aven.nav`) is the focused group's tab in front, both ways (`layout/useLayout.ts`): opening a session from the palette brings its group to front.
- **Dragging a tab** (mouse or pen, 5px before it is a drag; touch scrolls the strip instead): a ghost follows the pointer (Surface elevated, `--border-strong`, Pop shadow, the tab's glyph and label; it floats, so it may have a shadow) and the source tab drops to 45% opacity. Over a strip a 2px sage insertion marker shows where it lands (reorders within its own strip); over a group's outer quarter a translucent half (`color-mix(--aven-accent 16%)` fill, 70% accent 1px ring, `--radius-md`, 4px inset) shows the split; over the middle the whole body shows a move. Its own group's middle, or the edge of a group whose only tab it is, shows nothing and does nothing. Escape cancels; the click that ends a drag is swallowed.
- **Tab menu** (right-click, Menu key or Shift+F10 on a tab): Split right (Ctrl/Cmd+\\), Split down (Ctrl/Cmd+Shift+\\), Move to group left / right / up / down (into the neighbouring group by geometry, the one with the most shared edge; with none on that side a new group there), Close group. Split needs another tab to stay behind; disabled items stay listed. **Close group** never stops anything: its tabs join the group beside it. Shortcuts: see Keyboard shortcuts (Cmd/Ctrl+Alt+arrows focus a group, +Shift moves the tab).
- **Dividers**: a 1px `--border` rule between children with a 7px hit area; on hover, drag and keyboard focus it shows the Resize handle's 45% accent (`--duration-fast` fade). `role="separator"`, `aria-orientation` (vertical between side-by-side groups), `aria-valuenow` = the first side's percent of the pair, min/max from the smallest group (160px wide, 96px tall), `aria-valuetext` "60% and 40%". Arrow keys along the split move it 10px (Shift 30px), Home/End to the limits; a double click makes every child of that split the same size. Sizes change instantly, never animated.
- **No empty groups**: closing (or hiding, or a session ending) a group's last tab removes the group and collapses its split; a split left with one child becomes that child, and a split inside one of the same direction joins it. Focus goes to the nearest group in reading order. Only a worktree with no tabs at all shows one empty group with the empty state.
- **Terminals move, never restart**: each tab's pane renders once into a node of its own that moves into the group showing it, so an xterm keeps its scrollback, stream, WebGL renderer and selection; the pane refits from its ResizeObserver. A tab coming to front in a group without focus does not take keyboard focus. File viewers move the same way, keeping unsaved edits.
- **Persistence**: per worktree, per device, in localStorage `aven.layout` (`{"<machine>/<worktree id>": layout}`, the last 50). Restored on reopen; sessions and files that no longer exist drop out (file tabs are not kept across reloads) and their groups collapse. An empty layout is never written, so a reload that has not listed sessions yet keeps the stored one.
- **Phones (<= 720px)**: no splits. Only the focused group shows, its strip starting with a group switcher (a 36px bordered button "2/3", name "Group 2 of 3: switch group", opening from the strip's left end: every group as a radio item, its number and its tab names, the current one with an accent Check). Split and move items leave the tab menu and their shortcuts do nothing; the layout is kept for wider windows.
- **Motion**: the drop preview fades in (`--duration-fast`) and slides between halves (`--duration-control`, `--ease-out`) as the pointer changes zone. Reduced motion: it changes place at once (no transition; the fade runs at 0ms with the other tokens). No other part of tab groups animates.

### Pasting images into terminals
- An image pasted into a terminal (Cmd+V on macOS; Ctrl+V on the desktop elsewhere, which still sends ^V when the clipboard has no image; Ctrl+Shift+V or a browser's paste with no text), or any file dropped on it, is uploaded to the session's machine and its absolute path pasted: bracketed when the program asked for it, then a space, no Enter. Several files are space-separated; a path with spaces is single-quoted. Text pastes are unchanged. Agent CLIs on remotes read images from paths; their own Ctrl+V reads the remote's clipboard.
- Where: `~/.cache/aven/paste/<yyyymmdd-hhmmss>-<4 hex>.png` (folder 0700, files 0600); dropped files keep their names in a `<stamp>` folder there. avend deletes entries older than 7 days at start and daily. A host session on the desktop gets a dropped file's own path, with no copy. 20 MB per file: over it, an error toast names the file and its size.
- While uploading, a bar in the exit bar's band under the terminal says "Uploading <name> to <machine>… 1.2 MB of 8.4 MB" (a status region; the name cut at 24ch, 12ch on phones, with an ellipsis, whole in the tooltip) with Cancel; a cancelled upload deletes what it wrote. Then a toast "Image uploaded to <machine>: <path>" (or "N files uploaded to <machine>: <folder>"), or the error. A file dragged over a terminal gets a 2px dashed `--focus` outline inset 4px.
- The context menu adds "Paste image" after Paste when the clipboard has an image (desktop: checked in main; web: only when clipboard-read is already granted, so right-click never prompts). Paste with no text on the clipboard pastes an image as well. Settings › Terminal "Paste images as file paths" (on by default, per device): off, images and drops do nothing and Ctrl+V is ^V.

### Links in terminals
- http, https and mailto URLs in terminal output are links (`terminalUrls.ts`, a link provider of our own): rows the terminal wrapped are joined, so a long URL is one link; trailing `. , ; : ! ?` and quotes are left out, and a closing bracket only when the URL has no matching opening one (`…/Foo_(bar)` keeps it). OSC 8 hyperlinks go through xterm's linkHandler, http(s) only. Other schemes (file:, vscode:, …) stay plain text. Hover: xterm's underline and the pointer cursor.
- A click opens the link menu (`TerminalLinkMenu.tsx`, the menu pattern: a fixed MenuPanel in a portal, 300px) under the link's first cell on the clicked row, upward from the row near the window's bottom, clamped to the window. Top row: the URL in the code font, `--text-xs`, middle-truncated at 40 characters (whole in the tooltip), then Copy: an icon menuitem that turns into a success Check with "Copied" for 1.6s (a polite status region says it too; "Not copied" in danger when the clipboard refuses). A remote localhost link adds one muted `--text-2xs` line: "Opening forwards port 3000 from devbox". Then a separator, **Open in browser** (ExternalLink; "Open in mail app" with Mail for mailto) and **Open in Aven** (AppWindow; web links only). The item Cmd/Ctrl+click picks (Settings › openUrlsIn) carries the muted hint "⌘-click" / "Ctrl+click" on its right, like a shortcut, and has focus when the menu opens, so Enter does the same. Up/Down/Home/End move, Escape, Tab or a click outside close it, and focus goes back to the terminal. No entrance animation.
- Cmd/Ctrl+click skips the menu. Every open goes through `isOpenable` first (refusals follow the refusal toast shape).
- A localhost link in a remote machine's terminal is forwarded before it opens, in either place: the local port is the same number when free, else the next free one up (the daemon tries 20, then any free port), an existing forward of that port is reused, and the forward is temporary unless auto-forward is on for the machine, like a URL an agent opens. It shows in Ports like the others. When the local port differs, a toast says so: "localhost:3000 on devbox → localhost:3001 here (3000 is in use)" or "(already forwarded)"; a new forward on the same number says "Forwarded localhost:3000 on devbox to localhost:3000 here"; an existing forward on the same number says nothing. A localhost link in a host terminal opens as it is.

### File tabs
- Files opened from the Files tab (tree or search) open in place, as tabs after the terminal tabs in the same strip, in the existing `FileViewer` (Monaco with Save and the conflict banner; markdown opens as the rendered preview, with Edit to switch to the editor; images; a Download notice for binary and large files). Each has its type icon and name; the tooltip gives the path relative to the worktree. Per worktree, kept while switching worktrees (`fileTabs.ts`, not persisted).
- A single click opens a **preview** tab: the name in italics, accessible name "<name> (preview)", replaced by the next preview. A double click (in the tree, a result or on the tab), Enter, or an edit keeps it. Unsaved edits show the warning dot and ", unsaved changes" in the name.
- While a file tab is in front no terminal tab is selected; clicking any terminal tab brings the terminals back. Viewers stay mounted behind other tabs, so unsaved edits survive switching.
- × and middle-click close a file tab like a terminal tab; with unsaved edits it asks under the strip in the same `.confirm` alertdialog: "<name> has unsaved changes." **Save** (focused; closes when the save succeeds, else the tab comes to front with the conflict or error), **Discard**, **Cancel** (Escape; focus back to the tab).

### Diff tabs
- A diff opened from Changes is a tab among the file tabs (`fileTabs.ts`, keyed `diff:<staged|work>:<path>` so it never collides with the file's own tab), with the GitCompareArrows icon, the file name and a muted "diff" or "staged" after it; tooltip "<path> · changes". It shares the preview slot and closes like a file tab (never asks: it is read-only).
- `changes/DiffView.tsx`: a 36px Surface-elevated head: the side as a pill tag (Staged, Unstaged, Untracked, Conflict in danger), the path in mono ("old → new" for renames), "+n −m" in success/danger mono, then Refresh (icon), Open file and Reveal in Files (opens the details' Files tab at the file; ghost small buttons; Open file is disabled for a deleted file). Header facts (New file, Renamed from x, 90% similar, mode changes) in a muted line under it.
- The body is on the terminal background: a table of old and new line numbers (subtle, tabular, a 1px rule after them), the sign column and the text, 12px mono, 20px rows, no ligatures, `white-space: pre` with sideways scroll. Added rows take `color-mix(--success 11%, --term-bg)`, removed rows `color-mix(--danger 10%, --term-bg)`; their numbers and the sign take the state color. The sign is text ("+" or "−") with "added"/"removed" for screen readers, so the tint is never the only mark. Words that changed inside a paired line (`changes/wordDiff.ts`: a run of removed lines and the added run right after it, paired in order, the overlap of unequal runs) take the strong tint over the row's: `--diff-add-strong` `color-mix(--success 42%, --term-bg)` and `--diff-del-strong` `color-mix(--danger 40%, --term-bg)`, `--radius-xs` corners, no other hue, derived from the state tokens like the row tints so every theme follows (diff text stays at 4.5:1 or more on them (7:1 in high contrast) in every built-in theme, enforced in `wordDiff.test.ts`). Tokens are words, runs of spaces and single punctuation; changes split only by spaces join into one mark. A pair gets no marks when under 40% of its non-space text is shared, when either line is over 500 characters, or when the whole line changed, so unrelated lines never light up end to end; combined diffs get none. The row tint and its sign stay the line's mark; the word tint only narrows it, and in forced-colors mode it becomes an underline. The marks are plain inline spans, so a copy is the plain line. Computed for the rows on screen, once per load. Hunks are a Surface row "Line 12 · functionName" in the UI face. Combined (conflict) diffs hide the old-number column. Binary: "Binary file" empty state; past 1 MiB: a warning line "Showing the first 1 MiB of this diff."; over 4000 rows: "Show all n lines".
- The diff reloads when the worktree's changes do, keeping the old text on screen while it loads. No staging, reverting or editing from a diff.

### Panels and tables
- Surface-elevated background, 1px border, 10px radius, 16px 20px padding, sentence-case 14px title.
- Tables: 6px row padding, top rule between rows, column heads as group labels, numbers tabular.
- Tables of things you act on (Sessions, Projects) use roving focus (`useRovingRows`): one row is in the Tab order, Up, Down, Home and End move between rows, Enter opens, and the row's buttons are reachable only from the active row. Wide tables scroll sideways inside `.table-scroll`.

### Inputs
- Surface-elevated background, 1px `--control-border`, 7px radius, 5px 8px padding; focus ring as above; placeholder in `--subtle-foreground`.

### Menus and dialogs
- Menus: Surface elevated, 10px radius, 4px padding, Pop shadow; items 6px 8px. A right-click menu opens at the pointer, inside the window: within 240px of the bottom edge it opens upward from the point (its bottom at the pointer, `top: auto` so the anchored menu style does not also apply). Dialogs: 14px radius, Float shadow, `--scrim` behind.
- Behaviour lives in `packages/ui/src/primitives/`:
  - `MenuButton`: the label, then a chevron that turns when open. Opening focuses the first item; arrows, Home and End move between items; Escape closes and returns focus to the button.
  - `Dialog`: focus moves in, Tab stays inside, and focus returns to the opener on close.
- Every floating element registers with `useOverlay`, so the native browser view hides under it.

### Port forwards
- **Port forwarding is FastForward** (Lucide, the two triangles), never Plus: Forward port… (Ports header, the worktree Ports tab header), Forward in a port row, and the icon half of the Forward split button.
- Forward is a split button: the icon button (FastForward, "Forward") forwards (local port = remote port when free, else the next free one up, 20 tries, else any), its chevron menu has "Forward to port…", a one-field dialog for the local port (1 to 65535; the daemon's "local port N is in use" shows under the field, nothing falls back to another port).
- "Forward port…" (Ports header, worktree Ports tab, palette) is a dialog: Machine (remotes; the host is listed but explains that its ports need no forward and the submit is disabled), Remote host (127.0.0.1; any hostname or IP the machine reaches, no scheme, port or spaces), Remote port, Local port (optional). Field errors show under each field, the daemon's under the form.
- Machines › Forwards rows are a grid at every width: Target (takes the rest, ellipsized, whole in the tooltip), local address (136px), the state word alone in its color (64px), connections (104px), the four actions (136px). An error's reason is never squeezed into the state cell: it is a cell of its own on a line under the row, danger `--text-xs`, wrapping in full, and the row's `aria-describedby`.
- Machines › All machines: a machine's state line (an ssh error, the upload progress) wraps to two lines, then ends in an ellipsis; the selected or keyboard-focused row and the row's tooltip show it whole.
- Every forward row (the Machines page and the worktree Ports tab; Home's compact rows put these in a … menu, see Home), as 14px icon buttons: Open (ExternalLink), Copy URL (Copy; `http://127.0.0.1:<local>/` through the shell's clipboard, toast "Copied <url>"), Change port… (Pencil; the same dialog; the forward moves to the new port under the same id in one call) and Stop (Square). Chevron menus inside tables and chip rows are fixed-position (`DropMenu`), so a scroll box does not clip them.
- A URL a remote session asks to open gets a temporary forward (tagged auto, not kept across restarts, any free local port) unless auto-forward is on for that machine. A link the user clicks in a terminal gets the same lifetime but keeps the port's number when it can (see Links in terminals). A session may open only http, https and mailto links; anything else is refused with a danger toast that names the link, the machine, what does open and why ("Not opening file:///… from build-01: a session can open only http, https and mailto links, since a file: or app link could start a program on this computer."). Refusal toasts follow that shape: what was not done, then what is allowed and the reason, in one sentence.

### Tooltips
- Foreground fill with background text, 12px, 5px radius, Pop shadow, just below the control. They show after a short hover delay and at once on keyboard focus; Escape hides them.
- An icon-only control is an `IconButton`: its label is both its accessible name and its tooltip. No `title` attributes on those.

### Status badge and states
- `StatusMark` is the shape-and-color mark with an accessible name. `StatusBadge` adds the state's name in text ("needs input", "error").
- `EmptyState` says what is missing and what to do. `LoadingState` is announced as a status. `ErrorState` is an alert with an optional Retry.

### Tabs
- `role="tablist"` strips use roving focus (icon tabs too, see Worktree context panel): only the selected tab is in the Tab order, and Left, Right, Home and End select. `tablistKeys` adds the keys to strips with their own markup.

### Knowledge review
- The Knowledge page has three page tabs (`.page-tabs`, as on Agents): Review (the default while drafts wait), Distill (the "New distill" step) and Graph. The Distill panel stays mounted, so switching tabs does not drop a selection or cancel a running distill.
- New distill: the source is a segmented control (Transcripts, Terminal, Paste, Web page); each keeps what it holds and they are distilled together. Opened from a worktree, an × icon button "Close new distill" goes back to it; opened from Home there is none (the back arrow does that). Opening a transcript selects every message ("5 of 5 selected"; None clears, click and shift-click pick). A message's author is a muted 12px sentence-case word: You, Claude Code or Codex, Tool. The list says "1 message" / "3 messages" and relative times ("2 h ago", the date in the tooltip).
- A distill's proposed notes become candidates (`knowledge/candidates.ts`): kept in this client's localStorage per vault, so they survive navigation and reloads but not a change of device. Status is draft, approved or rejected.
- A candidate card: kind as a quiet uppercase label (decision, pattern, debugging, convention, detail; "note" when the agent gave none), title, new note or append, status; "Why" with the agent's one-line reason; source (with a link to the worktree it came from), project and relative time (absolute in the tooltip); the path; **the note itself** (`NoteExcerpt`): rendered without its frontmatter (the facts above carry it) on the page background in a bordered box, cut at about eight lines with a fade and a "Show all" / "Show less" link (`aria-expanded`); an append says "Appended to `<path>`" over the section it adds. Nobody approves text they have not seen. Edit replaces the excerpt with the editor and preview; Approve (default style), Reject (ghost).
- Drafts are selected by default; the sticky approve bar holds the editable commit message, Push and "Approve n selected", the screen's one primary button. A card's own Approve saves just that note with the default message. The bar sits on the window's bottom edge: it pulls `.main`'s bottom padding under itself (`--kn-below`, 40px, 88px on phones), a solid Surface with a top border and top corners, so no card shows beneath it.
- Rejected and approved candidates stay as compact rows (Restore; commit SHA) until "Clear rejected" / "Clear approved".
- The Knowledge destination's count is the number of drafts awaiting review.
- A card's source link opens the agent or terminal session it came from while that session exists, else its worktree; with neither, the source is plain text.
- Obsidian checks (`knowledge/LintWarnings.tsx`, styles in `knowledge/obsidian.css`): the daemon's `lint_notes` runs on every draft (again 400ms after an edit) and a card with findings shows a warning-tinted block under "Why": a warning square plus "n checks · k fixable", one row per finding (line number, its kind in muted 11px: Frontmatter, Property, Tag, Link, Suggested link, Callout, Embed; message with wikilinks and values in mono, a "fix" chip only when fixable and manual rows are mixed) and "Apply n fixes", which replaces the draft's markdown with the daemon's `fixed_markdown`. A clean draft shows nothing.
- Kept source (`KeepSource` in `knowledge/CandidateReview.tsx`): above the cards, one bordered row per distill that returned its material: a "Keep the source" checkbox (with the distill's source label after a colon when several distills wait), and under it, indented to the label, a muted line: "Saved with the notes as `Sources/<file>.md` (3.2 KB[, cut at 200 KB]); new notes link it in `sources`, appended sections in a Source line." or, off, "Not saved: the notes keep no copy of the material they came from." It starts at the vault's "Keep distill sources" and is remembered per distill. Approving drafts of several distills makes one commit per distill.
- Plain-mention link fixes are lint rows like the others, of kind Suggested link: "Link "Title": the text names it without a link (fix: [[File|text]])."
- Distill's fourth source tab, Web page, takes a URL; the host clips it with the user's `defuddle` CLI, and without it the distill error says how to install it.

### Knowledge graph
- `knowledge/graph/`: a d3-force layout on Canvas 2D. The canvas reads the color tokens and `--font-ui` at draw time and repaints when the OS theme flips; it is DPR-aware.
- Shapes say what a node is: notes are filled dots sized by link count, tags are rings, projects squares, sources (the session kind that wrote a note) diamonds, unresolved targets faint rings. Edges: wikilinks solid, tags dotted, sources dashed. All neutral; the accent marks only the hovered or selected node, its edges and search matches (a ring). Everything else dims to 16%.
- Labels are 12px Inter in screen space: all of them once zoomed in, otherwise only the focus and matches. A label that would overlap another label or run through another dot is skipped (the hovered or selected node's label always draws), and labels stay inside the canvas. The fit frames the dots and the labels it will draw; a local graph pins its centre node and keeps it near the middle.
- Reduced motion, and vaults over 1,500 nodes: the layout runs off screen in 12ms slices, then paints (a large vault paints progress every 300ms); no animation.
- The canvas is `role="img"` with a summary; the List view (Tabs: Graph / List) carries the same notes, search and filters, with arrow-key roving focus.
- Toolbar: search (with the match count), the vault picker when there are several, **Filters** (a Popover button with SlidersHorizontal; named "Filters, 2 on" with a count badge while project, tag or kind filters are set) holding labelled Project, Tag and Kind selects, a "Show" group of Tags, Sources and Unresolved checkboxes and Clear filters (an X icon button); then at the right Export to Canvas as an icon button (FileOutput) and Graph / List. Four controls: one row from 1440 down to 1024; on a phone the search takes the first row and the rest share the second.
- The note detail shows the note's text under its path, before the facts and links: read from the host's working copy (`read_file`, the first 64 KB), rendered without frontmatter in a bordered box 280px high that scrolls and takes focus ("Note text"). Reading shows a quiet line; a failure says why.
- "Open in Obsidian" (`obsidian://open?vault=<vault folder name>&file=<path>`) appears only in the desktop app on the host.
- "Export to Canvas" (toolbar icon button, `graph/ExportCanvas.tsx`; "Exporting…" beside it while it runs) writes the notes shown, at their current layout positions (a grid from the List view), to `Aven/Graph <date>.canvas` and commits it; the result line names the file and commit (and "Open in Obsidian" on the desktop host) and wraps under the button on a phone.
- README and index notes (folder notes) are not in the graph unless a note links them. Tags start on when fewer than half the notes have a link (so a sparse vault's related notes still sit together) and off otherwise, until the user flips the toggle.
- Settings → Knowledge: the vault row's meta line says "Sources kept in Sources/" or "Sources not kept"; Edit has a "Keep distill sources" checkbox with a muted line under it, indented to the label.
- Settings → Knowledge: each vault row ends with "Aven views" and "Add Aven views", which writes and commits `Aven/Knowledge.base`; right after connecting a vault the row offers it (accent tint, "Not now"). An existing file asks "Replace" / "Keep mine".

### Command palette
- Cmd/Ctrl+K or the sidebar's Search button (bottom row, with the shortcut shown) opens a `Dialog` (focus trap, focus restore, `useOverlay`) with a `SearchInput` over a listbox. Focus stays in the field (`aria-activedescendant`); Up/Down move and wrap, Home/End jump while the field is empty, Enter runs, Escape closes at once (the field does not clear first).
- Results, grouped: Actions (the quick-create entries, show/hide context panel, collapse/expand sidebar, mark notifications read), Go to (the four destinations, Agents › Profiles and Providers, Machines, Files, Settings), Worktrees, Agents, Sessions and Projects of every connected machine, each naming its machine when there is more than one. An agent row leads with its state mark (`StatusMark`, decorative: the hint says the state) and its `KindIcon`, as in the Agents rows. Agents also lists "Restart <agent>" and "Resume conversation: <agent>" for each ended agent (Resume only when it can resume); they run at once and open the new session, and a refusal is a toast. Searching, the group holding the best match comes first; with an empty query, the last six items run (localStorage `aven.palette.recent`) come first.
- One matcher, `palette/match.ts`, no dependency: a substring at a word start, then initials ("ap" → Agents › Profiles), then any substring, then scattered characters in order. Labels outrank keywords (branch, path, prompt).
- A result that cannot run stays listed, dimmed, with its reason in place of the hint ("Open a worktree first"); Enter does nothing on it.

### Assistant panel
- `packages/ui/src/assistant/` (docs/specs/assistant.md §5). Cmd/Ctrl+J, the sidebar's Ask Aven button (bottom row) or the palette's "Ask Aven: <text>" open it on every page. It is a third shell column at the right edge, full window height, 360 to 480px (drag or arrow keys on its left edge; width remembered in `aven.assistant`). While it is open the worktree context panel steps aside; closing it, or the panel's own toggle, gives the edge back. At phone width (<= 720px) it is a full-screen sheet registered with `useOverlay`.
- Header (52px, Surface): thread title, the CLI pill (a tag; "not installed" from Providers data, "not logged in" once a run said so, in warning text; it opens Agents › Providers), New thread, History, Close.
- Messages: the user's text in a quiet Surface-elevated bubble on the right; Aven's reply as plain markdown through the shared sanitizer, with only http(s) links (open outside) and `aven://` in-app links left; images become their alt text. One muted tool-activity line per turn ("Read 3 agents, 1 check log") expands to the calls; two or more proposals count instead of listing ("Read 2 agents, Proposed 2 actions"), since each has its card. "Thinking…" with the spinner until the first event.
- Failed turns are inline blocks with a next step: CLI not installed, not logged in (the login command), timeout, other failures (Try again, Open Agents › Providers); a stopped turn is one muted line.
- Composer: context chip, the place's own name after a 12px mark of what it is ("Home" after AppWindow, "auth-fix" after GitBranch, "Claude Code · auth-fix" after the Claude mark, "Knowledge · auth-fix" after BookOpen; removable until the place changes, "Remove context: auth-fix"), Enter sends, Shift+Enter is a new line, Stop replaces Send while a reply runs, Escape closes. Focus moves to the composer on open and back on close.
- History: search by title, open, delete with an inline confirm. Settings › Assistant: CLI (not-installed ones disabled), optional model, Clear all conversations with a confirm.
- Action cards (A3): a bordered Surface-elevated block under the reply that proposed it. Title in plain words ("Start agent reviewer on fix-login"), a state tag (Waiting for you in warning, Running with the spinner, Done in success, Failed in danger, Dismissed muted), "on <machine>", then every parameter as a label / monospace value grid; long values (prompt, input text, PR body) show in full in a Terminal-background block that scrolls past 160px and takes focus. Pending: **Run** (primary) and Dismiss (ghost) with "Nothing runs until you click Run"; running disables both; done shows the outcome and a link to what was made (Open worktree, Open agent, the forward's URL); failed shows the daemon's error in mono. Input text arrives without control characters or escape sequences; when the daemon took any out, a Removed row after Text says what ("1 escape sequence, 1 control character (CR)"), and no row shows when nothing was removed. A pending card has a warning-tinted edge; a dismissed one drops to the page background. The card itself is focusable (Tab), and no shortcut runs an action.
- **Agent profile cards** (`save_agent_profile`, `Messages.tsx` `ProfileCardBody`): the profile in the same label / value grid, compactly: Name (mono), Agent with its product mark (`KindIcon`, never a generic glyph) and display name, Model and Permission mode (mono, or a muted "CLI default"), Skips permission prompts only when the profile sets it, From template, one "Also" line for the rest ("3 allowed tools · MCP: docs · new worktree per run"), and the first three lines of the instructions in the Terminal-background block (96px at most, "…" when there is more). A card that replaces a saved profile adds, under a 1px rule, "Replaces the saved profile <name>:" and one line per change ("Model: opus → sonnet"; long text says added, changed or removed). Pending: **Save** (primary, Save icon), **Edit…** (default) and Dismiss (ghost) with "Nothing is saved until you click Save." Save is the client's: it sends the profile with the normal save call to the card's machine (create only unless the card said it replaces), and only then tells the daemon; Dismiss reads "Dismissed. Nothing was saved."; a refused save keeps the card waiting with "Not saved: <reason>". If that machine's Agent profiles page is open, it reloads and selects the saved profile. Edit… opens Agents › Profiles on that machine with the proposal as an unsaved draft (over the saved profile when it replaces one, else as New profile), with a muted line under the editor's head saying it is Aven's and not saved yet; the card stays waiting. On phones Edit… closes the sheet so the editor shows.
- A run that ends while the panel is closed adds an inbox notice ("Aven answered"); a new card adds "Aven proposes an action"; both open the thread. A reload or another window re-attaches to a running reply (watch_assistant_thread) instead of polling.

### Quick create
- A Create menu (+) in the sidebar's bottom row (expanded and rail), also the palette's Actions: New worktree… (the New worktree dialog, with its project picker), Start agent… (a dialog: installed CLIs, not-installed ones disabled with the daemon's reason, optional first prompt, and the quiet line "Skips permission prompts · change in Settings" while the machine setting is on for that kind; the same call as the worktree's + row), New terminal (in the open worktree), Instant session… (the instant-session start menu), New agent profile… (Agents › Profiles with the New/templates menu open), Add project… (the Add project dialog).
- Each entry that cannot run is disabled and says why under its label: the machine is not connected, no worktree is open, no project yet. Arrow keys skip disabled entries.

### Notification inbox
- A bell in the sidebar's bottom row (expanded and rail) with the unread count in an attention badge. It opens a Popover, registered with useOverlay: newest first, Up/Down/Home/End move (Down from the bell enters the list), Enter or click opens the target and marks it read, and "Mark all read" (a CheckCheck icon button, disabled with nothing unread) clears the count. Its head is a panel title, "Notifications" in 14px 600 sentence case, not the sidebar's micro-caps group label. In the rail it opens beside the rail.
- Events come from `notifications.ts`, a pure deriver over each machine's store changes: agent needs input, finished or failed; PR checks turning failing, or passing after pending or failing; changes requested on a PR; a copy finished or failed; a worker reported done ("Done: <task>", its status mark DONE, or ERROR when it reported --failed), asked a question or escalated ("Worker asks: <question>", MessageCircleQuestion in the warn tone), or exited without reporting (Aven's system message, ERROR). Worker notices name the worker's worktree, show the first line of the message and open the coordinator's terminal, where the agent reads it with `aven orchestration check`. Nothing is reported for the first listing or for a PR seen for the first time; ids are stable per transition, so a repeat is dropped. Each event has its machine, project / worktree (or "instant", or the copied file and route), time and target: the agent's terminal, the worktree (its PR band) or the Transfers panel.
- Events live in memory and are lost on reload, by design. What is read (a time plus opened ids) is kept in localStorage (`aven.notifications.read`).
- Transfers keep their own bottom-row button: the inbox records finished and failed copies, but live progress and Cancel stay in the Transfers panel.
- No desktop OS notifications: the preload bridge has no notification call, and this change adds none.

### Agents page
- Tabs Runs, Profiles, Providers. The sidebar's Agent profiles and Settings' Open Profiles land on Profiles.
- Runs: groups in status order (needs input first) headed by a `StatusBadge` and count; rows show the mark, kind (and profile), project / worktree or "instant · cwd", machine, status detail or first prompt (led by a muted, tabular "2 sub-agents" while sub-agents run), and running time (start to now, or to the last update once done or failed). The rows are one roving list: Up, Down, Home, End move; Enter or click opens the agent in its worktree. An ended agent's row has Restart and Resume conversation after it (tabbable only on the current row; under the row's text below 900px).
- Profiles: a machine picker (the sidebar's machine first; machines that are not connected say so) over the ProfilesPanel of that machine.
- Providers: one section per connected machine, a row per agent CLI from ListAgentKinds: name, command, "installed" and the version (or "version unknown"), or "not installed" with the daemon's reason ("<command>" not found on PATH). No install actions: Aven does not install CLIs.

### Instant-session window
- Floating Surface-elevated window with a Surface title bar holding tabs and window controls; Float shadow; on narrow screens a full-width bottom sheet with a drag handle.
- New tab (the tab bar's + and the button's right-click menu): the same list as the worktree strip's + (`newTabChoices`): a row of 32px icon buttons with no text: Terminal, every detected agent CLI with its KindIcon, Browser tab (Globe). The prompt/profile "…" stays in the worktree strip. Whether agents skip permission prompts is the machine's setting (Settings › Agents), applied by the daemon; the tooltip says "(skips permission prompts)" while it is on. Names are aria-labels; the row's caption (see Worktree terminals) shows the focused or pointed-at icon's name and state, and an agent whose CLI is missing, or while kinds load, is `aria-disabled` but focusable, the caption saying why ("codex not on PATH", "Checking…"). Arrows, Home, End and Tab move along the row; Escape or Tab past an end closes it. A start error shows under the row. "Show N sessions running in background" is a text row in the button's menu only.
- New sessions start in Settings › Instant sessions' start folder (home by default); the window itself carries no folder controls.
- Browser tabs embed the worktree browser's web view (address bar, http/https only), named by page title or host; × closes without asking. Their addresses are kept with the window layout and reopen after a reload.

### Status bar
- `packages/ui/src/statusbar/`: a Surface band along the bottom of the window, under the sidebar and the page (a third shell row), on every page: a 1px top rule over 24px-tall buttons, so the row is 25px; 12px text, muted labels, foreground tabular numbers.
- Left: the selected machine's stats, named when it is not the host: "CPU 23% · Mem 6.1/16 GB · Disk 78% · ↓1.2 ↑0.3 MB/s" (Disk is the home filesystem). Right: "Claude 5h 4% ▬ · 7d 27% ▬" and "Codex 5h x% ▬ · 7d y% ▬" (led by the CLI's brand mark), each only once its CLI reported usage. **Usage bars:** after each percentage a 28x4px pill meter (track `--foreground` at 16%, fill to the percentage in muted foreground, `--warning` from 85%, `--danger` from 95%, subtle at 60% when out of date); decorative (`aria-hidden`): the percentage, the threshold mark and its word carry the value. Narrow bars (phones) keep one window per CLI, the fullest that still holds, with its bar. The usage popover shows the same bars at 120x6px beside each window. Until Claude Code reports, a quiet "Claude —" stands in, whose tooltip says where it comes from ("Shows after a Claude Code reply in a session started from Aven. Sessions started in other apps or terminals don't report here."); the popover repeats it with a Start Claude Code button (an instant Claude Code session, the instant window's own path), and says Codex "Shows after a Codex session runs on this machine." Settings › Status bar has the same two lines and button under "Subscription usage". Aven reads no credentials and calls no usage API.
- When the bar runs short, the machine name gives way first: it ends in an ellipsis (never under 2 characters), while the numbers and the usage items keep their full width. The full name leads the tooltip and stays in the button's accessible name. A selected machine that has never connected has no stats: that side of the bar stays empty (the not-connected line above the page says why), never the host's numbers under its name.
- **Other machines:** the bar shows the selected machine, so every other connected machine is sampled every 30s (`useMachineAlerts`) and one that is high or critical adds its mark and name after the values ("⬣ build-01", danger or warning like the values, "+1" for more; the mark alone on phones, the name visually hidden). Every measured disk counts, not only the home one. The tooltip says what is over, worst first ("build-01: disk /srv/src/api 95% (critical), memory 92% (high), CPU 91% (high)."; a machine with one disk says "disk"); the popover has the rest.
- Thresholds: 85% and over is warning (triangle mark, "high"), 95% and over danger (octagon mark, "critical", semibold); the word is in the accessible name and the tooltip, so color is never alone. A usage window whose reset time passed, or that was seen longer ago than it lasts, is out of date: muted with a dotted underline and "(out of date)", never a warning.
- Tooltips carry the details: cores and load, memory and disk in words; per window the percentage, the reset as relative and local time, the machine it came from when that is not the selected one, and "As of 3 min ago".
- Each section is a button opening a popover above it (Escape closes, focus returns): every connected machine's stats (CPU and load, memory, swap, each measured disk with its path, network), or both windows of each CLI per machine with model and the last `claude -p` limit status. A window's reset time is its own muted line under its value ("Resets in 2 h (14:00)"), never a "· resets" tail that wraps to start a line with "·". Other machines' stats are watched only while that popover is open.
- Settings › Status bar turns machine stats and usage off separately; with both off the bar and its row go away. Stats are sampled by the daemon only while watched.
- Phones (<= 720px): icons with the percentage for CPU and memory, and each CLI's fullest current window ("Claude 27%"); popovers span the width. The buttons are 36px tall and at least 36px wide (the touch target), so the row is 37px. The usage meters are 20px there, and another machine's mark follows the values without a dot, so the bar fits 390px with the mark shown. The bar is marked `data-fab-avoid`, so the instant-session button sits above it; toasts move up by the bar's height.

### Update card
- `packages/ui/src/updates/UpdateCard.tsx`: the desktop's notice for a new version, a floating card in the window's bottom-right corner above the status bar (16px inset). 320px wide; on phones (<= 720px) the window's width less 16px each side. Surface elevated, 1px `--border`, 10px radius, Pop shadow: the toast family, one step larger. Its z-index sits under toasts, so a toast is never covered.
- Layout: a 16px state icon (CircleArrowUp in sage; TriangleAlert in danger for a failure, with a danger-tinted border), then the title (14px semibold, "Aven 0.4.0 is ready"), one muted 13px line, and the actions right-aligned under the text: ghost **Later**, then the primary action.
- Steps: a .deb's new version ("is available", the first line of the notes when it is 90 characters or fewer, else a "What's new" link to Settings › Updates; **Download** opens the release page and puts the card away for that run); a download the user started (a 4px sage bar on `--border` with a tabular percent; Later only); ready (**Restart to update**, and when terminals or agents run, "2 terminals and 1 agent keep running; Aven reconnects to them after the restart."); a failure after an update was found ("Update to Aven 0.4.0 failed", the error in danger, two lines at most, a Settings › Updates link, **Retry**). In-place installs download unseen, so their card first appears at ready. A failed check before any update was found stays in Settings › Updates.
- Later, or Escape anywhere in the card, hides it for that version on this device (`aven.update.later`); a newer version shows it again. The sidebar pill, the palette and Settings › Updates stay the quiet way back.
- Text is a `role="status"` polite live region; the card never takes focus. Links inside it are underlined (a sage word alone reads as plain text on the dark surface).
- Placement: it measures the instant-session button and moves up above it (12px gap) only when they share the corner; in the other corners it stays put. It registers with `useOverlay`.
- Motion: one entrance, 8px rise and fade over `--duration-panel` with `--ease-out`; the progress fill eases over `--duration-control`. Under reduced motion both land at once.

### Settings forms

One pattern for every Settings section (Appearance, Remote access, Updates, Browser, Projects folder, Terminal, Instant sessions, Status bar, Agents, Assistant). The rules live under "Settings form" in `styles.css`; sections use the shared classes and add no sizes of their own.

- **Settings index** (`SettingsView.tsx` `SettingsPage`): every section stays in one scroll, and the page lists them. The page is a size container (`container: settings`, so a wide sidebar counts, not the window). At 720px of page width and more, a 152px column left of the panels, 24px apart, holds the section names as links (`nav` "Settings sections"; 13px muted, 6px 8px padding, 7px radius; hover Surface-hover; the current one foreground 500 on `--selected` with a 2px accent bar on its left edge, `aria-current="location"`); the column is sticky at the top of the scroll area, so it stays beside a long section. Narrower, a "Section" select above the panels does the same, sticky under the phone bar on a Background strip with a bottom rule. Choosing a section scrolls to it (smooth, instant under reduced motion; 16px of the panel's top margin kept, 64px under the phone strip) and moves focus to its panel (`tabIndex=-1`, ring only for keyboard). The current section is the last one whose top has passed 96px below the scroll area's top, or, at the end of the page, the one just chosen if it shows, else the last.

- **Field row** (`.setting`): the label in one column, `--setting-label-w` (184px), then the control, 12px apart; rows 8px apart. The same column holds read-only facts (`.settings .facts`), Appearance's Mode and Accent, the Projects folder machine name and Status bar's usage sources, so labels and values line up down the whole page. Labels are 14px foreground; long labels (a hostname) wrap inside the column. At 720px and below the label sits above the control and controls take the full width.
- **Controls:** every single-line input and select in Settings is `--control-h` (32px) tall, 13px text (12px for mono values such as the font family), 0 8px padding. Widths: selects 240px (Remote access's Interface 360px), text inputs 320px, number fields `.input.narrow` 88px; all capped at 100%.
- **Checkbox rows** (`.setting.setting-check`): a 16px box, then the label 8px after it, starting at the panel's left edge (not in the control column); a checkbox after field rows gets 12px above it.
- **Help text:** `.quiet` (12px muted) directly under the row or group it explains, at most `--help-w`: 36em in Settings, about 72 characters of the help face (`ch` measures a "0", wider than the average letter, so 72ch ran to 90 characters). A section's intro is help text too. Help that explains a choice covers every option of it (Browser: what System browser and Aven browser each do). Code in help (a CLI flag) is `<code>` in the code font, 12px, kept on one line above 720px. Prose values that are not data ("Theme default") stay in the sans face, muted; the code font is for paths, URLs, flags and versions.
- **Section actions** (`.setting-actions`): an action on the section's fields (Terminal's Reset to defaults and Redraw terminals) is a default button with a 14px lucide glyph (RotateCcw, RefreshCw) in a row under the fields, 8px apart, wrapping; one help line under the row says when to use it. Never a link button inside a help sentence.
- **Details fold** (`.setting-details`): technical text the user rarely needs (Chromium's WebGL/GPU string) goes in a native `<details>` "Details" (12px muted summary, 24px tall) under the plain-language line it explains, the text in 12px mono, wrapping anywhere.
- **Per-machine toggles of one setting** (Agents › Permission prompts): a small heading, the explanation once (what it does, the flags), then one checkbox row per connected machine, "Skip permission prompts on <machine>". A row that is on is warning-tinted: the box takes `accent-color: var(--warning)` and the ShieldOff skips-prompts glyph follows the label in `--warning`. The text is never repeated per row.
- **A single URL** is a plain help line ("Open on a paired device: <url in mono>"); a list only when there are several.
- **Destructive actions** (Revoke, Remove, Delete, Clear): the trigger names the verb and sits last in its group. Inside a list row (a paired device, a vault) it is a ghost button at the row's trailing edge; after other buttons (Connect, Import/Export, Sync/Edit) it is a ghost button after them; as a section's only action (Clear all conversations) it is a default button. Where a confirm exists it is inline: a line saying what goes, a `.btn.danger` "Verb object" and a ghost Cancel. Never a modal, with one exception the owner set: **Delete worktree** (`forms.tsx` `DeleteWorktreeDialog`, from the sidebar row's menu and the palette's Remove worktree…) is a Modal, because it starts from a menu with no row of its own to confirm under. Title "Delete worktree <name>?"; a line saying the folder (mono path) and its uncommitted changes are removed and its terminals and agents stop; when dirty, a warning line and "Force (discard uncommitted changes)"; "Also delete branch <branch>"; then `.btn.danger` **Delete worktree** (disabled while dirty without Force) and ghost **Cancel**, focused first; Escape cancels. Revoke on a paired device asks first: a line under the device's row, "Revoke <device>? It must pair again.", **Revoke device** and Cancel; focus moves to Cancel, and Cancel or Escape hands it back to the row's Revoke. Once revoked, the row goes and focus moves to the next device's Revoke, else the previous one's, else the Devices heading (`tabIndex=-1`; its ring fits the word, 3px out).
- **Remote access:** the Interface picker lists Tailscale addresses only ("<address> — <interface> (Tailscale)"); with none, the option reads "No Tailscale address found" and a help line says to install Tailscale. Under the fields, the checkbox "Allow a non-Tailscale address": an opt-in that weakens a safeguard is a checkbox row whose warning (`.warn-text`, 12px, lined up under the label text, at most `--help-w`) shows only while it is on, and the control it widens points at it with `aria-describedby`. Then the other addresses join the picker, each marked "(unencrypted)". While the listener is off Tailscale, the pairing card repeats one warning line under the code.
- **Updates:** Version is the app's own; an unpackaged run shows AVEN_VERSION or the desktop package.json version with " (dev)" ("0.0.0 (dev)"), never Electron's.
- **Paired devices:** a table (name, last seen, address, Revoke) on wide windows; at 720px and below each device is a two-line row (name, then "Last seen …" and "Address …") with Revoke beside it, so Revoke never scrolls out of view.
- **Terminal section:** font family (free text, mono, with a datalist of this OS's faces and the bundled one; empty means native), size and line height, regular and bold weight, Minimum contrast (a select: Off, 4.5:1 WCAG AA as the default, 7:1 WCAG AAA; xterm's `minimumContrastRatio`, which lightens or darkens a cell's text color until it reaches the ratio against its background, half the ratio for SGR dim text, and leaves box-drawing, block and powerline glyphs as drawn, so Claude Code's borders keep their color while its grey hints become readable on every theme), GPU renderer (Auto: WebGL on a hardware GPU; On: also on a software rasterizer; Off: DOM), ligatures; when WebGL is not used, one quiet line says why in plain words ("this system draws WebGL on the CPU…" or "WebGL is not available on this system"), with Chromium's reason in a Details fold under it; the note on line height, contrast and the font; then the section actions **Reset to defaults** and **Redraw terminals** (clears the glyph atlas and repaints every open terminal; also the palette action "Terminal: Redraw") with one help line under them. Then "Ask before closing a running terminal". One Terminal panel holds all of it.

- **Instant sessions:** one field row, "Start folder": the folder in the code font (tildified, `--text-xs`, the full path in the tooltip, "~" for home), then **Change folder…** (a FolderOpen icon button named so; the desktop's folder picker, else the row turns into an inline form: path input, **Use**, ghost **Cancel**, Escape cancels; empty means home) and, only while a folder is set, ghost **Use home**. A help line says where new sessions start. The value is `Settings.instantCwd` (per device, `settings.ts`), which the instant window reads live; the old `aven.instant.cwd` key moves into it once. The instant window has no folder bar.
- **Agents › Agents that start agents** (`orchestration/OrchestrationSettings.tsx`): after the skip-permissions rows, a small heading (13px semibold, 24px above, 4px below) and help text, then per connected machine (a 12px muted machine heading when more than one): the checkbox row "Let agents start worktrees and agents" (off on a remote until the user turns it on; a muted note says so), the field rows "Free memory needed" (`.input.narrow`, step 0.5, then "GB" in muted text) and "Most workers per agent" (empty placeholder "No cap"), and one help line on what they do. Each change saves at once to that machine's daemon.
- **Agents › Aven skill:** a heading and help text, then per machine one row per CLI: a default button with the CLI's brand mark (`KindIcon`), "Install the Aven skill for Claude Code" or, once installed, "Remove the Aven skill from Claude Code", and beside it the files it writes in 12px mono muted ("Installed in" before them when installed). A file Aven did not write disables the button and its reason shows in error text. Nothing is written until the click.

### Machines list
- Machine names and the host name wrap; they are what you scan for, so they are never cut. The state line under a remote (connecting, error) stays one line with an ellipsis, and shows in full on the selected row and on the keyboard-focused row; the row's tooltip carries the SSH target and state, and the Machine panel below repeats the full target and state.

## Do's and Don'ts

### Do:
- **Do** use the tokens in `styles.css` (`--text-*`, `--radius-*`, `--space-*`, colors) for every new rule.
- **Do** pair every status color with a shape and a text label or `aria-label`.
- **Do** keep terminals at full bleed and chrome bands one line tall where possible.
- **Do** add every new color token to `theme/tokens.ts` and every built-in theme; `tokens.test.ts` checks 4.5:1 for text (3:1 for control edges) on background, surface and surface-elevated in every theme and mode.
- **Do** take new icons from lucide-react through `Icon` (16px, 18px nav, 1.75 stroke); draw one only when Lucide has none.

### Don't:
- **Don't** load fonts or assets from the network; bundle them.
- **Don't** use a UI face other than Inter (the brief's choice; Inter replaced IBM Plex Sans), or any font size outside the six-step scale.
- **Don't** mark selection with a bar down one side of a box; use a tint or a full ring.
- **Don't** add shadows to flat, in-flow surfaces, or gradients anywhere.
- **Don't** add marketing copy, onboarding carousels or decorative illustration.
- **Don't** rely on color alone for any state.

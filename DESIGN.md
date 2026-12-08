---
name: Aven
description: A calm, dense workspace for one developer running many coding agents.
colors:
  bg: "#f6f5f2"
  surface: "#ffffff"
  sidebar: "#ecebe6"
  text: "#1d1c1a"
  muted: "#67645d"
  faint: "#a29e95"
  border: "#dcd9d1"
  border-strong: "#c4c0b6"
  accent: "#2c6a59"
  on-accent: "#ffffff"
  ok: "#24734a"
  warn: "#8f5b0d"
  bad: "#b3362e"
  attention: "#a15c00"
  on-attention: "#ffffff"
  attention-bg: "#fbf0db"
  merged: "#6f4fae"
  term-bg: "#fbfaf8"
  dark-bg: "#161615"
  dark-surface: "#1f1f1d"
  dark-sidebar: "#121211"
  dark-text: "#e8e6e1"
  dark-muted: "#a19d94"
  dark-faint: "#5f5c55"
  dark-border: "#2e2d2a"
  dark-accent: "#6cc3a6"
  dark-ok: "#62c48e"
  dark-warn: "#e3ad55"
  dark-bad: "#f07f73"
  dark-attention: "#e8a33d"
  dark-attention-bg: "#2c2416"
  dark-merged: "#b59ce4"
  dark-term-bg: "#141413"
typography:
  page-title:
    fontFamily: "IBM Plex Sans, system-ui, sans-serif"
    fontSize: "20px"
    fontWeight: 600
    lineHeight: 1.25
  title:
    fontFamily: "IBM Plex Sans, system-ui, sans-serif"
    fontSize: "16px"
    fontWeight: 600
    lineHeight: 1.3
  body:
    fontFamily: "IBM Plex Sans, system-ui, sans-serif"
    fontSize: "14px"
    fontWeight: 400
    lineHeight: 1.4
  row:
    fontFamily: "IBM Plex Sans, system-ui, sans-serif"
    fontSize: "13px"
    fontWeight: 400
    lineHeight: 1.35
  control:
    fontFamily: "IBM Plex Sans, system-ui, sans-serif"
    fontSize: "12px"
    fontWeight: 400
    lineHeight: 1.3
  label:
    fontFamily: "IBM Plex Sans, system-ui, sans-serif"
    fontSize: "11px"
    fontWeight: 600
    letterSpacing: "0.06em"
  mono:
    fontFamily: "JetBrains Mono, ui-monospace, Menlo, monospace"
    fontSize: "12px"
    fontWeight: 400
rounded:
  sm: "4px"
  md: "6px"
  lg: "8px"
  xl: "12px"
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
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    padding: "4px 10px"
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    typography: "{typography.control}"
    rounded: "{rounded.md}"
    padding: "4px 10px"
  button-ghost:
    backgroundColor: "transparent"
    textColor: "{colors.muted}"
    rounded: "{rounded.md}"
    padding: "4px 10px"
  input:
    backgroundColor: "{colors.surface}"
    textColor: "{colors.text}"
    rounded: "{rounded.md}"
    padding: "5px 8px"
  panel:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.lg}"
    padding: "16px 20px"
  nav-row:
    backgroundColor: "transparent"
    textColor: "{colors.text}"
    typography: "{typography.row}"
    rounded: "{rounded.md}"
    padding: "4px 8px"
    height: "26px"
  nav-row-active:
    backgroundColor: "{colors.surface}"
  tag:
    textColor: "{colors.muted}"
    rounded: "{rounded.pill}"
    padding: "1px 7px"
  badge-attention:
    backgroundColor: "{colors.attention}"
    textColor: "{colors.on-attention}"
    rounded: "{rounded.pill}"
    padding: "0 6px"
  menu:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.lg}"
    padding: "4px"
  modal:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.xl}"
---

# Design System: Aven

## Overview

**Creative North Star: "The Quiet Control Room"**

Aven is the room the developer glances into between other work: many agents on many machines, and the one question that matters is "who needs me?". The interface stays still and low-contrast until something changes, then that thing (an agent waiting for input, a failed check, a dropped machine) is the only colored, shaped mark on screen. Terminals are the content; everything else is a thin frame around them.

Density is a feature. Rows are 24 to 28px, type runs 11 to 20px, panels are bordered flat surfaces with no decoration. Warm paper neutrals in light mode and warm charcoal in dark mode keep long sessions comfortable; a single deep teal is the only brand color and it marks selection, primary actions and live work.

The source of truth is `packages/ui/src/styles.css` (tokens at the top) plus the per-feature files `instant/instant.css`, `knowledge/knowledge.css`, `profiles/profiles.css` and `access/access.css`, which use the same tokens.

**Key Characteristics:**
- One sans family (IBM Plex Sans) for every UI role, one monospace (JetBrains Mono) for terminals, paths, branches, ports and code. Both bundled.
- Color only for state and the single accent; neutrals everywhere else.
- Every state mark has its own shape, so status reads without color.
- Flat surfaces, 1px borders; shadows only on things that float (menus, the instant-session window, dialogs).
- Keyboard-reachable with a visible focus ring on every control.

## Colors

Warm neutrals with one deep teal accent and a small, fixed state vocabulary. Light and dark each have their own values (frontmatter keys prefixed `dark-`), switched by `prefers-color-scheme`.

### Primary
- **Workshop Teal** (`#2c6a59` light, `#6cc3a6` dark): primary buttons, the active tab's top edge, selected rows (as a 10 to 12% tint, `--selected`), focus rings, links, the working-agent mark, the instant-session button. Text on it uses `--on-accent`.

### State
- **Needs-you Amber** (`--attention`, `#a15c00` / `#e8a33d`): agents waiting for input, their dashboard group, the waiting count badge. Background tint `--attention-bg` for rows that need the user.
- **Pass Green** (`--ok`, `#24734a` / `#62c48e`): connected machines, idle agents, passing checks, open PRs.
- **Pending Ochre** (`--warn`, `#8f5b0d` / `#e3ad55`): connecting machines, pending checks, uncommitted changes, waiting forwards.
- **Fault Red** (`--bad`, `#b3362e` / `#f07f73`): errors, failed checks, closed PRs, destructive buttons (text `--on-bad`).
- **Merge Violet** (`--merged`, `#6f4fae` / `#b59ce4`): merged PRs only.

### Neutral
- **Paper** `--bg` (`#f6f5f2` / `#161615`): the main area behind panels and terminals' chrome.
- **Sheet** `--surface` (`#ffffff` / `#1f1f1d`): panels, menus, inputs, the active sidebar row.
- **Shelf** `--sidebar` (`#ecebe6` / `#121211`): sidebar, tab strips, exit bars; one step away from Paper.
- **Ink** `--text` (`#1d1c1a` / `#e8e6e1`), **Pencil** `--muted` (`#67645d` / `#a19d94`): primary and secondary text.
- **Faint** `--faint` (`#a29e95` / `#5f5c55`): placeholders, hollow marks, never body text.
- **Rule** `--border` (`#dcd9d1` / `#2e2d2a`) and `--border-strong` for hovered controls and scrollbars.
- **Terminal** `--term-bg` (`#fbfaf8` / `#141413`): xterm background; the theme passes `--term-fg`, `--term-cursor`, `--term-selection` to xterm.

### Contrast

Measured (WCAG 2.1 relative luminance):

| Token | Light on bg / surface / sidebar | Dark on bg / surface / sidebar |
|---|---|---|
| text | 15.6 / 17.0 / 14.3 | 14.5 / 13.2 / 15.0 |
| muted | 5.4 / 5.9 / 4.9 | 6.7 / 6.1 / 6.9 |
| accent | 5.8 / 6.3 / 5.3 | 8.6 / 7.9 / 8.9 |
| ok | 5.3 / 5.8 / 4.9 | 8.5 / 7.7 / 8.8 |
| warn | 5.3 / 5.7 / 4.8 | 9.0 / 8.2 / 9.3 |
| attention | 4.8 / 5.2 / 4.4 (labels on bg only) | 8.4 / 7.7 / 8.7 |
| bad | 5.5 / 6.0 / 5.1 | 6.9 / 6.3 / 7.1 |
| merged | 5.7 / 6.2 / 5.2 | 7.6 / 7.0 / 7.9 |

On-fills: white on accent 6.3, white on attention 5.2 (light); `#10201a` on accent 8.0, `#1a1408` on attention 8.5 (dark).

### Named Rules
**The State-Only Color Rule.** Hue appears only for the accent and the six state colors above. Decoration, section headers and icons stay neutral.

**The Faint Is Not Text Rule.** `--faint` never carries words a user must read; it fails AA by design.

## Typography

**UI Font:** IBM Plex Sans (variable, 100 to 700), fallback `system-ui, -apple-system, "Segoe UI", "Noto Sans", sans-serif`.
**Mono Font:** JetBrains Mono (variable, 100 to 800), fallback `ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, monospace`. The terminal stack (`packages/ui/src/fonts.ts`) adds symbol and emoji fallbacks after it.

Both are SIL OFL 1.1, bundled as woff2 in `packages/ui/src/fonts/` (Latin, Latin Extended, Vietnamese; Plex also Latin italic for markdown). No network font loading: the app renders the same offline.

**Character:** Plex is engineered and slightly condensed with distinct `Il1` and open apertures, so it stays legible at 11 to 13px in dense rows; it was drawn as a companion to a monospace, so it sits well next to JetBrains Mono paths and branch names.

### Hierarchy
- **Page title** (600, 20px): the main header of host, agents, settings, profiles, knowledge.
- **Title** (600, 16px): dialog titles, profile and knowledge panel titles.
- **Panel title** (600, 14px, text color, sentence case): the heading of each `.panel`.
- **Body** (400, 14px, 1.4): default text; prose blocks keep under 75ch.
- **Row** (400, 13px): sidebar rows, dashboard rows, file rows, menus.
- **Control / meta** (400, 12px): buttons, tabs, tags, quiet notes, timestamps.
- **Group label** (600, 11px, uppercase, +0.06em, muted): sidebar groups and table column heads only.
- **Mono** (12px; 13px in fact lists): paths, branches, ports, SHAs, commands. Terminals use 13px.

Scale tokens: `--text-2xs` 11 · `--text-xs` 12 · `--text-sm` 13 · `--text-md` 14 · `--text-lg` 16 · `--text-xl` 20. Weights: 400, 500, 600.

### Named Rules
**The Six Steps Rule.** No font size outside the six tokens (the pairing code, 24px, is the one display exception).

**The Mono Means Data Rule.** Monospace is for things the user might type or copy: paths, branches, ports, commands. Not for decoration.

**The Tabular Numbers Rule.** Columns of numbers, ages and sizes use `font-variant-numeric: tabular-nums`.

## Layout

- **Shell:** a 260px sidebar and a fluid main area. Worktree and Files views are flush (no padding) so terminals reach the edges; other views pad 28px 32px with content capped at 720 to 960px.
- **Spacing scale:** 2, 4, 6, 8, 12, 16, 24, 32px (`--space-1` to `--space-8`). Rows use 4 to 6px vertical padding; panels 16px 20px; gaps between panels 16px.
- **Worktree view, top to bottom:** header (title, actions, path), ports strip, PR panel, tab strip, terminals. Each chrome band is one border away from the next; the terminal takes all remaining height.
- **Instant sessions:** a fixed 46px button bottom right (20px inset) and a floating, resizable window above content; on narrow screens a bottom sheet. Bars along the bottom edge (exit bar) keep 84px right padding so the button never covers their controls.
- **Narrow (<= 720px):** the sidebar becomes a drawer (slides from the left over a scrim, Escape closes) behind a 44px top bar that shows the current place and the waiting count. Rows and buttons grow to 36px touch targets; multi-column grids collapse to one column; the agents dashboard stacks kind/age, place, detail.
- macOS desktop sets `data-titlebar="inset"` on `<html>`, which adds 40px above the sidebar for the traffic lights; other shells do not pay for it.

## Elevation & Depth

Flat by default: depth comes from the three neutral layers (Shelf, Paper, Sheet) and 1px rules. Shadows appear only on things that float above content.

### Shadow Vocabulary
- **Pop** (`--shadow-pop`: `0 8px 24px rgba(0,0,0,.14), 0 1px 3px rgba(0,0,0,.06)`): menus, toasts.
- **Float** (`--shadow-float`: `0 18px 48px rgba(0,0,0,.22), 0 2px 6px rgba(0,0,0,.08)`): the instant-session window, the narrow-screen drawer, dialogs.
- Dark mode deepens both and adds a 1px light ring so edges stay visible on charcoal.

### Named Rules
**The Float-Only Shadow Rule.** If it does not overlap other content, it has no shadow.

## Shapes

Small, consistent radii: 4px (`sm`: chips, badges in rows, breadcrumbs), 6px (`md`: buttons, inputs, rows), 8px (`lg`: panels, menus, lists), 12px (`xl`: dialogs, the instant window, the instant button), pill for tags and count badges. Borders are 1px `--border`; selected items get a full 1px ring or tint, never a bar down one side.

## Components

### Buttons
- **Shape:** 6px radius, 4px 10px padding, 12px text.
- **Default:** Sheet background, 1px Rule border; hover strengthens the border.
- **Primary:** Teal fill, `--on-accent` text, 500 weight; hover darkens 12%.
- **Ghost:** transparent, muted text; hover shows text color and a border. Used for header actions (Files, Browser, Remove).
- **Danger:** Fault Red fill, `--on-bad` text, only after a confirm step.
- **Icon button:** 22px square (32px on narrow), transparent, muted; hover tints.
- **Focus:** every control shows a 2px teal ring (`:focus-visible`).

### Agent status
The core vocabulary of the product. Shape, color and a text label (dashboard group heading, tab label, or tooltip plus `aria-label` in the sidebar) always travel together.

| State | Shape | Color |
|---|---|---|
| starting | dashed ring | muted |
| working | filled circle, slow pulse (off with reduced motion) | accent |
| needs input | diamond with halo | attention |
| idle | ring | ok |
| done | check mark | muted |
| error | cross | bad |

Machine marks follow the same grammar: connected filled circle, connecting ring, disconnected square, unknown muted ring. PR check dots: passed filled circle, pending ring, failed square.

### Navigation (sidebar)
- Group labels in small caps; rows 26px, 13px text, 16px line icons (authored SVG in `icons.tsx`, 1.4px stroke, never Unicode glyphs).
- Hover: `--hover` tint. Active: Sheet background with a 1px ring. Disabled: 45% opacity.
- Worktrees show branch (mono), PR badge, `M` for uncommitted changes and one status mark per agent.

### Tabs
- Shelf strip, 32px; tabs separated by 1px rules; the active tab takes the terminal background and a 2px teal top edge. Exited sessions strike through their label.

### Panels and tables
- Sheet background, 1px border, 8px radius, 16px 20px padding, sentence-case 14px title.
- Tables: 6px row padding, top rule between rows, column heads as group labels, numbers tabular.

### Inputs
- Sheet background, 1px border, 6px radius, 5px 8px padding; focus ring as above; placeholder in `--faint`.

### Menus and dialogs
- Menus: Sheet, 8px radius, 4px padding, Pop shadow; items 6px 8px. Dialogs: 12px radius, Float shadow, scrim behind.

### Instant-session window
- Floating Sheet with a Shelf title bar holding tabs and window controls; Float shadow; on narrow screens a full-width bottom sheet with a drag handle.

## Do's and Don'ts

### Do:
- **Do** use the tokens in `styles.css` (`--text-*`, `--radius-*`, `--space-*`, colors) for every new rule.
- **Do** pair every status color with a shape and a text label or `aria-label`.
- **Do** keep terminals at full bleed and chrome bands one line tall where possible.
- **Do** check new colors for 4.5:1 against bg, surface and sidebar in both themes.
- **Do** draw new icons in `icons.tsx` on the 16px grid with a 1.4px stroke.

### Don't:
- **Don't** load fonts or assets from the network; bundle them.
- **Don't** use Inter, or any font size outside the six-step scale.
- **Don't** mark selection with a bar down one side of a box; use a tint or a full ring.
- **Don't** add shadows to flat, in-flow surfaces, or gradients anywhere.
- **Don't** add marketing copy, onboarding carousels or decorative illustration.
- **Don't** rely on color alone for any state.

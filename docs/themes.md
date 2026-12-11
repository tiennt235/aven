# Themes

Aven ships six themes and reads more from theme files. Pick one in **Settings › Appearance**:
the theme, the mode (System, Light, Dark) and an optional accent color. The choice applies at
once, terminals and the editor included.

| Theme | Modes | Character |
|---|---|---|
| Aven Green | light, dark | the default: green accent, neutral grays |
| Graphite | light, dark | ink and chalk, no hue |
| Clay | light, dark | warm neutrals, terracotta accent |
| Harbor | light, dark | navy and blue |
| High contrast | light, dark | 7:1 text, strong borders |
| Paper | light | white paper, teal accent |

Every built-in theme passes WCAG AA: text 4.5:1 on the background, surface and elevated
surface; control borders and status colors 3:1 (`packages/ui/src/tokens.test.ts`).

## Where themes live

Per device. The choice and your own themes stay on the device you set them on; the daemon
and remote machines have none of it.

- **Desktop:** a folder in the app's data directory, `<userData>/themes` (for example
  `~/Library/Application Support/Aven/themes` on macOS, `~/.config/Aven/themes` on Linux).
  Settings › Appearance shows the path and has **Open folder**. The app watches the folder:
  a file written there shows up in the picker within a second, and edits to the theme in use
  apply live.
- **Web:** the browser's local storage. Import and Export move files in and out.

## The file

One JSON file per theme, `<name>.json`. The schema is
[`packages/ui/src/theme/theme.schema.json`](../packages/ui/src/theme/theme.schema.json); add
`"$schema"` pointing at it for completion in an editor.

```json
{
  "name": "Dusk",
  "mode": "dark",
  "extends": "Aven Green",
  "description": "Aven Green with a violet accent",
  "dark": {
    "background": "#14121a",
    "aven-accent": "#b48cff",
    "on-accent": "#14121a",
    "ansi": { "magenta": "#c49bff" }
  }
}
```

- `name` (required, up to 60 characters) names it in the picker. It cannot be a built-in
  theme's name.
- `mode`: `light`, `dark` or `both`. The file has a `light` and/or `dark` object to match.
- `extends` (optional): a theme name or id. Tokens you leave out come from that theme's matching
  scheme. Without it every token is required.
- Each scheme object holds the semantic tokens below as `#rrggbb` (`term-selection` may be
  `#rrggbbaa` or `rgba()`), and `ansi`: the 16 terminal colors (`black` … `white`,
  `brightBlack` … `brightWhite`). Missing ANSI colors come from the base theme, or from the
  built-in set for the scheme.

Terminal colors in a dark scheme: make `term-bg` a step above your `surface` (between it and
`surface-elevated`, in the same hue) rather than darker than the page, `term-fg` near-white
(`#e0e0e0` or brighter), ANSI `white` near-white and `brightWhite` `#ffffff`. Many CLIs draw body
text in ANSI white, and xterm draws bold text of the first eight colors in their bright form; a
grey `white` reads dim on 1x monitors, where macOS has no subpixel antialiasing. The built-in
dark schemes follow this (Aven Green: `term-bg` `#1c221e`, `white` `#e4eae2`).

Unknown keys and invalid colors are refused with the path of each problem
(`dark.warning: "orange" is not a #rrggbb color`). A file that loads but misses AA contrast
still applies; Appearance lists the pairs that fall short.

| Token | Used for |
|---|---|
| `background` | the page behind panels |
| `surface` | shelves: sidebar, tab strips, bars |
| `surface-elevated` | panels, menus, inputs, the active row |
| `surface-hover` | hover fill of rows and icon buttons |
| `foreground` | primary text |
| `muted-foreground` | secondary text |
| `subtle-foreground` | placeholders, tertiary text |
| `border` | dividers and panel edges |
| `border-strong` | hovered panels, scrollbars |
| `control-border` | edges of inputs and selects |
| `aven-accent` | primary buttons, selection, focus, links |
| `aven-accent-hover` | hover of primary buttons |
| `on-accent` | text on the accent |
| `success` | running agents, connected machines, passing checks |
| `warning` | agents that need you, pending checks |
| `danger` | errors, failed checks, destructive buttons |
| `on-danger` | text on danger |
| `info` | completed agents |
| `on-attention` | text on the warning fill |
| `attention-bg` | tint of rows that need you |
| `merged` | merged pull requests |
| `term-bg`, `term-fg`, `term-cursor`, `term-selection` | the terminal |

The accent override in Appearance replaces `aven-accent` and derives its hover and the text on
it; if the color is too light or dark to read as a link, Aven moves it toward the foreground
until it reaches 4.5:1 and says so.

## Agents can write themes

Any agent can make a theme: write a file of this format into the themes folder and it
appears in the picker. Ask Claude Code or Codex in a worktree terminal, for example
"write an Aven theme like Solarized Dark to ~/.config/Aven/themes/solarized.json".

Aven, the built-in assistant, has three theme tools ([assistant spec](specs/assistant.md)):
`get_theme` reads the current theme and the token list, `apply_theme` proposes switching
themes, and `create_theme` proposes a new file. Both proposals are cards with a preview
swatch and the JSON; Run saves and applies on the device you clicked it on, Dismiss leaves
everything as it was.

## Why the theme logic is in the UI

Themes are a property of the screen, not of a machine. One daemon serves several windows and
devices (a laptop, a phone through the web client) that each want their own look, and a
remote machine has no screen at all. Keeping themes in the UI package means:

- one implementation for desktop and web, with the storage behind a small host interface
  (a watched folder through the preload bridge on desktop, local storage on the web);
- no new daemon calls or stored state, and nothing to sync or migrate on the machines;
- the first paint uses the cached theme before the daemon connects.

The daemon's part is the assistant tools: the client sends its theme with each message, and
theme actions carry the proposed change to the card. The window that runs the card applies it.

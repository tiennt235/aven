# Aven brand files

The mark is the owner's logo. Nothing here is drawn by hand except
`aven-mark.svg`; everything else is generated from it.

| File | What it is |
|---|---|
| `aven-logo.png` | The owner's logo, 2048x2048 RGB, the mark centred on a `#081b15` field. The original; never edited. |
| `aven-mark.svg` | Vector reconstruction of the mark, transparent background, viewBox `-475 -475 950 950` (the mark spans ±470). Two dark ribbons under two light ones, each pair 180° apart, drawn in a frame turned 45°. The source for every icon below. |
| `aven-mark-on-light.svg` | The same drawing in the on-light tone (deeper greens) for light backgrounds. Generated. |
| `aven-telegram-512.png` | The bot's profile photo (docs/telegram.md): the mark on the field inside Telegram's circle crop. Generated. |
| `aven-social-1280x640.png` | GitHub's social preview (repo Settings › Social preview, uploaded by hand: GitHub has no API for it): the mark centred on the field, no text. Generated. |

Generated elsewhere by the same script:

| File | Used by |
|---|---|
| `packages/ui/src/brand/markSvg.ts` | `AvenMark` (sidebar, rail, Settings › About, the web pairing screen), both tones |
| `apps/desktop/build/icon.icns` | macOS app (PNG entries 16 to 1024; Big Sur grid: 824 rounded square in 1024, soft shadow) |
| `apps/desktop/build/icon-macos-1024.png` | The icns master at 1024, for review |
| `apps/desktop/build/icon.ico` | Windows app and installer (16, 24, 32, 48, 64, 128 as 32-bit BMP; 256 as PNG) |
| `apps/desktop/build/icons/NxN.png` | Linux (16 to 512), installed into hicolor by electron-builder |
| `apps/desktop/resources/icon.png` | The window icon on Linux and Windows (`BrowserWindow` `icon`) |
| `apps/web/public/favicon.svg` | Browser tab; swaps to the on-light tone under `prefers-color-scheme: light` |
| `apps/web/public/favicon.ico`, `favicon-32.png` | Tab fallback (16, 32, 48) |
| `apps/web/public/icon-192.png`, `icon-512.png` | PWA "any" icons (rounded tile) |
| `apps/web/public/icon-maskable-512.png` | PWA maskable (full-bleed field, mark in the 80% safe circle) |
| `apps/web/public/apple-touch-icon.png` | iOS home screen, 180 (full bleed; iOS rounds it) |

## Regenerate

```sh
pnpm --filter @aven/web icons   # apps/web/scripts/icons.mjs, renders with @resvg/resvg-js
```

Run it after any change to `aven-mark.svg` and commit every output; builds use
the committed files. `packages/ui/src/brand/avenMark.test.tsx` fails when
`markSvg.ts` no longer matches the SVG's colours.

## How faithful the vector is

Checked against the PNG at 512 and 32 px (resvg renders of both, cropped to
the mark): mean absolute difference about 5.7 of 255 per channel at 512 px,
mostly along anti-aliased edges and in the soft fold shading. Shapes, the
ribbon order and the four-way overlaps match; the folds are flat gradients
and white overlays where the original has finer shading. So icons of 128px
and up are drawn from the owner's bitmap itself (cropped to the mark's box:
it spans 553..1494 of the 2048px file), and only smaller icons, the favicon
SVG and the in-app mark use the vector, where its crisp edges matter more
than the fold shading. The tiles' field is the bitmap's own `#081b15`, so the
crop's edge never shows; the macOS shadow filter runs in sRGB for the same
reason (in linearRGB it lifted the field to `#0d1c16`).

Rules for using the mark (sizes, clear space, tones, don'ts): DESIGN.md › Brand.

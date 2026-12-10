# Dependency patches

pnpm applies these at install (`patchedDependencies` in `pnpm-workspace.yaml`). An install
fails if a patch no longer applies, and `packages/ui/src/webglPatch.test.ts` fails if the
installed build is not the patched one.

## @xterm/addon-webgl@0.20.0-beta.333

The same three fixes Orca ships in its own patch of this beta. Only `lib/addon-webgl.mjs` is
patched: the ES module build is what Vite bundles for the desktop renderer, the web client
and the tests. The CommonJS build (`lib/addon-webgl.js`) is untouched and unused. The bundle
is minified onto lines of 200,000+ characters, so the patch touches only short lines: a block
of helpers after the license header that wraps the texture atlas class (`e0`) once the module
has run, and one line in the glyph fragment shader. That keeps it at about 5 KB.

1. **The glyph canvas stays in the document.** The atlas rasterises each glyph on a 2D canvas
   and caches it. The idle warm-up (ASCII 33 to 126 in the default colors: most of the text on
   screen) draws on that canvas before it is in the document, and a canvas left in a closed
   terminal's element is detached too. Chromium resolves a detached canvas's font without the
   page's computed style (`-webkit-font-smoothing` on macOS among it), so those glyphs came out
   heavier and stayed cached. Now the canvas is always attached, invisible: in the last
   connected terminal element, else in a 0x0 hidden host at the end of `<body>`. Measured in
   the harness: 93 glyph draws on a detached canvas per page before, 0 after.
2. **A font the canvas rejects is caught.** `ctx.font = "<string it cannot parse>"` is ignored
   and the previous font stays, so glyphs came out at the last weight and size drawn. The atlas
   canvas's font setter now checks that the assignment took, else retries with each family
   quoted, then with plain `monospace`. Results are cached per string. (Orca only records the
   mismatch; this corrects it.)
3. **Out-of-range texture page.** A glyph whose texture page index matches no sampler left the
   fragment shader's `outColor` unwritten (undefined in GLSL ES: garbage on some GPUs). It now
   starts transparent.

The custom-glyph rasteriser's `OffscreenCanvas` draws only box and shade patterns (pixel fills,
no text), so it is left alone.

### Upgrading the addon

Drop the patch and check upstream for the three fixes (the warm-up's `domContainer`, the font
assignment, the shader's else branch). If any is still missing, redo it with
`pnpm patch @xterm/addon-webgl@<version>`, find the minified atlas class name again
(`=class ...{constructor(e,t,r,s){this._document=e;`) and update `webglPatch.test.ts`.

import { gzipSync } from "node:zlib";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * Writes a .gz next to each compressible asset, which avend sends to browsers that take gzip
 * (daemon/internal/access/static.go). No .br: browsers offer it on HTTPS only, and avend speaks HTTP.
 * Only assets/, whose names carry a content hash, so a copy never goes stale.
 */
function precompress(): Plugin {
  return {
    name: "aven-precompress",
    apply: "build",
    enforce: "post",
    generateBundle: {
      order: "post",
      handler(_, bundle) {
        for (const [fileName, f] of Object.entries(bundle)) {
          if (!/^assets\/.*\.(js|mjs|css|json|svg|wasm|ttf)$/.test(fileName)) continue;
          const source = Buffer.from(f.type === "chunk" ? f.code : f.source);
          if (source.length < 1024) continue;
          this.emitFile({ type: "asset", fileName: `${fileName}.gz`, source: gzipSync(source, { level: 9 }) });
        }
      },
    },
  };
}

// The host daemon serves dist/ (avend --web-dir, or found next to
// daemon/bin in a source checkout). Paths are absolute so client-side
// routes such as /pair load the same assets.
export default defineConfig({
  base: "/",
  plugins: [react(), precompress()],
  // Every release is a new download over the VPN, on a phone at times at 50 kbit/s: views the first screen
  // does not need load on their own (lazyView, lazy in packages/ui), and the rest is one bundle.
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 2000 },
});

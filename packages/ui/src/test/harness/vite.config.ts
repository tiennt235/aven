import react from "@vitejs/plugin-react";
import { readdirSync } from "node:fs";
import { resolve } from "node:path";
import { defineConfig } from "vite";

/**
 * AVEN_WEBGL_UNPATCHED=1: bundle the upstream @xterm/addon-webgl build instead of the patched
 * one (patches/), for before/after render comparisons. Needs the unpatched copy in the pnpm store.
 */
function unpatchedWebgl(): Record<string, string> {
  if (!process.env.AVEN_WEBGL_UNPATCHED) return {};
  const store = resolve(import.meta.dirname, "../../../../../node_modules/.pnpm");
  const dir = readdirSync(store).find((d) => d.startsWith("@xterm+addon-webgl@") && !d.includes("patch_hash"));
  if (!dir) throw new Error("no unpatched @xterm/addon-webgl in the pnpm store");
  return { "@xterm/addon-webgl": resolve(store, dir, "node_modules/@xterm/addon-webgl/lib/addon-webgl.mjs") };
}

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  resolve: { alias: unpatchedWebgl() },
  build: {
    target: "es2023",
    // terminal.html: two terminal tabs and a TUI feed, for render checks; vscode.html: plain
    // xterm.js configured like VS Code's terminal, for comparison.
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "index.html"),
        terminal: resolve(import.meta.dirname, "terminal.html"),
        vscode: resolve(import.meta.dirname, "vscode.html"),
      },
    },
  },
  server: { port: 5199, strictPort: true },
});

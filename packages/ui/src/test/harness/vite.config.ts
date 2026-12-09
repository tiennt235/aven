import react from "@vitejs/plugin-react";
import { resolve } from "node:path";
import { defineConfig } from "vite";

export default defineConfig({
  root: import.meta.dirname,
  plugins: [react()],
  build: {
    target: "es2023",
    // terminal.html: two terminal tabs and a TUI feed, for render checks.
    rollupOptions: { input: { index: resolve(import.meta.dirname, "index.html"), terminal: resolve(import.meta.dirname, "terminal.html") } },
  },
  server: { port: 5199, strictPort: true },
});

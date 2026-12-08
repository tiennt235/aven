import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

// The host daemon serves dist/ (avend --web-dir, or found next to
// daemon/bin in a source checkout). Paths are absolute so client-side
// routes such as /pair load the same assets.
export default defineConfig({
  base: "/",
  plugins: [react()],
  // One bundle is fine: it loads once over the VPN, then is cached.
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 2000 },
});

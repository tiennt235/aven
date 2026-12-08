import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "jsdom",
    setupFiles: ["./src/test/setup.ts"],
    include: ["src/**/*.test.{ts,tsx}"],
    css: false,
    // Above the 5 s async-query timeout (test/setup.ts), so a failed query reports itself.
    testTimeout: 20_000,
  },
});

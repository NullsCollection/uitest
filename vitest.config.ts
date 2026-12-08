import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    testTimeout: 90_000,
    hookTimeout: 30_000,
    // App tests bind real ports; keep files from running in parallel.
    fileParallelism: false,
  },
});

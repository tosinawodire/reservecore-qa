import { defineConfig } from "vitest/config";

// Keep the suite simple: run test files one at a time in a single worker.
// The concurrency tests use a deterministic barrier, so they do not need
// parallel test files, and a single worker makes the output easier to read.
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    fileParallelism: false,
    pool: "forks",
  },
});

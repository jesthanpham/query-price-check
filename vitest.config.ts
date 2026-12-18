import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text"],
      // A floor, set a little below the coverage measured when this was added
      // (statements 96.1, branches 93.3, functions 94.0, lines 96.7).
      thresholds: { statements: 95, branches: 92, functions: 92, lines: 95 },
    },
  },
});

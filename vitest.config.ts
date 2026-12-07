import { configDefaults, defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    alias: {
      sqlite: "node:sqlite",
    },
  },
  test: {
    environment: "node",
    exclude: [...configDefaults.exclude, "dist/**"],
    setupFiles: ["./tests/setup.ts"],
  },
});

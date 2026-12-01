import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    setupFiles: ["test/setup.ts"],
    globals: true,
    env: { ARGENT_HOME_DIR: "" },
  },
});

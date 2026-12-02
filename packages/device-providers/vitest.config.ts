import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globals: true,
    env: { ARGENT_HOME_DIR: "" },
    include: ["test/**/*.test.ts"],
  },
});

import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globals: true,
    env: { ARGENT_UDID: "", ARGENT_HOME_DIR: "", ARGENT_AUTO_SCREENSHOT_DELAY_MS: "" },
  },
});

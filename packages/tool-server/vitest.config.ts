import { defineConfig } from "vitest/config";
import path from "path";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    globals: true,
    // Suite-wide guards; each setup file documents why it exists. The device
    // provider guard sets an ARGENT_* variable of its own, so it has to follow
    // the sweep that clears them. block-real-simctl puts PATH back in its
    // afterAll, so it has to precede assert-env-restored: unwinding after the
    // check keeps a PATH another file leaked from being restored unseen.
    setupFiles: [
      "test/setup/clear-argent-env.ts",
      "test/setup/stub-status-bar.ts",
      "test/setup/stub-xcode-first-launch.ts",
      "test/setup/block-real-simctl.ts",
      "test/setup/stub-simulator-processes.ts",
      "test/setup/stub-emulator-log.ts",
      "test/setup/stub-argent-cloud-bin.ts",
      "test/setup/ignore-device-providers.ts",
      "test/setup/assert-env-restored.ts",
    ],
  },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "src"),
    },
  },
});

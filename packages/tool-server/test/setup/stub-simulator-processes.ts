import { vi } from "vitest";

// The simulator watcher runs `pgrep -x launchd_sim` before an interval poll while
// it tracks no simulator, and skips the poll when none runs. On a test host the
// answer depends on what the host has booted, so a test that scripts a booted
// simulator through a simctl mock would see its poll skipped on a host with
// none (CI). Pin the answer to "a simulator runs", which keeps every poll.
//
// test/simulator-watcher-idle-gates.test.ts mocks the module with its own answer
// and tests the real probe through `vi.importActual`.
vi.mock("../../src/utils/simulator-processes", () => ({
  anySimulatorProcessRunning: async () => true,
}));

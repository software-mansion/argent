import { vi } from "vitest";

// `boot-device` keeps the output of each emulator in the Argent home. Tests
// that spawn a fake emulator would leave logs in the home of the developer.
//
// test/emulator-log.test.ts tests the real module and opts back in with
// vi.unmock.
vi.mock("../../src/utils/emulator-log", () => ({
  emulatorLogPath: (avdName: string) => `/argent-home/android/logs/${avdName}.log`,
  openEmulatorLog: () => null,
  readEmulatorProblems: () => [],
}));

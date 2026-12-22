import { describe, it, expect, vi, beforeEach } from "vitest";

// Regression cover for the "adb-connected VVD" bug: once a 2nd adb transport is
// added (`adb connect 127.0.0.1:<port+1>`), `vega device list` switches to adb-form
// rows. The process table (ps) stays authoritative, so isVvdRunning() must read it.
// listVegaDevices() probes `emulator-<port>` itself (vega-device-list-dedup.test.ts).
const listRunningVvdConsolePorts = vi.fn();
vi.mock("../src/utils/vega-process", () => ({
  listRunningVvdConsolePorts: (...a: unknown[]) => listRunningVvdConsolePorts(...a),
}));

vi.mock("../src/utils/vega-cli", () => ({
  runVega: vi.fn(),
}));

import { isVvdRunning } from "../src/utils/vega-vvd";

beforeEach(() => {
  listRunningVvdConsolePorts.mockReset();
});

describe("isVvdRunning() uses the process table, not `vega device list`", () => {
  it("true when a VVD process is running (survives the adb-form list)", async () => {
    listRunningVvdConsolePorts.mockResolvedValue(new Set([5554]));
    expect(await isVvdRunning()).toBe(true);
  });
  it("false when no VVD process is running", async () => {
    listRunningVvdConsolePorts.mockResolvedValue(new Set());
    expect(await isVvdRunning()).toBe(false);
  });
});

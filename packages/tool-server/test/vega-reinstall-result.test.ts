import { describe, it, expect, vi, beforeEach } from "vitest";

// The handler pushes the .vpkg, then runs one shell script whose output is
// `vpm install`'s; mock the shell so we can feed crafted install output and assert
// success/failure detection deterministically.
const vegaShell = vi.fn();
vi.mock("../src/utils/vega-bridge", () => ({
  vegaPush: async () => {},
  vegaShell: (...a: unknown[]) => vegaShell(...a),
}));
vi.mock("../src/utils/vega-vvd", () => ({ discoverVegaConsolePort: async () => 5554 }));
// The .vpkg path is fake; appPath validation has its own tests.
vi.mock("../src/tools/reinstall-app/validate-app", () => ({ assertVpkg: async () => {} }));

import type { DeviceInfo } from "@argent/registry";
import { vegaImpl } from "../src/tools/reinstall-app/platforms/vega";
import type { ReinstallAppParams, ReinstallAppServices } from "../src/tools/reinstall-app/types";

const SERVICES: ReinstallAppServices = {};
const PARAMS: ReinstallAppParams = {
  udid: "amazon-1",
  bundleId: "com.example.app.main",
  appPath: "/tmp/app.vpkg",
};
// The handler ignores device/options; a stub satisfies the (services, params, device) arity.
const DEVICE = { platform: "vega", kind: "vvd", udid: "amazon-1" } as unknown as DeviceInfo;

// The script ends with the exit status of `vpm install`.
let installOutput = "";
function mockInstallOutput(stdout: string, rc = 0): void {
  installOutput = `${stdout}argent-rc=${rc}\n`;
}

beforeEach(() => {
  vegaShell.mockReset();
  vegaShell.mockImplementation(async () => installOutput);
});

describe("vega reinstall — vpm install result detection", () => {
  it("rejects multi-phase output where a later phase fails after an earlier ...success", async () => {
    // The exact shape from the review: an early phase succeeds, a later one fails.
    mockInstallOutput("Installing 'app' ...success\nActivating 'app' ...failed\n");
    await expect(vegaImpl.handler(SERVICES, PARAMS, DEVICE)).rejects.toThrow(/vpm install failed/i);
  });

  it("accepts a clean single-phase success", async () => {
    mockInstallOutput("Installing 'app' ...success\n");
    await expect(vegaImpl.handler(SERVICES, PARAMS, DEVICE)).resolves.toMatchObject({
      reinstalled: true,
    });
  });

  it("rejects a non-zero install status even after a success line", async () => {
    mockInstallOutput("Installing 'app' ...success\n", 1);
    await expect(vegaImpl.handler(SERVICES, PARAMS, DEVICE)).rejects.toThrow(/vpm install failed/i);
  });

  it("rejects when no phase reports success", async () => {
    mockInstallOutput("Installing 'app' ...failed\n");
    await expect(vegaImpl.handler(SERVICES, PARAMS, DEVICE)).rejects.toThrow(/vpm install failed/i);
  });
});

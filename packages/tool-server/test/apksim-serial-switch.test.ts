import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  Registry,
  TypedEventEmitter,
  type DeviceInfo,
  type ServiceBlueprint,
  type ServiceEvents,
} from "@argent/registry";
import type { SimulatorServerApi } from "../src/blueprints/simulator-server";

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  adbShell: async () => "",
}));

const { simulatorServerBlueprint } = await import("../src/blueprints/simulator-server");
const { apksimSimulatorServerInstance } = await import("../src/utils/apksim");

const device: DeviceInfo = { id: "emulator-5554", platform: "android", kind: "emulator" };

function emulatorInstance() {
  const api = { apiUrl: "emulator" } as SimulatorServerApi;
  return { api, dispose: async () => {}, events: new TypedEventEmitter<ServiceEvents>() };
}

describe("apksim serial taken over by an emulator", () => {
  const droidsimRoot = process.env.DROIDSIM_ROOT;

  beforeEach(() => {
    process.env.DROIDSIM_ROOT = mkdtempSync(join(tmpdir(), "apksim-"));
  });

  afterEach(() => {
    if (droidsimRoot === undefined) delete process.env.DROIDSIM_ROOT;
    else process.env.DROIDSIM_ROOT = droidsimRoot;
  });

  it("drives the emulator on the first call after the switch", async () => {
    let builds = 0;
    const blueprint: ServiceBlueprint<SimulatorServerApi, string> = {
      namespace: "switching-sim",
      getURN: () => "switching-sim:emulator-5554",
      recoverable: simulatorServerBlueprint.recoverable,
      factory: async () =>
        builds++ === 0 ? apksimSimulatorServerInstance(device) : emulatorInstance(),
    };
    const registry = new Registry();
    registry.registerBlueprint(blueprint);
    registry.registerTool({
      id: "press-back",
      services: () => ({ server: "switching-sim:emulator-5554" }),
      async execute(services) {
        const server = services.server as SimulatorServerApi;
        await server.transport?.button({ direction: "Down", button: "back" });
        return server.apiUrl;
      },
    });

    await expect(registry.invokeTool("press-back")).resolves.toBe("emulator");
  });
});

import { mkdtempSync, rmSync } from "node:fs";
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
  const api = {
    apiUrl: "emulator",
    transport: { button: async () => {}, rotate: async () => {} },
  } as unknown as SimulatorServerApi;
  return { api, dispose: async () => {}, events: new TypedEventEmitter<ServiceEvents>() };
}

describe("apksim serial taken over by an emulator", () => {
  const droidsimRoot = process.env.DROIDSIM_ROOT;

  beforeEach(() => {
    process.env.DROIDSIM_ROOT = mkdtempSync(join(tmpdir(), "apksim-"));
  });

  afterEach(() => {
    rmSync(process.env.DROIDSIM_ROOT!, { recursive: true, force: true });
    if (droidsimRoot === undefined) delete process.env.DROIDSIM_ROOT;
    else process.env.DROIDSIM_ROOT = droidsimRoot;
  });

  const sends: Record<string, (server: SimulatorServerApi) => unknown> = {
    "back press": (server) => server.transport?.button({ direction: "Down", button: "back" }),
    "unsupported rotation": (server) => server.transport?.rotate("LandscapeLeft"),
  };

  it.each(Object.keys(sends))(
    "drives the emulator on the first %s after the switch",
    async (name) => {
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
        id: "send",
        services: () => ({ server: "switching-sim:emulator-5554" }),
        async execute(services) {
          const server = services.server as SimulatorServerApi;
          await sends[name]!(server);
          return server.apiUrl;
        },
      });

      await expect(registry.invokeTool("send")).resolves.toBe("emulator");
    }
  );

  it("drives the emulator on the next call after a tool reports the switch without throwing", async () => {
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
      id: "step",
      services: () => ({ server: "switching-sim:emulator-5554" }),
      async execute(services) {
        const server = services.server as SimulatorServerApi;
        return server.transport?.button({ direction: "Down", button: "back" }).then(
          () => server.apiUrl,
          () => "failed"
        );
      },
    });

    await expect(registry.invokeTool("step")).resolves.toBe("failed");
    await new Promise(setImmediate);
    await expect(registry.invokeTool("step")).resolves.toBe("emulator");
  });
});

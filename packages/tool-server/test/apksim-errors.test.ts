import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, Registry, getFailureSignal, type DeviceInfo } from "@argent/registry";

const adbShell = vi.hoisted(() => vi.fn(async (_serial: string, _command: string) => ""));
const adbExecOutBinary = vi.hoisted(() => vi.fn(async () => Buffer.alloc(0)));
vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  adbShell,
  adbExecOutBinary,
}));

const { apksimDevtoolsInstance, apksimSimulatorServerInstance } =
  await import("../src/utils/apksim");
const { sendCommand } = await import("../src/utils/simulator-client");
const { describeAndroid } = await import("../src/tools/describe/platforms/android");
const { ANDROID_DEVTOOLS_NAMESPACE } = await import("../src/blueprints/android-devtools");

const device: DeviceInfo = { id: "emulator-5554", platform: "android", kind: "emulator" };

describe("on apksim", () => {
  const droidsimRoot = process.env.DROIDSIM_ROOT;
  let root: string;
  let server: Server | undefined;

  beforeEach(() => {
    root = mkdtempSync("/tmp/apksim-");
    process.env.DROIDSIM_ROOT = root;
    adbExecOutBinary.mockClear();
    adbShell.mockReset().mockResolvedValue("");
  });

  afterEach(async () => {
    await new Promise((resolve) => (server ? server.close(resolve) : resolve(undefined)));
    server = undefined;
    rmSync(root, { recursive: true, force: true });
    if (droidsimRoot === undefined) delete process.env.DROIDSIM_ROOT;
    else process.env.DROIDSIM_ROOT = droidsimRoot;
  });

  it("a device change reaches the agent unchanged through sendCommand, without the remote simulator's advice", async () => {
    const { api } = apksimSimulatorServerInstance(device);

    await expect(sendCommand(api, { cmd: "touch", type: "Down", x: 0.5, y: 0.5 })).rejects.toThrow(
      /^apksim no longer runs on emulator-5554\./
    );
  });

  it("a missing app stays a missing app when adb does not answer, instead of reporting a device change", async () => {
    adbShell.mockRejectedValueOnce(new Error("adb timed out"));
    const { api } = apksimSimulatorServerInstance(device);

    const failure = await api
      .transport!.button({ direction: "Down", button: "back" })
      .catch((err: unknown) => err);

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.APKSIM_NO_APP_RUNNING);
  });

  it("a control failure fails describe instead of falling back to uiautomator, which apksim lacks", async () => {
    mkdirSync(join(root, "run", "dev.example"), { recursive: true });
    server = createServer((socket) => socket.on("data", () => socket.end("ERR busy\n")));
    await new Promise<void>((resolve) =>
      server!.listen(join(root, "run", "dev.example", "control.sock"), resolve)
    );
    const registry = new Registry();
    registry.registerBlueprint({
      namespace: ANDROID_DEVTOOLS_NAMESPACE,
      getURN: (context: string) => `${ANDROID_DEVTOOLS_NAMESPACE}:${context}`,
      factory: async () => apksimDevtoolsInstance(device.id),
    });

    const failure = await describeAndroid(registry, device.id, undefined, false).catch(
      (err: unknown) => err
    );

    expect(getFailureSignal(failure)?.error_code).toBe(FAILURE_CODES.APKSIM_CONTROL_FAILED);
    expect(adbExecOutBinary).not.toHaveBeenCalled();
  });
});

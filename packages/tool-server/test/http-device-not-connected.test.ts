import { afterEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { Registry, type ToolContext } from "@argent/registry";
import { z } from "zod";
import { createHttpApp } from "../src/http";
import { deviceClaims } from "../src/utils/device-claims";

const SIM = "11111111-2222-3333-4444-555555555555";
const OTHER_SIM = "AAAAAAAA-2222-3333-4444-555555555555";
const EMU = "emulator-5554";

const devices = vi.hoisted(() => ({
  simState: "Booted",
  simListed: true,
  listingTimedOut: false,
  adbDevices: "List of devices attached\nemulator-5554\tdevice\n",
  adbStderr: "",
}));
vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  scanIosSimulators: async () => ({
    simulators: [
      { udid: OTHER_SIM, name: "iPad", state: "Booted", runtime: "iOS-26-4" },
      ...(devices.simListed
        ? [{ udid: SIM, name: "iPhone", state: devices.simState, runtime: "iOS-26-4" }]
        : []),
    ],
    timedOut: devices.listingTimedOut,
  }),
}));
vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  runAdb: async () => ({ stdout: devices.adbDevices, stderr: devices.adbStderr }),
}));

let waitAborted = false;

function app() {
  const registry = new Registry();
  registry.registerTool({
    id: "wait",
    zodSchema: z.object({ udid: z.string() }),
    services: () => ({}),
    async execute(_services: Record<string, unknown>, _params: unknown, ctx?: ToolContext) {
      await new Promise<void>((resolve) =>
        ctx?.signal?.addEventListener("abort", () => {
          waitAborted = true;
          resolve();
        })
      );
      return { success: false, note: "cancelled" };
    },
  });
  registry.registerTool({
    id: "tap",
    zodSchema: z.object({ udid: z.string() }),
    services: () => ({}),
    async execute() {
      throw new Error(`adb: device '${EMU}' not found`);
    },
  });
  registry.registerTool({
    id: "evaluate",
    zodSchema: z.object({ device_id: z.string() }),
    services: () => ({}),
    async execute() {
      throw new Error("ReferenceError: x is not defined");
    },
  });
  return createHttpApp(registry).app;
}

afterEach(() => {
  devices.simState = "Booted";
  devices.simListed = true;
  devices.listingTimedOut = false;
  devices.adbDevices = "List of devices attached\nemulator-5554\tdevice\n";
  devices.adbStderr = "";
  waitAborted = false;
  for (const session of ["a", "b"]) deviceClaims.release(session);
});

describe("a device that goes away", () => {
  it("stops a running call within seconds, says so, and frees the device", async () => {
    const server = app();
    const started = Date.now();
    const call = request(server)
      .post("/tools/wait")
      .set("x-argent-session", "a")
      .send({ udid: SIM });
    setTimeout(() => (devices.simState = "Shutdown"), 500);

    const res = await call;
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(res.status).toBe(409);
    expect(res.body.error_code).toBe("DEVICE_NOT_CONNECTED");
    expect(res.body.error).toBe(
      `Device ${SIM} is not connected or not booted. Reconnect it or boot it with boot-device, or pick another device from list-devices.`
    );
    expect(waitAborted).toBe(true);
    expect(deviceClaims.isClaimed(SIM)).toBe(false);
  }, 15_000);

  it("keeps a claim held with claim-device when its device goes away", async () => {
    const call = request(app())
      .post("/tools/wait")
      .set("x-argent-session", "a")
      .send({ udid: SIM });
    setTimeout(() => {
      deviceClaims.holdUntilRelease("a", SIM);
      devices.simState = "Shutdown";
    }, 500);

    expect((await call).body.error_code).toBe("DEVICE_NOT_CONNECTED");
    expect(deviceClaims.isHeldUntilRelease(SIM)).toBe(true);
  }, 15_000);

  it("names a missing device instead of the raw adb error", async () => {
    devices.adbDevices = "List of devices attached\n";
    const res = await request(app()).post("/tools/tap").send({ udid: EMU });
    expect(res.status).toBe(409);
    expect(res.body.error_code).toBe("DEVICE_NOT_CONNECTED");
    expect(res.body.error).toContain(`Device ${EMU} is not connected or not booted.`);
    expect(res.body.error).not.toContain("not found");
  });

  it("names a device adb lists as offline the same way", async () => {
    devices.adbDevices = `List of devices attached\n${EMU}\toffline\n`;
    const res = await request(app()).post("/tools/tap").send({ udid: EMU });
    expect(res.body.error_code).toBe("DEVICE_NOT_CONNECTED");
  });

  it("keeps the tool's error when adb just restarted its server", async () => {
    devices.adbDevices = `List of devices attached\n${EMU}\toffline\n`;
    devices.adbStderr =
      "* daemon not running; starting now at tcp:5037\n* daemon started successfully\n";
    const res = await request(app()).post("/tools/tap").send({ udid: EMU });
    expect(res.status).toBe(500);
    expect(res.body.error).toContain(`device '${EMU}' not found`);
  });

  it("keeps the tool's error when a simulator listing timed out", async () => {
    devices.simListed = false;
    devices.listingTimedOut = true;
    const res = await request(app()).post("/tools/tap").send({ udid: SIM });
    expect(res.status).toBe(500);
  });

  it("does not take a Metro device id for a missing Android device", async () => {
    devices.adbDevices = "List of devices attached\n";
    const res = await request(app()).post("/tools/evaluate").send({ device_id: "logical-1" });
    expect(res.status).toBe(500);
    expect(res.body.error).toContain("ReferenceError");
  });

  it("keeps the tool's error when the device is still there", async () => {
    const res = await request(app()).post("/tools/tap").send({ udid: EMU });
    expect(res.status).toBe(500);
    expect(res.body.error).toContain(`device '${EMU}' not found`);
  });
});

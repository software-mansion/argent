import { afterEach, describe, it, expect, vi } from "vitest";
import { getFailureSignal, type Registry } from "@argent/registry";
import { createClaimDeviceTool } from "../src/tools/devices/claim-device";
import { DeviceInUseError, deviceClaims } from "../src/utils/device-claims";

const SIM = "11111111-2222-3333-4444-555555555555";
const CHROMIUM = "chromium-cdp-9222";
const LENT_SIM = "AAAAAAAA-2222-3333-4444-555555555555";

vi.mock("../src/utils/ios-devices", () => ({
  listIosSimulators: async () => [{ udid: SIM }],
}));

const invokeTool = vi.fn(async () => ({
  devices: [{ udid: SIM }, { id: CHROMIUM }, { udid: LENT_SIM }],
}));

function call(params: Record<string, unknown>, session = "ci") {
  const t = createClaimDeviceTool({ invokeTool } as unknown as Registry);
  const parsed = t.zodSchema!.parse(params) as Parameters<typeof t.execute>[1];
  return t.execute({}, parsed, { session } as never);
}

describe("claim-device", () => {
  afterEach(() => {
    invokeTool.mockClear();
    deviceClaims.release("ci");
    deviceClaims.release("other");
  });

  it("refuses a device that list-devices does not show", async () => {
    await expect(call({ udid: "not-a-device", hold: true })).rejects.toThrow(
      /No device not-a-device in list-devices/
    );
    expect(deviceClaims.hasHeld()).toBe(false);
  });

  it("checks a local simulator without running list-devices", async () => {
    await call({ udid: SIM });
    expect(invokeTool).not.toHaveBeenCalled();
    await call({ udid: CHROMIUM });
    expect(invokeTool).toHaveBeenCalledOnce();
  });

  it("accepts a simulator that only list-devices shows, such as one a provider lends", async () => {
    expect(await call({ udid: LENT_SIM })).toEqual({ claimed: LENT_SIM, hold: false });
  });

  it("refuses an Argent Cloud emulator", async () => {
    await expect(call({ udid: "argent-cloud:android" })).rejects.toThrow(/Argent Cloud emulator/);
  });

  it("refuses a WebDriver hub", async () => {
    await expect(call({ udid: "webdriver:appium" })).rejects.toThrow(/is a WebDriver hub/);
  });

  it("matches a listed device in any letter case and reports the hold it keeps", async () => {
    expect(await call({ udid: SIM.toLowerCase(), hold: true })).toEqual({
      claimed: SIM,
      hold: true,
    });
    expect(await call({ udid: SIM })).toEqual({ claimed: SIM, hold: true });
  });

  it("does not mark the device used", async () => {
    await call({ udid: SIM });
    expect(deviceClaims.used().map((use) => use.device)).not.toContain(SIM);
  });

  it("says a held device is held until release", async () => {
    await call({ udid: SIM, hold: true });
    await expect(call({ udid: SIM }, "other")).rejects.toThrow(
      /claimed by Argent session ci since .+, held with claim-device. It lapses in/
    );
  });

  it("says how long it waited when the device stays busy", async () => {
    await call({ udid: SIM, hold: true });
    const error = await call({ udid: SIM, waitSeconds: 1 }, "other").catch((err: unknown) => err);
    expect(error).toBeInstanceOf(DeviceInUseError);
    expect(getFailureSignal(error)?.error_code).toBe("DEVICE_IN_USE");
    expect((error as Error).message).toMatch(/^Still in use after waiting \d+ s\. \S/);
  });
});

import { afterEach, describe, it, expect, vi } from "vitest";
import type { Registry } from "@argent/registry";
import { createClaimDeviceTool } from "../src/tools/devices/claim-device";
import { deviceClaims } from "../src/utils/device-claims";

const SIM = "11111111-2222-3333-4444-555555555555";

function tool(listed: Array<{ udid?: string; serial?: string; id?: string }>) {
  const registry = { invokeTool: vi.fn(async () => ({ devices: listed })) } as unknown as Registry;
  return createClaimDeviceTool(registry);
}

function call(params: Record<string, unknown>, session = "ci") {
  const t = tool([{ udid: SIM }]);
  const parsed = t.zodSchema!.parse(params) as Parameters<typeof t.execute>[1];
  return t.execute({}, parsed, { session } as never);
}

describe("claim-device", () => {
  afterEach(() => {
    deviceClaims.release("ci");
    deviceClaims.release("other");
  });

  it("refuses a device that list-devices does not show", async () => {
    await expect(call({ udid: "not-a-device", hold: true })).rejects.toThrow(
      /No device not-a-device in list-devices/
    );
    expect(deviceClaims.hasHeld()).toBe(false);
  });

  it("refuses an Argent Cloud emulator", async () => {
    await expect(call({ udid: "argent-cloud:android" })).rejects.toThrow(/Argent Cloud emulator/);
  });

  it("matches a listed device in any letter case and reports the hold it keeps", async () => {
    expect(await call({ udid: SIM.toLowerCase(), hold: true })).toEqual({
      claimed: SIM,
      hold: true,
    });
    expect(await call({ udid: SIM })).toEqual({ claimed: SIM, hold: true });
  });

  it("says a held device is held until release", async () => {
    await call({ udid: SIM, hold: true });
    await expect(call({ udid: SIM }, "other")).rejects.toThrow(/held by another Argent session/);
  });
});

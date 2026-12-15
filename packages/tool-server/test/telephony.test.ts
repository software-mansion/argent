import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  runAdb: vi.fn(async () => ({ stdout: "OK\n", stderr: "" })),
}));

vi.mock("../src/utils/check-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/check-deps")>()),
  ensureDep: vi.fn(async () => {}),
  ensureDeps: vi.fn(async () => {}),
}));

import { telephonyTool } from "../src/tools/telephony";
import { runAdb } from "../src/utils/adb";

const emulator = "emulator-5554";
const services = {} as never;

beforeEach(() => vi.mocked(runAdb).mockClear());

describe("telephony", () => {
  it("ends a call with the console's `gsm cancel`, which has no `hangup` verb", async () => {
    await telephonyTool.execute(services, {
      udid: emulator,
      action: "hangup",
      phoneNumber: "+15551234567",
    });
    expect(vi.mocked(runAdb).mock.calls[0]![0]).toEqual([
      "-s",
      emulator,
      "emu",
      "gsm",
      "cancel",
      "+15551234567",
    ]);
  });

  it("fails when the emulator console refuses the command", async () => {
    vi.mocked(runAdb).mockResolvedValueOnce({ stdout: "KO: bad phone number\n", stderr: "" });
    await expect(
      telephonyTool.execute(services, { udid: emulator, action: "call", phoneNumber: "123" })
    ).rejects.toThrow(/Failed to call 123/);
  });

  it("refuses a physical device without running adb", async () => {
    await expect(
      telephonyTool.execute(services, {
        udid: "R5CT80ZABCD",
        action: "sms",
        phoneNumber: "123",
        message: "hi",
      })
    ).rejects.toThrow(/not supported/);
    expect(runAdb).not.toHaveBeenCalled();
  });
});

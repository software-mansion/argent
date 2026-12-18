import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  runAdb: vi.fn(async () => ({ stdout: "OK\n", stderr: "" })),
  isAndroidTv: vi.fn(async () => false),
}));

vi.mock("../src/utils/check-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/check-deps")>()),
  ensureDep: vi.fn(async () => {}),
  ensureDeps: vi.fn(async () => {}),
}));

import { telephonyTool } from "../src/tools/telephony";
import { isAndroidTv, runAdb } from "../src/utils/adb";

const emulator = "emulator-5554";
const services = {} as never;

beforeEach(() => vi.clearAllMocks());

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
    expect(isAndroidTv).not.toHaveBeenCalled();
  });

  it("escapes a multi-line SMS so the console delivers it as one message", async () => {
    await telephonyTool.execute(services, {
      udid: emulator,
      action: "sms",
      phoneNumber: "5559999",
      message: "<#> Your code is 333333\r\nFA+9qCX9VSu C:\\temp C:\\new\rx\tend",
    });
    expect(vi.mocked(runAdb).mock.calls[0]![0]).toEqual([
      "-s",
      emulator,
      "emu",
      "sms",
      "send",
      "5559999",
      "<#> Your code is 333333\\nFA+9qCX9VSu C:\\\\temp C:\\\\new\\nx\\x09end",
    ]);
  });

  it("refuses an SMS with an emoji, which the emulator would drop", async () => {
    await expect(
      telephonyTool.execute(services, {
        udid: emulator,
        action: "sms",
        phoneNumber: "123",
        message: "Code 1234 \u{1F600}",
      })
    ).rejects.toThrow(/emoji/);
    expect(isAndroidTv).not.toHaveBeenCalled();
    expect(runAdb).not.toHaveBeenCalled();
  });

  it("refuses an Android TV emulator, which has no dialer or messaging app", async () => {
    vi.mocked(isAndroidTv).mockResolvedValueOnce(true);
    await expect(
      telephonyTool.execute(services, { udid: emulator, action: "call", phoneNumber: "123" })
    ).rejects.toThrow(/Android TV/);
    expect(runAdb).not.toHaveBeenCalled();
  });

  it("is hidden from MCP", () => {
    expect(telephonyTool.hideFromMcp).toBe(true);
  });
});

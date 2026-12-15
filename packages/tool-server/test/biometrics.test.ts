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

import { biometricsTool } from "../src/tools/biometrics";
import { parseEnrollmentState } from "../src/tools/biometrics/platforms/ios";
import { runAdb } from "../src/utils/adb";

const emulator = "emulator-5554";
const services = {} as never;

function touchedFingers(): string[] {
  return vi
    .mocked(runAdb)
    .mock.calls.map(([args]) => args.slice(3).join(" "))
    .filter((command) => command.startsWith("finger touch"));
}

beforeEach(() => vi.mocked(runAdb).mockClear());

describe("biometrics on Android", () => {
  it("touches a different finger for fail than for match, so fail is not recognized", async () => {
    await biometricsTool.execute(services, { udid: emulator, action: "match" });
    await biometricsTool.execute(services, { udid: emulator, action: "fail" });
    expect(touchedFingers()).toEqual(["finger touch 1", "finger touch 2"]);
  });

  it("refuses enroll with the Settings steps and runs no console command", async () => {
    await expect(
      biometricsTool.execute(services, { udid: emulator, action: "enroll" })
    ).rejects.toThrow(/FINGERPRINT_ENROLL/);
    expect(runAdb).not.toHaveBeenCalled();
  });
});

describe("parseEnrollmentState", () => {
  it("reads the state notifyutil -g prints after the name", () => {
    expect(parseEnrollmentState("com.apple.BiometricKit.enrollmentChanged 1\n")).toBe(true);
    expect(parseEnrollmentState("com.apple.BiometricKit.enrollmentChanged 0\n")).toBe(false);
  });
});

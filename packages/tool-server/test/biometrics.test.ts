import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  runAdb: vi.fn(async () => ({ stdout: "OK\n", stderr: "" })),
  isAndroidTv: vi.fn(async () => false),
}));

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(
    (
      _file: string,
      args: string[],
      _opts: unknown,
      cb: (e: null, out: { stdout: string; stderr: string }) => void
    ) =>
      cb(null, {
        stdout: args.includes("-g") ? `${args.at(-1)} ${iosEnrollment.state}\n` : "",
        stderr: "",
      })
  ),
}));

vi.mock("../src/utils/ios-device-sets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-device-sets")>()),
  simctlArgsForUdid: vi.fn(async (_udid: string, args: readonly string[]) => ["simctl", ...args]),
}));

vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  isTvOsSimulator: vi.fn(async () => false),
}));

vi.mock("../src/utils/check-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/check-deps")>()),
  ensureDep: vi.fn(async () => {}),
  ensureDeps: vi.fn(async () => {}),
}));

import { biometricsTool } from "../src/tools/biometrics";
import { parseEnrollmentState } from "../src/tools/biometrics/platforms/ios";
import { isAndroidTv, runAdb } from "../src/utils/adb";
import { execFile } from "node:child_process";

const { iosEnrollment } = vi.hoisted(() => ({ iosEnrollment: { state: "0" } }));
const iosUdid = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

const emulator = "emulator-5554";
const services = {} as never;

function touchedFingers(): string[] {
  return vi
    .mocked(runAdb)
    .mock.calls.map(([args]) => args.slice(3).join(" "))
    .filter((command) => command.startsWith("finger touch"));
}

function consoleCommands(): string[] {
  return vi
    .mocked(runAdb)
    .mock.calls.map(([args]) => args)
    .filter((args) => args.includes("emu"))
    .map((args) => args.join(" "));
}

function postedNotifications(): string[] {
  return vi
    .mocked(execFile)
    .mock.calls.map(([, args]) => args as string[])
    .filter((args) => args.includes("-p"))
    .map((args) => args.at(-1)!);
}

beforeEach(() => {
  vi.mocked(runAdb).mockClear();
  vi.mocked(execFile).mockClear();
  vi.mocked(isAndroidTv).mockResolvedValue(false);
});

describe("biometrics on Android", () => {
  it("touches a different finger for fail than for match, so fail is not recognized", async () => {
    await biometricsTool.execute(services, { udid: emulator, action: "match" });
    await biometricsTool.execute(services, { udid: emulator, action: "fail" });
    expect(touchedFingers()).toEqual(["finger touch 1", "finger touch 2"]);
  });

  it("refuses enroll and unenroll with their own Settings steps and runs no console command", async () => {
    await expect(
      biometricsTool.execute(services, { udid: emulator, action: "enroll" })
    ).rejects.toThrow(/FINGERPRINT_ENROLL/);
    await expect(
      biometricsTool.execute(services, { udid: emulator, action: "unenroll" })
    ).rejects.toThrow(/locksettings clear/);
    expect(consoleCommands()).toEqual([]);
  });

  it("refuses an Android TV, which has no fingerprint sensor", async () => {
    vi.mocked(isAndroidTv).mockResolvedValue(true);
    await expect(
      biometricsTool.execute(services, { udid: emulator, action: "match" })
    ).rejects.toThrow(/Android TV has no fingerprint sensor/);
    expect(consoleCommands()).toEqual([]);
  });
});

describe("biometrics on iOS", () => {
  it("refuses match while nothing is enrolled instead of posting an event no prompt receives", async () => {
    iosEnrollment.state = "0";
    await expect(
      biometricsTool.execute(services, { udid: iosUdid, action: "match" })
    ).rejects.toThrow(/Nothing is enrolled.*`enroll` first/);
    expect(postedNotifications()).toEqual([]);
  });

  it("posts the match events once enrolled", async () => {
    iosEnrollment.state = "1";
    await expect(
      biometricsTool.execute(services, { udid: iosUdid, action: "match" })
    ).resolves.toEqual({ action: "match", enrolled: true });
    expect(postedNotifications()).toEqual([
      "com.apple.BiometricKit_Sim.pearl.match",
      "com.apple.BiometricKit_Sim.fingerTouch.match",
    ]);
  });
});

describe("parseEnrollmentState", () => {
  it("reads the state notifyutil -g prints after the name", () => {
    expect(parseEnrollmentState("com.apple.BiometricKit.enrollmentChanged 1\n")).toBe(true);
    expect(parseEnrollmentState("com.apple.BiometricKit.enrollmentChanged 0\n")).toBe(false);
  });
});

import { afterEach, describe, expect, it, vi } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";

vi.mock("../src/utils/check-deps", () => ({ ensureDeps: vi.fn(async () => {}) }));
vi.mock("../src/utils/ios-device-sets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-device-sets")>()),
  simctlArgsForUdid: vi.fn(async (_udid: string, args: string[]) => ["simctl", ...args]),
}));
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: vi.fn(),
}));
vi.mock("../src/utils/ios-device/devicectl", () => ({
  ensureDeviceReady: vi.fn(async () => null),
  findInstalledApp: vi.fn(),
  uninstallApp: vi.fn(async () => {}),
}));

vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  adbShell: vi.fn(),
  runAdb: vi.fn(),
}));

import { execFile } from "node:child_process";
import { adbShell, runAdb } from "../src/utils/adb";
import { uninstallAppTool } from "../src/tools/uninstall-app";
import { findInstalledApp, uninstallApp } from "../src/utils/ios-device/devicectl";

const UDID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEFFFF0000";
const BUNDLE_ID = "com.example.probe";
const IPHONE_UDID = "00008110-001455603CF8801E";

type Callback = (err: unknown, out?: unknown) => void;

function simctlFails(code: number, stderr: string): void {
  vi.mocked(execFile).mockImplementationOnce(((
    _cmd: string,
    _args: string[],
    _opts: unknown,
    cb: Callback
  ) => cb(Object.assign(new Error("Command failed"), { code, stderr }))) as never);
}

function simctlArgs(): string[][] {
  return vi.mocked(execFile).mock.calls.map((call) => call[1] as string[]);
}

afterEach(() => vi.clearAllMocks());

describe("uninstall-app on an iOS simulator", () => {
  it("returns false without uninstalling when simctl finds no such app", async () => {
    simctlFails(2, "No such file or directory\n");

    await expect(
      uninstallAppTool.execute({}, { udid: UDID, bundleId: BUNDLE_ID })
    ).resolves.toEqual({ uninstalled: false });
    expect(simctlArgs()).toEqual([["simctl", "get_app_container", UDID, BUNDLE_ID]]);
  });

  it("fails when simctl cannot look the app up, as on a shut-down simulator", async () => {
    simctlFails(149, "Unable to lookup in current state: Shutdown\n");

    const err = await uninstallAppTool
      .execute({}, { udid: UDID, bundleId: BUNDLE_ID })
      .catch((e: unknown) => e);

    expect((err as Error).message).toContain("Unable to lookup in current state: Shutdown");
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.IOS_UNINSTALL_APP_FAILED,
      failure_stage: "ios_uninstall_app_lookup",
    });
    expect(simctlArgs()).toHaveLength(1);
  });
});

describe("uninstall-app on an iPhone", () => {
  it("uninstalls an installed app and checks that it is gone", async () => {
    vi.mocked(findInstalledApp)
      .mockResolvedValueOnce({ removable: true })
      .mockResolvedValueOnce(null);

    await expect(
      uninstallAppTool.execute({}, { udid: IPHONE_UDID, bundleId: BUNDLE_ID })
    ).resolves.toEqual({ uninstalled: true });
    expect(uninstallApp).toHaveBeenCalledWith(IPHONE_UDID, BUNDLE_ID);
  });

  it("fails for an app iOS does not let anyone remove, without trying", async () => {
    vi.mocked(findInstalledApp).mockResolvedValue({ removable: false });

    const err = await uninstallAppTool
      .execute({}, { udid: IPHONE_UDID, bundleId: "com.apple.Preferences" })
      .catch((e: unknown) => e);

    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.IOS_UNINSTALL_APP_FAILED,
      failure_stage: "ios_device_uninstall_app_system",
    });
    expect(uninstallApp).not.toHaveBeenCalled();
  });

  it("fails when the app is still installed after the uninstall", async () => {
    vi.mocked(findInstalledApp).mockResolvedValue({ removable: true });

    const err = await uninstallAppTool
      .execute({}, { udid: IPHONE_UDID, bundleId: BUNDLE_ID })
      .catch((e: unknown) => e);

    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.IOS_UNINSTALL_APP_FAILED,
      failure_stage: "ios_device_uninstall_app_verify",
    });
    expect(uninstallApp).toHaveBeenCalledWith(IPHONE_UDID, BUNDLE_ID);
  });
});

describe("uninstall-app on Android", () => {
  const SERIAL = "emulator-5554";
  const CLOCK = "com.google.android.deskclock";

  function deviceLists(...installs: Array<[path: string, versionCode: number]>): void {
    vi.mocked(adbShell).mockImplementation(async (_serial, command) => {
      if (!command.includes("--show-versioncode")) return `package:${CLOCK}\n`;
      const [path, versionCode] = installs.shift()!;
      return (
        `package:/data/app/~~t1==/${CLOCK}.tests-t2==/base.apk=${CLOCK}.tests versionCode:1\n` +
        `package:${path}=${CLOCK} versionCode:${versionCode}\n`
      );
    });
  }

  const UPDATE = "/data/app/~~a1b==/com.google.android.deskclock-c2d==/base.apk";
  const PREINSTALLED = "/product/app/DeskClock/DeskClock.apk";

  it("reports a removed update of a system app, and its deleted data, instead of failing", async () => {
    deviceLists([UPDATE, 74001498], [PREINSTALLED, 61000000]);
    vi.mocked(runAdb).mockResolvedValue({ stdout: "Success\n", stderr: "" });

    const result = await uninstallAppTool.execute({}, { udid: SERIAL, bundleId: CLOCK });

    expect(result).toMatchObject({ uninstalled: false, updateRemoved: true });
    expect(result.note).toContain("versionCode 61000000, was 74001498). Its data was deleted.");
  });

  it("reports a removed update when the device lists no version codes", async () => {
    vi.mocked(adbShell).mockResolvedValue(`package:${CLOCK}\n`);
    vi.mocked(runAdb).mockResolvedValue({ stdout: "Success\r\n", stderr: "" });

    const result = await uninstallAppTool.execute({}, { udid: SERIAL, bundleId: CLOCK });

    expect(result).toMatchObject({ uninstalled: false, updateRemoved: true });
    expect(result.note).toContain("Android deletes its data when the update was a newer version.");
  });

  it("fails for a system app with no update that Android unpacks to /data again", async () => {
    const unpacked = (dir: string) => `/data/app/~~${dir}==/${CLOCK}-${dir}==/DeskClock.apk`;
    deviceLists([unpacked("e3f"), 74001498], [unpacked("g4h"), 74001498]);
    vi.mocked(runAdb).mockResolvedValue({ stdout: "Success\n", stderr: "" });

    const err = await uninstallAppTool
      .execute({}, { udid: SERIAL, bundleId: CLOCK })
      .catch((e: unknown) => e);

    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.ANDROID_UNINSTALL_APP_FAILED,
      failure_stage: "android_uninstall_app_preinstalled",
    });
  });

  it("reports a removed same-version update of a system app that Android unpacks to /data", async () => {
    deviceLists([UPDATE, 74001498], [`/data/app/~~e3f==/${CLOCK}-g4h==/DeskClock.apk`, 74001498]);
    vi.mocked(runAdb).mockResolvedValue({ stdout: "Success\n", stderr: "" });

    const result = await uninstallAppTool.execute({}, { udid: SERIAL, bundleId: CLOCK });

    expect(result).toMatchObject({ uninstalled: false, updateRemoved: true });
    expect(result.note).toContain("Its data was kept.");
  });

  it("reports a removed same-version update of a system app, and its kept data", async () => {
    deviceLists([UPDATE, 74001498], [PREINSTALLED, 74001498]);
    vi.mocked(runAdb).mockResolvedValue({ stdout: "Success\n", stderr: "" });

    const result = await uninstallAppTool.execute({}, { udid: SERIAL, bundleId: CLOCK });

    expect(result).toMatchObject({ uninstalled: false, updateRemoved: true });
    expect(result.note).toContain("Its data was kept.");
  });

  it("fails when adb could not uninstall the app", async () => {
    deviceLists([UPDATE, 74001498]);
    vi.mocked(runAdb).mockResolvedValue({
      stdout: "Failure [DELETE_FAILED_INTERNAL_ERROR]\n",
      stderr: "",
    });

    const err = await uninstallAppTool
      .execute({}, { udid: SERIAL, bundleId: CLOCK })
      .catch((e: unknown) => e);

    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.ANDROID_UNINSTALL_APP_FAILED,
      failure_stage: "android_uninstall_app_adb",
    });
  });
});

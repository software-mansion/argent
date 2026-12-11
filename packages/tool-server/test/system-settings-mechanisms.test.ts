import { beforeEach, describe, expect, it, vi } from "vitest";

// The iOS context shells out to `xcrun simctl`; stub the subprocess so each test
// hands back the streams a real simctl prints.
const execFileMock = vi.fn();
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFile: (...args: unknown[]) => execFileMock(...args),
}));

// Device-set resolution reads config off disk.
vi.mock("../src/utils/ios-device-sets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-device-sets")>()),
  simctlArgsForUdid: vi.fn(async (_udid: string, args: readonly string[]) => ["simctl", ...args]),
}));

vi.mock("../src/utils/ios-devices", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/ios-devices")>()),
  isTvOsSimulator: vi.fn(async () => false),
}));

// The Android context runs `adb` through runAdb. The transport classifier stays
// real: it decides which failures pass through unchanged.
vi.mock("../src/utils/adb", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/adb")>()),
  runAdb: vi.fn(),
  isAndroidTv: vi.fn(async () => false),
}));

import type { DeviceInfo } from "@argent/registry";
import { FAILURE_CODES, FailureError, getFailureSignal } from "@argent/registry";
import { isAndroidTv, runAdb } from "../src/utils/adb";
import { isTvOsSimulator } from "../src/utils/ios-devices";
import { InvalidToolInputError } from "../src/utils/capability";
import { createIosContext, iosImpl } from "../src/tools/system-settings/platforms/ios";
import {
  androidImpl,
  createAndroidContext,
  isWirelessSerial,
} from "../src/tools/system-settings/platforms/android";
import { parseDefaultsArray } from "../src/tools/system-settings/mechanisms/ios";
import { appearance } from "../src/tools/system-settings/settings/appearance";
import { boldText } from "../src/tools/system-settings/settings/bold-text";
import { cellular } from "../src/tools/system-settings/settings/cellular";
import { clock } from "../src/tools/system-settings/settings/clock";
import { language } from "../src/tools/system-settings/settings/language";
import { textSize } from "../src/tools/system-settings/settings/text-size";
import type {
  AndroidSettingContext,
  SystemSettingsReadResult,
} from "../src/tools/system-settings/types";

const IOS_UDID = "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE";
const SERIAL = "emulator-5554";
const iosDevice: DeviceInfo = { id: IOS_UDID, platform: "ios", kind: "simulator" };
const androidDevice: DeviceInfo = { id: SERIAL, platform: "android", kind: "emulator" };

const mockRunAdb = vi.mocked(runAdb);

function codeOf(err: unknown): string | undefined {
  return getFailureSignal(err)?.error_code;
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (err) {
    return err;
  }
  throw new Error("expected the call to fail");
}

type SimctlReply = { stdout?: string; stderr?: string } | { exitCode: number; stderr: string };

/** Answer each `xcrun simctl` call by its argv (after `simctl`). */
function simctlReplies(reply: (args: string[]) => SimctlReply): void {
  execFileMock.mockImplementation(
    (_cmd: string, argv: string[], _opts: unknown, cb: (err: unknown, out?: unknown) => void) => {
      const r = reply(argv.slice(1));
      if ("exitCode" in r) {
        cb(
          Object.assign(new Error(`Command failed: xcrun ${argv.join(" ")}\n${r.stderr}`), {
            code: r.exitCode,
            stderr: r.stderr,
          })
        );
      } else {
        cb(null, { stdout: r.stdout ?? "", stderr: r.stderr ?? "" });
      }
    }
  );
}

function fakeAndroidCtx(reply: (command: string) => string): AndroidSettingContext {
  return {
    serial: SERIAL,
    isWireless: false,
    isPhysical: false,
    shell: async (command) => reply(command),
    sdkLevel: async () => 34,
  };
}

beforeEach(() => {
  execFileMock.mockReset();
  mockRunAdb.mockReset();
  vi.mocked(isAndroidTv).mockResolvedValue(false);
  vi.mocked(isTvOsSimulator).mockResolvedValue(false);
});

describe("iOS mechanisms", () => {
  it("treats `simctl ui` stderr with exit 0 as a refusal", async () => {
    simctlReplies(() => ({ stderr: "Invalid device state\n" }));
    const ctx = createIosContext(IOS_UDID);
    const err = await rejectionOf(appearance.ios!.write(ctx, "dark"));
    expect(codeOf(err)).toBe(FAILURE_CODES.IOS_SYSTEM_SETTING_FAILED);
    expect((err as Error).message).toContain("Invalid device state");
  });

  it("reads a `defaults` key that is not set as the setting's default", async () => {
    simctlReplies(() => ({
      exitCode: 1,
      stderr:
        "\nThe domain/default pair of (com.apple.Accessibility, EnhancedTextLegibilityEnabled) does not exist\n",
    }));
    await expect(boldText.ios!.read(createIosContext(IOS_UDID))).resolves.toBe(false);
  });

  it("reads neither 12/24-hour override as default", async () => {
    simctlReplies(() => ({
      exitCode: 1,
      stderr: "\nThe domain/default pair of (kCFPreferencesAnyApplication, X) does not exist\n",
    }));
    await expect(clock.ios!.read(createIosContext(IOS_UDID))).resolves.toBe("default");
  });

  it("fails a `defaults read` that broke for another reason", async () => {
    simctlReplies(() => ({ exitCode: 149, stderr: "Unable to lookup in current state: Shutdown" }));
    const err = await rejectionOf(boldText.ios!.read(createIosContext(IOS_UDID)));
    expect(codeOf(err)).toBe(FAILURE_CODES.IOS_SYSTEM_SETTING_FAILED);
    expect((err as Error).message).toContain("use boot-device");
  });

  it("reads AppleLanguages as printed by `defaults read`", async () => {
    simctlReplies(() => ({ stdout: '(\n    "de-DE",\n    en\n)\n' }));
    await expect(language.ios!.read(createIosContext(IOS_UDID))).resolves.toEqual(["de-DE", "en"]);
  });

  it.each([
    ['(\n    "de-DE",\n    en\n)\n', ["de-DE", "en"]],
    ['(\n    "zh-Hans-CN"\n)', ["zh-Hans-CN"]],
    ["(\n    en\n)", ["en"]],
    ["(\n)\n", []],
    ["en", undefined],
  ])("parseDefaultsArray(%j)", (raw, expected) => {
    expect(parseDefaultsArray(raw)).toEqual(expected);
  });
});

describe("Android context", () => {
  it.each([
    "* daemon not running; starting now at tcp:5037\n* daemon started successfully\n",
    "adb server version (41) doesn't match this client (40); killing...\n",
  ])("ignores adb's own notice on stderr: %j", async (stderr) => {
    mockRunAdb.mockResolvedValue({ stdout: "Night mode: yes\n", stderr });
    const ctx = createAndroidContext(androidDevice);
    await expect(ctx.shell("cmd uimode night")).resolves.toBe("Night mode: yes\n");
  });

  it("treats other stderr with exit 0 as the device command refusing", async () => {
    mockRunAdb.mockResolvedValue({
      stdout: "",
      stderr: "* daemon started successfully\ncmd: Can't find service: uimode\n",
    });
    const err = await rejectionOf(createAndroidContext(androidDevice).shell("cmd uimode night"));
    expect(codeOf(err)).toBe(FAILURE_CODES.ANDROID_SYSTEM_SETTING_FAILED);
    expect((err as Error).message).toContain("Can't find service: uimode");
    expect((err as Error).message).not.toContain("daemon");
  });

  it("rethrows an adb transport failure unchanged", async () => {
    const transport = new FailureError("adb: device 'emulator-5554' not found", {
      error_code: FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED,
      failure_stage: "android_adb_command",
      failure_area: "tool_server",
      error_kind: "subprocess",
    });
    mockRunAdb.mockRejectedValue(transport);
    const err = await rejectionOf(createAndroidContext(androidDevice).shell("settings get x y"));
    expect(err).toBe(transport);
    expect(codeOf(err)).toBe(FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED);
  });

  it("classifies a non-zero device command as a setting failure", async () => {
    mockRunAdb.mockRejectedValue(
      new FailureError("adb exited 255: Exception occurred while executing 'put'", {
        error_code: FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED,
        failure_stage: "android_adb_command",
        failure_area: "tool_server",
        error_kind: "subprocess",
      })
    );
    const err = await rejectionOf(createAndroidContext(androidDevice).shell("settings put x y z"));
    expect(codeOf(err)).toBe(FAILURE_CODES.ANDROID_SYSTEM_SETTING_FAILED);
  });

  it.each([
    ["192.168.1.5:5555", true],
    ["adb-XYZ._adb-tls-connect._tcp", true],
    ["localhost:5555", false],
    ["127.0.0.1:5555", false],
    ["[::1]:5555", false],
    ["emulator-5554", false],
    ["R58M12345AB", false],
  ])("isWirelessSerial(%j) is %s", (serial, expected) => {
    expect(isWirelessSerial(serial)).toBe(expected);
  });
});

describe("Android setting parsers", () => {
  it.each([
    ["1.15", { other: "font_scale=1.15" }],
    ["1.12", "extra-large"],
    ["1.0", "large"],
    ["null", "large"],
  ])("textSize reads font_scale %j as %j", async (raw, expected) => {
    const ctx = fakeAndroidCtx(() => `${raw}\n`);
    await expect(textSize.android!.read(ctx)).resolves.toEqual(expected);
  });

  it.each([
    ["Night mode: yes", "dark"],
    ["Night mode: no", "light"],
    ["Night mode: auto", { other: "Night mode: auto" }],
  ])("appearance reads %j as %j", async (out, expected) => {
    const ctx = fakeAndroidCtx(() => `${out}\n`);
    await expect(appearance.android!.read(ctx)).resolves.toEqual(expected);
  });

  // A dual-SIM phone keeps the switch per subscription; plain `mobile_data`
  // there can be stale and disagree with what Settings shows.
  it.each([
    ["dsds", { mobile_data: "1", multi_sim_data_call: "2", mobile_data2: "0" }, false],
    ["dsds", { mobile_data: "0", multi_sim_data_call: "-1" }, false],
    ["dsds", { mobile_data: "1", multi_sim_data_call: "3" }, true],
    ["", { mobile_data: "1", multi_sim_data_call: "2", mobile_data2: "0" }, true],
  ])("cellular on multisim config %j reads %j as %j", async (config, keys, expected) => {
    const values: Record<string, string> = keys;
    const ctx = fakeAndroidCtx((command) => {
      if (command === "getprop persist.radio.multisim.config") return `${config}\n`;
      const key = /^settings get global '?([\w]+)'?$/.exec(command)?.[1];
      if (key === undefined) throw new Error(`unexpected command ${command}`);
      return `${values[key] ?? "null"}\n`;
    });
    await expect(cellular.android!.read(ctx)).resolves.toBe(expected);
  });
});

describe("TV targets", () => {
  it("refuses an Apple TV simulator before running simctl", async () => {
    vi.mocked(isTvOsSimulator).mockResolvedValue(true);
    const err = await rejectionOf(
      iosImpl.handler({} as never, { udid: IOS_UDID, settings: { appearance: "dark" } }, iosDevice)
    );
    expect(err).toBeInstanceOf(InvalidToolInputError);
    expect(codeOf(err)).toBe(FAILURE_CODES.SYSTEM_SETTING_UNSUPPORTED);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it("refuses an Android TV before running adb", async () => {
    vi.mocked(isAndroidTv).mockResolvedValue(true);
    const err = await rejectionOf(
      androidImpl.handler(
        {} as never,
        { udid: SERIAL, settings: { appearance: "dark" } },
        androidDevice
      )
    );
    expect(err).toBeInstanceOf(InvalidToolInputError);
    expect(codeOf(err)).toBe(FAILURE_CODES.SYSTEM_SETTING_UNSUPPORTED);
    expect(mockRunAdb).not.toHaveBeenCalled();
  });
});

describe("Android read through the handler", () => {
  function adbAnswers(answer: (command: string) => { stdout?: string; stderr?: string }): void {
    mockRunAdb.mockImplementation(async (args) => {
      const command = args[args.length - 1]!;
      if (command === "getprop ro.build.version.sdk") return { stdout: "34\n", stderr: "" };
      const r = answer(command);
      return { stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
    });
  }

  it("lists a setting whose command the device refuses as unsupported", async () => {
    adbAnswers((command) =>
      command === "cmd uimode night"
        ? { stderr: "cmd: Can't find service: uimode\n" }
        : { stdout: /font_scale/.test(command) ? "1.12\n" : "null\n" }
    );
    const result = (await androidImpl.handler(
      {} as never,
      { udid: SERIAL },
      androidDevice
    )) as SystemSettingsReadResult;
    expect(result.unsupported.appearance).toContain("Can't find service: uimode");
    expect(result.current.textSize).toBe("extra-large");
  });

  it("fails the read when adb loses the device", async () => {
    mockRunAdb.mockImplementation(async (args) => {
      if (args[args.length - 1] === "getprop ro.build.version.sdk") {
        return { stdout: "34\n", stderr: "" };
      }
      throw new FailureError("adb: device offline", {
        error_code: FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED,
        failure_stage: "android_adb_command",
        failure_area: "tool_server",
        error_kind: "subprocess",
      });
    });
    const err = await rejectionOf(
      androidImpl.handler({} as never, { udid: SERIAL }, androidDevice)
    );
    expect(codeOf(err)).toBe(FAILURE_CODES.ANDROID_ADB_COMMAND_FAILED);
  });
});

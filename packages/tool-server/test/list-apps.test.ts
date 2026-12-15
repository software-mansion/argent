import { beforeEach, describe, expect, it, vi } from "vitest";

const SIMCTL_LISTAPPS_JSON = JSON.stringify({
  "com.apple.Preferences": {
    CFBundleIdentifier: "com.apple.Preferences",
    CFBundleDisplayName: "Settings",
    ApplicationType: "System",
  },
  "com.example.app": {
    CFBundleIdentifier: "com.example.app",
    CFBundleName: "Example",
    CFBundleShortVersionString: "1.2.0",
    ApplicationType: "User",
  },
});

const execFileMock = vi.fn((cmd: string) =>
  Object.assign(
    Promise.resolve({
      stdout: cmd === "plutil" ? SIMCTL_LISTAPPS_JSON : "(simctl plist)",
      stderr: "",
    }),
    { child: { stdin: { end: () => undefined } } }
  )
);
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  const { promisify } = await vi.importActual<typeof import("node:util")>("node:util");
  return {
    ...actual,
    execFile: Object.assign(() => undefined, {
      [promisify.custom]: (cmd: string) => execFileMock(cmd),
    }),
  };
});

// Real `pm list packages` output ends lines with `\r\n` before API 24.
const PM_OUTPUT: Record<string, string> = {
  "pm list packages -3": "package:com.example.app\r\npackage:com.android.chrome\r\n",
  "pm list packages -s": "package:com.android.settings\r\n",
};
const shellCalls: string[] = [];
vi.mock("../src/utils/adb", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/adb")>()),
  adbShell: vi.fn(async (_serial: string, cmd: string) => {
    shellCalls.push(cmd);
    return PM_OUTPUT[cmd] ?? "";
  }),
  isAndroidTv: vi.fn(async () => false),
}));
vi.mock("../src/utils/ios-devices", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/ios-devices")>()),
  isTvOsSimulator: vi.fn(async () => false),
}));

import { listAppsTool } from "../src/tools/list-apps";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";

const IOS_UDID = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const ANDROID_SERIAL = "emulator-5554";

beforeEach(() => {
  shellCalls.length = 0;
  __resetDepCacheForTests();
  __primeDepCacheForTests(["xcrun", "adb"]);
});

describe("list-apps", () => {
  it("lists only user apps on an iOS simulator by default", async () => {
    const result = await listAppsTool.execute!({}, { udid: IOS_UDID });
    expect(result.apps).toEqual([
      { bundleId: "com.example.app", name: "Example", version: "1.2.0", system: false },
    ]);
  });

  it("adds system apps on an iOS simulator with includeSystem", async () => {
    const result = await listAppsTool.execute!({}, { udid: IOS_UDID, includeSystem: true });
    expect(result.apps.map((app) => [app.bundleId, app.name, app.system])).toEqual([
      ["com.apple.Preferences", "Settings", true],
      ["com.example.app", "Example", false],
    ]);
  });

  it("lists third-party packages on Android without asking for system ones", async () => {
    const result = await listAppsTool.execute!({}, { udid: ANDROID_SERIAL });
    expect(shellCalls).toEqual(["pm list packages -3"]);
    expect(result.apps).toEqual([
      { bundleId: "com.android.chrome", system: false },
      { bundleId: "com.example.app", system: false },
    ]);
  });

  it("marks Android system packages with includeSystem", async () => {
    const result = await listAppsTool.execute!({}, { udid: ANDROID_SERIAL, includeSystem: true });
    expect(result.apps).toContainEqual({ bundleId: "com.android.settings", system: true });
    expect(result.apps).toHaveLength(3);
  });
});

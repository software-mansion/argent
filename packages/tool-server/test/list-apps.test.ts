import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getFailureSignal } from "@argent/registry";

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

function idleStdin() {
  return Object.assign(new EventEmitter(), { end: (): void => undefined });
}

const execFileMock = vi.fn((cmd: string) =>
  Object.assign(
    Promise.resolve({
      stdout: cmd === "plutil" ? SIMCTL_LISTAPPS_JSON : "(simctl plist)",
      stderr: "",
    }),
    { child: { stdin: idleStdin() } }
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

  it("tells the caller to boot a shut-down iOS simulator", async () => {
    execFileMock.mockImplementationOnce(() =>
      Object.assign(
        Promise.reject(
          Object.assign(new Error("Command failed: xcrun simctl listapps"), {
            stderr: "Unable to lookup in current state: Shutdown\n",
          })
        ),
        { child: { stdin: idleStdin() } }
      )
    );
    const error = await listAppsTool.execute!({}, { udid: IOS_UDID }).catch((err) => err);
    expect(error.message).toContain("Boot the simulator first");
    expect(getFailureSignal(error)?.error_code).toBe("IOS_LIST_APPS_FAILED");
  });

  it("fails cleanly when plutil exits before reading the listing", async () => {
    const stdin = Object.assign(new EventEmitter(), {
      end: () => {
        setImmediate(() =>
          stdin.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }))
        );
      },
    });
    const exited = Object.assign(new Error("Command failed: plutil"), {
      code: 1,
      stderr: "<stdin>: Property List error\n",
    });
    execFileMock
      .mockImplementationOnce(() =>
        Object.assign(Promise.resolve({ stdout: "(simctl plist)", stderr: "" }), {
          child: { stdin: idleStdin() },
        })
      )
      .mockImplementationOnce(() =>
        Object.assign(new Promise<never>((_, reject) => setTimeout(() => reject(exited), 10)), {
          child: { stdin },
        })
      );
    const error = await listAppsTool.execute!({}, { udid: IOS_UDID }).catch((err) => err);
    expect(error.message).toContain("Property List error");
    expect(getFailureSignal(error)?.failure_stage).toBe("ios_list_apps_plutil");
  });

  it("marks Android system packages with includeSystem", async () => {
    const result = await listAppsTool.execute!({}, { udid: ANDROID_SERIAL, includeSystem: true });
    expect(result.apps).toContainEqual({ bundleId: "com.android.settings", system: true });
    expect(result.apps).toHaveLength(3);
  });
});

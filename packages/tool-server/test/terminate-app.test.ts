import { beforeEach, describe, expect, it, vi } from "vitest";

type Cb = (err: Error | null, out: { stdout: string; stderr: string }) => void;
let execFailure: { message: string; stderr: string; killed?: boolean } | null = null;
const execFileMock = vi.fn((_cmd: string, _args: readonly string[], opts: unknown, cb?: Cb) => {
  const callback = (typeof opts === "function" ? opts : cb!) as Cb;
  if (!execFailure) return callback(null, { stdout: "", stderr: "" });
  const err = Object.assign(new Error(execFailure.message), {
    stderr: execFailure.stderr,
    killed: execFailure.killed ?? false,
  });
  callback(err, { stdout: "", stderr: execFailure.stderr });
});
vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return { ...actual, execFile: (...args: unknown[]) => (execFileMock as any)(...args) };
});

const shellCalls: string[] = [];
vi.mock("../src/utils/adb", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/adb")>()),
  adbShell: vi.fn(async (_serial: string, cmd: string) => {
    shellCalls.push(cmd);
    return "";
  }),
}));

// The Vega branch terminates with the on-device `vlcm`, through vega-apps.
const vegaCalls: Array<[string, string]> = [];
let vegaFailure: Error | null = null;
let vegaInstalled = true;
vi.mock("../src/utils/vega-apps", () => ({
  vegaTerminateApp: vi.fn(async (serial: string, appId: string) => {
    vegaCalls.push([serial, appId]);
    if (vegaFailure) throw vegaFailure;
    return vegaInstalled;
  }),
}));
vi.mock("../src/utils/vega-vvd", () => ({ discoverVegaConsolePort: async () => 5554 }));

import { terminateAppTool } from "../src/tools/terminate-app";
import { UnsupportedOperationError } from "../src/utils/capability";
import { SIMCTL_KILL_SIGNAL } from "../src/utils/simctl-config";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";

const IOS_UDID = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const BUNDLE_ID = "com.example.app";
// Real `xcrun simctl terminate` stderr for an app that is not running or not installed.
const NOTHING_TO_TERMINATE =
  "An error was encountered processing the command (domain=NSPOSIXErrorDomain, code=3):\n" +
  "Simulator device failed to terminate com.example.app.\n" +
  "found nothing to terminate\nUnderlying error (domain=NSPOSIXErrorDomain, code=3):\n" +
  '\tThe request to terminate "com.example.app" failed. found nothing to terminate';

const VEGA_SERIAL = "amazon-4a27df03c9777152";

const run = (udid: string) => terminateAppTool.execute!({}, { udid, bundleId: BUNDLE_ID });

beforeEach(() => {
  execFailure = null;
  vegaFailure = null;
  vegaInstalled = true;
  execFileMock.mockClear();
  shellCalls.length = 0;
  vegaCalls.length = 0;
  __resetDepCacheForTests();
  __primeDepCacheForTests(["xcrun", "sim-remote", "adb", "vega-bridge"]);
});

describe("terminate-app", () => {
  it("force-stops an Android app without relaunching it", async () => {
    await expect(run("emulator-5554")).resolves.toEqual({ terminated: true, bundleId: BUNDLE_ID });
    expect(shellCalls).toEqual([`am force-stop '${BUNDLE_ID}'`]);
  });

  it("runs simctl terminate on an iOS simulator without relaunching it", async () => {
    await expect(run(IOS_UDID)).resolves.toEqual({ terminated: true, bundleId: BUNDLE_ID });
    expect(execFileMock.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
      ["xcrun", ["simctl", "terminate", IOS_UDID, BUNDLE_ID]],
    ]);
  });

  it("bounds the local simctl terminate like restart-app does", async () => {
    await run(IOS_UDID);
    expect(execFileMock.mock.calls[0]![2]).toEqual({
      timeout: 15_000,
      killSignal: SIMCTL_KILL_SIGNAL,
    });
  });

  it("fails with a timeout when simctl terminate is killed, not as not running", async () => {
    // A killed simctl may have printed the not-running text before it hung.
    execFailure = {
      message: "Command failed: xcrun simctl terminate",
      stderr: NOTHING_TO_TERMINATE,
      killed: true,
    };
    const err = await run(IOS_UDID).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      `Terminating iOS app ${BUNDLE_ID} on ${IOS_UDID} did not finish within 15s.`
    );
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.IOS_TERMINATE_APP_FAILED,
      failure_stage: "ios_terminate_app_simctl_terminate",
      error_kind: "timeout",
    });
  });

  it("runs simctl terminate over sim-remote with the remote: prefix stripped", async () => {
    await expect(run(`remote:${IOS_UDID}`)).resolves.toEqual({
      terminated: true,
      bundleId: BUNDLE_ID,
    });
    expect(execFileMock.mock.calls.map(([cmd, args]) => [cmd, args])).toEqual([
      ["sim-remote", ["simctl", "terminate", IOS_UDID, BUNDLE_ID]],
    ]);
  });

  it.each([
    ["iOS", IOS_UDID],
    ["ios-remote", `remote:${IOS_UDID}`],
  ])("reports terminated: false on %s when there is nothing to terminate", async (_name, udid) => {
    execFailure = {
      message: "Command failed: xcrun simctl terminate",
      stderr: NOTHING_TO_TERMINATE,
    };
    await expect(run(udid)).resolves.toEqual({ terminated: false, bundleId: BUNDLE_ID });
  });

  it("terminates the app on the VVD's emulator transport", async () => {
    await expect(run(VEGA_SERIAL)).resolves.toEqual({
      terminated: true,
      bundleId: BUNDLE_ID,
    });
    expect(vegaCalls).toEqual([["emulator-5554", BUNDLE_ID]]);
  });

  it("terminates the app on a vega- device's own serial", async () => {
    await expect(run("vega-192.168.1.20:5555")).resolves.toEqual({
      terminated: true,
      bundleId: BUNDLE_ID,
    });
    expect(vegaCalls).toEqual([["192.168.1.20:5555", BUNDLE_ID]]);
  });

  it("reports terminated: true on Vega when the app is not installed", async () => {
    vegaInstalled = false;
    await expect(run(VEGA_SERIAL)).resolves.toEqual({ terminated: true, bundleId: BUNDLE_ID });
  });

  it("propagates other Vega failures", async () => {
    vegaFailure = new Error("adb -s emulator-5554 shell failed: device offline");
    await expect(run(VEGA_SERIAL)).rejects.toThrow(/device offline/);
  });

  it.each([
    ["a physical iPhone", "00008110-000000000000001E"],
    ["a Chromium app", "chromium-cdp-9222"],
  ])("rejects %s as unsupported", async (_name, udid) => {
    await expect(run(udid)).rejects.toBeInstanceOf(UnsupportedOperationError);
    expect(execFileMock).not.toHaveBeenCalled();
  });

  it.each([
    ["iOS", IOS_UDID, /Command failed/],
    ["ios-remote", `remote:${IOS_UDID}`, /Unable to lookup in current state: Shutdown/],
  ])("propagates other simctl failures on %s", async (_name, udid, expected) => {
    execFailure = {
      message: "Command failed: xcrun simctl terminate",
      stderr:
        "An error was encountered processing the command (domain=com.apple.CoreSimulator.SimError, code=405):\n" +
        "Unable to lookup in current state: Shutdown",
    };
    await expect(run(udid)).rejects.toThrow(expected);
  });
});

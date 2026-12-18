/**
 * `reinstall-app` with `appUrl`: a leased Argent Cloud Android instance
 * downloads the APK itself. There is no file here to check before the
 * uninstall, so these tests are mostly about when `adb uninstall` may run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";

const PKG = "com.example.app";
const URL_OK = "https://ci.example/builds/7/app.apk?sig=s3cret";

/** The instance behind adb: package name to the directory `pm path` prints. */
const device = {
  installed: new Map<string, string>(),
  installs: 0,
  calls: [] as string[],
  /** The package service fails on this `pm path` call, counted from 1. */
  pathFailsAt: 0,
  pathCalls: 0,
  /** Runs during this `pm path` call, counted from 1. */
  onPath: null as null | ((call: number) => void),
};

function installOnDevice(pkg: string): void {
  device.installed.set(pkg, `/data/app/~~${++device.installs}==/${pkg}/base.apk`);
}

type AdbResult = { stdout: string; stderr: string };

// The fake instance sits behind the real runAdb/adbShell: only execFile is stubbed.
function fakeAdb(args: readonly string[]): AdbResult | Error {
  const [, , kind, ...rest] = args;
  device.calls.push([kind, ...rest].join(" "));
  if (kind === "uninstall") {
    if (device.installed.delete(rest[0]!)) return { stdout: "Success\n", stderr: "" };
    return Object.assign(new Error("Command failed: adb uninstall"), {
      code: 1,
      stdout: "Failure [DELETE_FAILED_INTERNAL_ERROR]\n",
      stderr: "",
    });
  }
  if (kind === "shell") {
    const serviceDown = () =>
      Object.assign(new Error(`Command failed: adb shell ${rest[0]}`), {
        code: 20,
        stdout: "",
        stderr: "cmd: Can't find service: package\n",
      });
    const path = /^pm path '(.+)'$/.exec(rest[0]!);
    if (path) {
      const call = ++device.pathCalls;
      device.onPath?.(call);
      if (call === device.pathFailsAt) return serviceDown();
      const dir = device.installed.get(path[1]!);
      // As `pm path` answers for a package that is not installed.
      if (!dir)
        return Object.assign(new Error("Command failed"), { code: 1, stdout: "", stderr: "" });
      return { stdout: `package:${dir}\n`, stderr: "" };
    }
    const list = /^pm list packages (-u )?'(.+)'$/.exec(rest[0]!);
    if (list) {
      const lines = [...device.installed.keys()].filter((pkg) => pkg.includes(list[2]!));
      return { stdout: lines.map((pkg) => `package:${pkg}\n`).join(""), stderr: "" };
    }
  }
  throw new Error(`unexpected adb ${args.join(" ")}`);
}

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (
      _cmd: string,
      args: readonly string[],
      opts: unknown,
      cb?: (err: Error | null, out: AdbResult) => void
    ) => {
      const callback = typeof opts === "function" ? opts : cb!;
      const result = fakeAdb(args);
      if (result instanceof Error) {
        const e = result as Error & AdbResult;
        callback(e, { stdout: e.stdout, stderr: e.stderr });
      } else callback(null, result);
    },
  };
});
vi.mock("../src/utils/android-binary", () => ({
  resolveAndroidBinary: vi.fn(async (name: "adb" | "emulator") => name),
  __resetAndroidBinaryCacheForTesting: () => {},
}));
vi.mock("../src/utils/check-deps", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/utils/check-deps")>()),
  ensureDeps: vi.fn(async () => {}),
}));

import { reinstallAppTool } from "../src/tools/reinstall-app";
import { forgetCloudAndroidAccess } from "../src/utils/cloud-android/access";
import {
  __reopenCloudAndroidForTesting,
  __setCloudAndroidAdbForTesting,
  __setCloudAndroidCliForTesting,
  leaseCloudAndroidEmulator,
  releaseCloudAndroidLeases,
  type UrlInstall,
} from "../src/utils/cloud-android/leases";
import { scopeCloudMarkers } from "./helpers/cloud-markers";
import { fakeCloudCli, type FakeCloudCli } from "./helpers/fake-cloud-cli";
import { startFakeCloudRouter, type FakeCloudRouter } from "./helpers/fake-cloud-router";

scopeCloudMarkers();

let router: FakeCloudRouter;
let client: FakeCloudCli;
let serial: string;
/** The package of the APK at the URL, as the instance would install it. */
let apkPackage: string;

const refused = (output: string, message = "the package manager refused the app"): UrlInstall => ({
  installed: false,
  output,
  message,
});

const reinstall = (params: Record<string, unknown>, signal?: AbortSignal) =>
  reinstallAppTool.execute!(
    {},
    { udid: serial, bundleId: PKG, ...params } as never,
    {
      signal,
    } as never
  );

const uninstalls = () => device.calls.filter((call) => call.startsWith("uninstall"));
const installs = () => client.calls.filter((call) => call.startsWith("install lease-1"));

beforeEach(async () => {
  __reopenCloudAndroidForTesting();
  router = await startFakeCloudRouter();
  process.env.ARGENT_CLOUD_URL = router.url;
  process.env.ARGENT_CLOUD_API_KEY = "invited-android-only";
  forgetCloudAndroidAccess();
  __setCloudAndroidAdbForTesting({
    readPublicKey: async () => "QUFBQQ== user@host",
    connect: async () => {},
    disconnect: async () => {},
    state: async () => "device",
    bootCompleted: async () => true,
    disconnectOrphan: async () => {},
  });
  client = fakeCloudCli();
  __setCloudAndroidCliForTesting(client.cli);
  serial = (await leaseCloudAndroidEmulator({ timeoutMs: 10_000 }))!.serial;
  apkPackage = PKG;
  client.installUrlHandler = () => {
    installOnDevice(apkPackage);
    return { installed: true, output: "Success", warnings: [] };
  };
  device.installed.clear();
  device.installs = 0;
  device.calls = [];
  device.pathFailsAt = 0;
  device.pathCalls = 0;
  device.onPath = null;
});

afterEach(async () => {
  await releaseCloudAndroidLeases();
  __setCloudAndroidAdbForTesting(null);
  __setCloudAndroidCliForTesting(null);
  delete process.env.ARGENT_CLOUD_URL;
  delete process.env.ARGENT_CLOUD_API_KEY;
  forgetCloudAndroidAccess();
  await router.close();
});

describe("reinstall-app from a URL on an Argent Cloud Android instance", () => {
  it("installs through the client by lease id, with the hash, when the app is not installed", async () => {
    const sha256 = "ab".repeat(32);
    await expect(reinstall({ appUrl: URL_OK, sha256 })).resolves.toEqual({
      reinstalled: true,
      bundleId: PKG,
    });
    expect(installs()).toEqual([`install lease-1 ${URL_OK} --sha256 ${sha256}`]);
    expect(device.installed.has(PKG)).toBe(true);
  });

  it("returns the client's warning of the install that stays", async () => {
    installOnDevice(PKG);
    const warning = "the app has no x86_64 native code; it runs through translation";
    client.installUrlHandler = () => {
      installOnDevice(PKG);
      return { installed: true, output: "Success", warnings: [warning] };
    };
    await expect(reinstall({ appUrl: URL_OK })).resolves.toEqual({
      reinstalled: true,
      bundleId: PKG,
      warning,
    });
  });

  it("installs over the installed app first, and uninstalls only after that worked", async () => {
    installOnDevice(PKG);
    const order: string[] = [];
    client.installUrlHandler = () => {
      order.push("install");
      installOnDevice(PKG);
      return { installed: true, output: "Success", warnings: [] };
    };
    await reinstall({ appUrl: URL_OK });
    const firstUninstall = device.calls.findIndex((call) => call.startsWith("uninstall"));
    expect(order).toEqual(["install", "install"]);
    expect(uninstalls()).toEqual([`uninstall ${PKG}`]);
    // One `pm path` before the trial install and one after it precede the uninstall.
    expect(device.calls.slice(0, firstUninstall)).toEqual([
      `shell pm list packages '${PKG}'`,
      `shell pm path '${PKG}'`,
      `shell pm path '${PKG}'`,
    ]);
  });

  it.each([
    ["a download that failed", refused("", "the download failed: 404 Not Found")],
    ["an APK for another ABI", refused("Failure [INSTALL_FAILED_NO_MATCHING_ABIS]")],
    [
      "an instance whose image does not fetch a URL",
      {
        ...refused("", "this instance's install service does not fetch a URL yet"),
        hint: "download the file and pass its path",
      },
    ],
    // The package manager does not say which installed package is newer.
    ["an older version", refused("Failure [INSTALL_FAILED_VERSION_DOWNGRADE]")],
    [
      "a signature conflict with another package",
      refused(
        "Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package com.example.app.other signatures do not match newer version; ignoring!]"
      ),
    ],
  ])("keeps the installed app when the instance refuses %s", async (_name, answer) => {
    installOnDevice(PKG);
    client.installUrlHandler = () => answer;
    const err = await reinstall({ appUrl: URL_OK }).catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.ANDROID_REINSTALL_INSTALL_FAILED);
    expect(String(err)).toContain(answer.installed ? "" : answer.message);
    expect(String(err)).toContain("Nothing was uninstalled");
    expect(String(err)).not.toContain("s3cret");
    expect(uninstalls()).toEqual([]);
    expect(device.installed.has(PKG)).toBe(true);
  });

  it("keeps the installed app when the APK at the URL is another package", async () => {
    installOnDevice(PKG);
    apkPackage = "com.example.other";
    const err = await reinstall({ appUrl: URL_OK }).catch((e: unknown) => e);
    expect(String(err)).toContain(`is not ${PKG}`);
    expect(String(err)).toContain("Nothing was uninstalled");
    expect(uninstalls()).toEqual([]);
    expect(installs()).toHaveLength(1);
  });

  it.each([1, 2])(
    "keeps the installed app when the package manager fails on `pm path` call %i",
    async (call) => {
      installOnDevice(PKG);
      apkPackage = "com.example.other";
      device.pathFailsAt = call;
      const err = await reinstall({ appUrl: URL_OK }).catch((e: unknown) => e);
      expect(String(err)).toContain("Can't find service: package");
      expect(String(err)).toContain("Nothing was uninstalled");
      expect(uninstalls()).toEqual([]);
      expect(device.installed.has(PKG)).toBe(true);
    }
  );

  it("does not uninstall for a call cancelled while the trial install is checked", async () => {
    installOnDevice(PKG);
    const controller = new AbortController();
    device.onPath = (call) => {
      if (call === 2) controller.abort(new Error("caller cancelled"));
    };
    const err = await reinstall({ appUrl: URL_OK }, controller.signal).catch((e: unknown) => e);
    expect(String(err)).toContain("caller cancelled");
    expect(uninstalls()).toEqual([]);
    expect(device.installed.has(PKG)).toBe(true);
  });

  it("says the app was uninstalled when the install after the uninstall throws", async () => {
    installOnDevice(PKG);
    let attempts = 0;
    const timeout = new Error("`argent cloud install` timed out");
    client.installUrlHandler = () => {
      if (++attempts === 2) throw timeout;
      installOnDevice(PKG);
      return { installed: true, output: "Success", warnings: [] };
    };
    const err = await reinstall({ appUrl: URL_OK }).catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.ANDROID_REINSTALL_INSTALL_FAILED);
    expect(String(err)).toContain("timed out");
    expect(String(err)).toContain(
      `${PKG} was uninstalled before this install, and whether it is on the device now is unknown`
    );
    expect((err as Error).cause).toBe(timeout);
  });

  it("uninstalls a build whose signature alone keeps the new one out, then installs", async () => {
    installOnDevice(PKG);
    client.installUrlHandler = () => {
      if (device.installed.has(PKG)) {
        return refused(
          `Failure [INSTALL_FAILED_UPDATE_INCOMPATIBLE: Existing package ${PKG} signatures do not match newer version; ignoring!]`
        );
      }
      installOnDevice(PKG);
      return { installed: true, output: "Success", warnings: [] };
    };
    await expect(reinstall({ appUrl: URL_OK })).resolves.toEqual({
      reinstalled: true,
      bundleId: PKG,
    });
    expect(uninstalls()).toEqual([`uninstall ${PKG}`]);
  });

  it("says the app is gone when the install after the uninstall fails", async () => {
    installOnDevice(PKG);
    let attempts = 0;
    client.installUrlHandler = () => {
      if (++attempts === 2) return refused("", "the connection to the install service was lost");
      installOnDevice(PKG);
      return { installed: true, output: "Success", warnings: [] };
    };
    const err = await reinstall({ appUrl: URL_OK }).catch((e: unknown) => e);
    expect(String(err)).toContain("the connection to the install service was lost");
    expect(String(err)).toContain(`${PKG} was uninstalled before this install and is gone`);
  });

  it("fails when the app was not installed and the APK at the URL is another package", async () => {
    apkPackage = "com.example.other";
    const err = await reinstall({ appUrl: URL_OK }).catch((e: unknown) => e);
    expect(String(err)).toContain(`is not ${PKG}`);
  });

  it("refuses, before any install or uninstall, a client that does not take a URL", async () => {
    installOnDevice(PKG);
    client.installTakesUrl = false;
    const err = await reinstall({ appUrl: URL_OK }).catch((e: unknown) => e);
    expect(String(err)).toMatch(/does not install from a URL yet.*Update Argent/);
    expect(installs()).toEqual([]);
    expect(device.calls).toEqual([]);
  });

  it.each([
    ["http://ci.example/app.apk?sig=s3cret", "must be an https:// URL"],
    ["https://bot:s3cret@ci.example/app.apk", "must not hold a user name or a password"],
    ["https://ci.example/s3cret/app.AAB?x=1", "only a single .apk"],
    ["/s3cret/app.apk", "is not a URL"],
  ])("refuses %s without asking the client or repeating the URL", async (appUrl, why) => {
    const err = await reinstall({ appUrl }).catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.TOOL_INPUT_INVALID);
    expect(String(err)).toContain(why);
    expect(String(err)).not.toContain("s3cret");
    expect(client.calls.filter((call) => call.startsWith("install"))).toEqual([]);
    expect(device.calls).toEqual([]);
  });

  it("refuses a URL for a device that is not a leased instance, and names appPath", async () => {
    const err = await reinstall({ udid: "emulator-5554", appUrl: URL_OK }).catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.TOOL_INPUT_INVALID);
    expect(String(err)).toMatch(/emulator-5554 is not one.*`appPath`.*Nothing was uninstalled/);
    expect(device.calls).toEqual([]);
  });

  it.each([
    [{ appUrl: URL_OK, appPath: "/tmp/app.apk" }, "not both"],
    [{}, "`appPath` is required"],
    [{ appPath: "/tmp/app.apk", sha256: "ab".repeat(32) }, "`sha256` goes with `appUrl`"],
  ])("refuses %j", async (params, why) => {
    const err = await reinstall(params).catch((e: unknown) => e);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.TOOL_INPUT_INVALID);
    expect(String(err)).toContain(why);
    expect(device.calls).toEqual([]);
  });
});

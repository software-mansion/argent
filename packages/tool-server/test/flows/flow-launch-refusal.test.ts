import { beforeEach, describe, expect, it, vi } from "vitest";

// The errors restart-app with `url` raises, as the launch step of an e2e test
// sees them: the ones raised before the stop must count as failures before
// anything was stopped, the ones after it must not. A stage renamed in the tool
// fails here.

type ExecCallback = (err: Error | null, out: { stdout: string; stderr: string }) => void;
type ExecReply = { stdout?: string; error?: Error & { stderr?: string } };

const exec = vi.hoisted(() => ({
  reply: (_cmd: string, _args: string[]): ExecReply => ({}),
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (cmd: string, args: string[], opts: unknown, cb?: ExecCallback) => {
      const callback = (typeof opts === "function" ? opts : cb) as ExecCallback;
      const { stdout = "", error } = exec.reply(cmd, args);
      callback(error ?? null, { stdout, stderr: error?.stderr ?? "" });
    },
  };
});

const adb = vi.hoisted(() => ({
  reply: (_cmd: string): string => "",
}));

vi.mock("../../src/utils/adb", async (importActual) => ({
  ...(await importActual<typeof import("../../src/utils/adb")>()),
  adbShell: vi.fn(async (_serial: string, cmd: string) =>
    cmd === "getprop ro.droidsim" ? "" : adb.reply(cmd)
  ),
}));

vi.mock("../../src/utils/ios-devices", () => ({
  isTvOsSimulator: vi.fn(async () => false),
}));

// Missing unless a case sets a path, so the simctl path runs.
const helper = vi.hoisted(() => ({ path: undefined as string | undefined }));

vi.mock("@argent/native-devtools-ios", async (importActual) => ({
  ...(await importActual<typeof import("@argent/native-devtools-ios")>()),
  simLauncherBinaryPath: () => {
    if (!helper.path) throw new Error("sim-launcher binary not found");
    return helper.path;
  },
}));

import { getFailureSignal } from "@argent/registry";
import type { NativeDevtoolsApi } from "../../src/blueprints/native-devtools";
import { failedBeforeActing } from "../../src/tools/flows/flow-run";
import { createRestartAppTool } from "../../src/tools/restart-app";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../../src/utils/check-deps";
import { __resetLaunchHelperForTests } from "../../src/utils/ios-launch-helper";

const SIM = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const EMULATOR = "emulator-5554";
const BUNDLE_ID = "dev.example.app";
const INSTALLED = `package:/data/app/${BUNDLE_ID}/base.apk\n`;
const HELPER = "/fake/sim-launcher";

const nativeApi = {
  isEnvSetup: () => true,
  socketPath: "/tmp/test.sock",
  ensureEnvReady: async () => {},
  getInitFailure: () => null,
  networkCaptureAfterLaunch: async () => undefined,
} as unknown as NativeDevtoolsApi;

async function restartError(udid: string, launchArgs?: string[]): Promise<Error> {
  const tool = createRestartAppTool({ resolveService: vi.fn(async () => nativeApi) } as never);
  try {
    await tool.execute!({}, { udid, bundleId: BUNDLE_ID, url: "myapp://x", launchArgs });
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected restart-app to fail");
}

/**
 * xcrun replies by the simctl verb or defaults domain in its arguments; the
 * launch helper, when `launcher` is given, replies with it.
 */
function xcrun(replies: Record<string, ExecReply>, launcher?: ExecReply): void {
  helper.path = launcher ? HELPER : undefined;
  exec.reply = (cmd, args) => {
    if (cmd === HELPER && launcher) return launcher;
    if (cmd === "plutil") {
      return replies.plutil ?? { stdout: JSON.stringify([{ CFBundleURLSchemes: ["myapp"] }]) };
    }
    if (cmd !== "xcrun") return {};
    const key = Object.keys(replies).find((k) => args.includes(k));
    return key ? replies[key]! : {};
  };
}

const CONTAINER = { get_app_container: { stdout: "/sims/dev.example.app.app\n" } };

function failed(message: string): ExecReply {
  return { error: Object.assign(new Error(message), { stderr: message }) };
}

/** A launch helper run that ends with `exit`, printing its JSON line with `code`. */
function helperExit(
  exit: number | null,
  code = "",
  extra: Record<string, unknown> = {}
): ExecReply {
  const stdout = code ? `${JSON.stringify({ ok: false, code, message: "x" })}\n` : "";
  return {
    error: Object.assign(new Error("Command failed"), { code: exit, stdout, stderr: "", ...extra }),
  };
}

// Android's output for the link, as the launch-app tests give it.
const ACTIVITY = (isDefault: boolean) =>
  "1 activities found:\n  Activity #0:\n" +
  `    priority=0 preferredOrder=0 match=0x208000 specificIndex=-1 isDefault=${isDefault}\n` +
  `    ActivityInfo:\n      name=${BUNDLE_ID}.Main\n      enabled=true exported=true directBootAware=false\n`;
const UNRESOLVED =
  "Starting: Intent { act=android.intent.action.VIEW dat=myapp://x }\n" +
  "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=myapp://x }\n";

function android(query: string, pmPath: string, amStart = "", resolved = ""): void {
  adb.reply = (cmd) =>
    cmd.startsWith("cmd package query-activities")
      ? query
      : cmd.startsWith("cmd package resolve-activity")
        ? resolved
        : cmd.startsWith("pm path")
          ? pmPath
          : cmd.startsWith("am start")
            ? amStart
            : "";
}

beforeEach(() => {
  helper.path = undefined;
  __resetLaunchHelperForTests();
  exec.reply = () => ({});
  adb.reply = () => "";
  __resetDepCacheForTests();
  __primeDepCacheForTests(["xcrun", "adb"]);
});

describe("restart-app url failures as the launch step reads them", () => {
  it.each([
    [
      "ios_launch_url_app_container",
      SIM,
      () => xcrun({ get_app_container: failed("CoreSimulator timed out") }),
    ],
    [
      "ios_launch_url_scheme_approval",
      SIM,
      () =>
        xcrun({
          ...CONTAINER,
          "com.apple.launchservices.schemeapproval": failed("defaults write failed"),
        }),
    ],
    [
      "ios_launch_url_info_plist",
      SIM,
      () => xcrun({ ...CONTAINER, plutil: failed("plutil: file is not a plist") }),
    ],
    [
      "ios_launch_url_helper_arguments",
      SIM,
      () => xcrun(CONTAINER, helperExit(2, "invalid_arguments")),
    ],
    [
      "ios_launch_url_helper_device_not_found",
      SIM,
      () => xcrun(CONTAINER, helperExit(3, "device_not_found")),
    ],
    [
      "ios_launch_url_helper_device_not_booted",
      SIM,
      () => xcrun(CONTAINER, helperExit(4, "device_not_booted")),
    ],
    [
      "ios_launch_url_helper_device_set_not_found",
      SIM,
      () => xcrun(CONTAINER, helperExit(7, "device_set_not_found")),
    ],
    ["android_restart_url_not_taken", EMULATOR, () => android(ACTIVITY(false), INSTALLED)],
    ["android_launch_url_not_installed", EMULATOR, () => android(ACTIVITY(false), "")],
    [
      "android_launch_url_several_activities",
      EMULATOR,
      () =>
        android(
          ACTIVITY(true) + ACTIVITY(true),
          INSTALLED,
          "",
          "android/com.android.internal.app.ResolverActivity\n"
        ),
    ],
  ])("counts %s as a failure before the stop", async (stage, udid, setup) => {
    setup();
    const err = await restartError(udid);

    expect(getFailureSignal(err)?.failure_stage).toBe(stage);
    expect(failedBeforeActing(err)).toBe(true);
  });

  it.each([
    [
      "the URL is refused (exit 2)",
      () => helperExit(2, "invalid_url"),
      undefined,
      "ios_launch_url_helper_invalid_url",
    ],
    [
      "the app is not installed (exit 5)",
      () => helperExit(5, "app_not_installed"),
      undefined,
      "ios_launch_url_helper_app_not_installed",
    ],
    [
      "launch arguments meet the fallback (exit 6)",
      () => helperExit(6, "core_simulator_unavailable"),
      ["-Flag"],
      "ios_launch_url_fallback_with_args",
    ],
  ])(
    "counts a launch helper refusal before the stop when %s",
    async (_case, reply, launchArgs, stage) => {
      xcrun(CONTAINER, reply());
      const err = await restartError(SIM, launchArgs);

      expect(getFailureSignal(err)?.failure_stage).toBe(stage);
      expect(failedBeforeActing(err)).toBe(true);
    }
  );

  it.each([
    [
      "ios_launch_url_simctl_openurl",
      SIM,
      () => xcrun({ ...CONTAINER, openurl: failed("cannot open myapp://x") }),
    ],
    ["ios_launch_url_helper_launch", SIM, () => xcrun(CONTAINER, helperExit(1, "launch_failed"))],
    [
      "ios_launch_url_helper_timeout",
      SIM,
      () => xcrun(CONTAINER, helperExit(null, "", { killed: true, signal: "SIGKILL" })),
    ],
    [
      "android_launch_url_unresolved",
      EMULATOR,
      () => android(ACTIVITY(true), INSTALLED, UNRESOLVED),
    ],
  ])(
    "counts %s, after the stop, as a failure that may have stopped the app",
    async (stage, udid, setup) => {
      setup();
      const err = await restartError(udid);

      expect(getFailureSignal(err)?.failure_stage).toBe(stage);
      expect(failedBeforeActing(err)).toBe(false);
    }
  );
});

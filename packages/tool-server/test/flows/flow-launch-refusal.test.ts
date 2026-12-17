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

import { getFailureSignal } from "@argent/registry";
import type { NativeDevtoolsApi } from "../../src/blueprints/native-devtools";
import { failedBeforeActing } from "../../src/tools/flows/flow-run";
import { createRestartAppTool } from "../../src/tools/restart-app";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../../src/utils/check-deps";

const SIM = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const EMULATOR = "emulator-5554";
const BUNDLE_ID = "dev.example.app";
const INSTALLED = `package:/data/app/${BUNDLE_ID}/base.apk\n`;

const nativeApi = {
  isEnvSetup: () => true,
  socketPath: "/tmp/test.sock",
  ensureEnvReady: async () => {},
  getInitFailure: () => null,
  networkCaptureAfterLaunch: async () => undefined,
} as unknown as NativeDevtoolsApi;

async function restartError(udid: string): Promise<Error> {
  const tool = createRestartAppTool({ resolveService: vi.fn(async () => nativeApi) } as never);
  try {
    await tool.execute!({}, { udid, bundleId: BUNDLE_ID, url: "myapp://x" });
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected restart-app to fail");
}

/** xcrun replies by the simctl verb or defaults domain in its arguments. */
function xcrun(replies: Record<string, ExecReply>): void {
  exec.reply = (cmd, args) => {
    if (cmd === "plutil") return { stdout: JSON.stringify([{ CFBundleURLSchemes: ["myapp"] }]) };
    if (cmd !== "xcrun") return {};
    const key = Object.keys(replies).find((k) => args.includes(k));
    return key ? replies[key]! : {};
  };
}

const CONTAINER = { get_app_container: { stdout: "/sims/dev.example.app.app\n" } };

function failed(message: string): ExecReply {
  return { error: Object.assign(new Error(message), { stderr: message }) };
}

// Android's output for the link, as the launch-app tests give it.
const ACTIVITY = (isDefault: boolean) =>
  "1 activities found:\n  Activity #0:\n" +
  `    priority=0 preferredOrder=0 match=0x208000 specificIndex=-1 isDefault=${isDefault}\n` +
  `    ${BUNDLE_ID}/.Main\n`;
const UNRESOLVED =
  "Starting: Intent { act=android.intent.action.VIEW dat=myapp://x }\n" +
  "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=myapp://x }\n";

function android(query: string, pmPath: string, amStart = ""): void {
  adb.reply = (cmd) =>
    cmd.startsWith("cmd package query-activities")
      ? query
      : cmd.startsWith("pm path")
        ? pmPath
        : cmd.startsWith("am start")
          ? amStart
          : "";
}

beforeEach(() => {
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
    ["android_restart_url_not_taken", EMULATOR, () => android(ACTIVITY(false), INSTALLED)],
    ["android_launch_url_not_installed", EMULATOR, () => android(ACTIVITY(false), "")],
  ])("counts %s as a failure before the stop", async (stage, udid, setup) => {
    setup();
    const err = await restartError(udid);

    expect(getFailureSignal(err)?.failure_stage).toBe(stage);
    expect(failedBeforeActing(err)).toBe(true);
  });

  it.each([
    [
      "ios_launch_url_simctl_openurl",
      SIM,
      () => xcrun({ ...CONTAINER, openurl: failed("cannot open myapp://x") }),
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

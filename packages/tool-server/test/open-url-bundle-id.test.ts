import { beforeEach, describe, expect, it, vi } from "vitest";

// `open-url` with `bundleId` on a local simulator and on Android: the URL goes
// to that app the way `launch-app` with `url` sends it, and a running app keeps
// running. An app that does not take the URL is refused before anything
// reaches it.
// Without `bundleId` the tool keeps routing through the system.

type ExecCallback = (err: Error | null, out: { stdout: string; stderr: string }) => void;

const exec = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[] }>,
  schemes: [] as string[],
  /** The app has a process before the URL. */
  running: false,
  /** Reading the app's Info.plist fails. */
  plistFails: false,
  /** The app is not installed. */
  missing: false,
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (cmd: string, args: string[], opts: unknown, cb?: ExecCallback) => {
      const callback = (typeof opts === "function" ? opts : cb) as ExecCallback;
      exec.calls.push({ cmd, args });
      if (cmd === HELPER_PATH) {
        if (helper.refusal)
          callback(Object.assign(new Error("exit 2"), { code: 2, stdout: helper.refusal }), {
            stdout: helper.refusal,
            stderr: "",
          });
        else callback(null, { stdout: '{"ok":true,"pid":42}\n', stderr: "" });
        return;
      }
      if (cmd === "xcrun" && args.includes("get_app_container") && exec.missing) {
        callback(new Error("Failed to get the app container: No such file or directory"), {
          stdout: "",
          stderr: "",
        });
        return;
      }
      if (cmd === "plutil" && exec.plistFails) {
        callback(new Error("plutil: file is corrupt"), { stdout: "", stderr: "" });
        return;
      }
      let stdout = "";
      if (cmd === "xcrun" && args.includes("get_app_container")) stdout = "/sims/app.app\n";
      if (cmd === "plutil") stdout = JSON.stringify([{ CFBundleURLSchemes: exec.schemes }]);
      if (cmd === "xcrun" && args.includes("launchctl") && exec.running)
        stdout = `4242\t0\tUIKitApplication:${APP}[1a2b][rb-legacy]\n`;
      callback(null, { stdout, stderr: "" });
    },
  };
});

const HELPER_PATH = "/fake/sim-launcher";
// Missing by default, so the simctl path runs; the launch helper test sets it.
const helper = vi.hoisted(() => ({ present: false, refusal: "" }));

vi.mock("@argent/native-devtools-ios", async (importActual) => ({
  ...(await importActual<typeof import("@argent/native-devtools-ios")>()),
  simLauncherBinaryPath: () => {
    if (!helper.present) throw new Error("sim-launcher binary not found");
    return "/fake/sim-launcher";
  },
}));

const simRemote = vi.hoisted(() => ({ opened: [] as string[] }));
vi.mock("../src/utils/sim-remote", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/sim-remote")>()),
  simctlOpenUrl: vi.fn(async (_udid: string, url: string) => {
    simRemote.opened.push(url);
  }),
}));

vi.mock("../src/utils/ios-devices", () => ({
  isTvOsSimulator: vi.fn(async () => false),
}));

const adb = vi.hoisted(() => ({
  calls: [] as string[],
  reply: "Status: ok\n",
  /** What query-activities and resolve-activity print for the link. */
  activities: "",
  resolved: "",
  apksim: false,
  missing: false,
}));

vi.mock("../src/utils/adb", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/adb")>()),
  adbShell: vi.fn(async (_serial: string, cmd: string) => {
    // The apksim check: a read, kept out of the commands the device ran.
    if (cmd === "getprop ro.droidsim") return adb.apksim ? "1\n" : "";
    adb.calls.push(cmd);
    if (cmd.startsWith("pm path ")) return adb.missing ? "" : "package:/data/app/base.apk\n";
    if (cmd.startsWith("cmd package query-activities ")) return adb.activities;
    if (cmd.startsWith("cmd package resolve-activity ")) return adb.resolved;
    return adb.reply;
  }),
  runAdb: vi.fn(async (args: string[]) => {
    adb.calls.push(args.join(" "));
    return { stdout: "argent-am-start-exit:0\n", stderr: "" };
  }),
}));

// The one read of an "Open in" prompt, after the in-front check found the app not in front.
const prompt = vi.hoisted(() => ({
  shown: undefined as { title?: string; buttons: string[] } | undefined,
  reads: 0,
}));
vi.mock("../src/tools/open-url/pending-alert", async (importActual) => ({
  ...(await importActual<typeof import("../src/tools/open-url/pending-alert")>()),
  readPendingOpenPrompt: vi.fn(async () => {
    prompt.reads++;
    return prompt.shown;
  }),
}));

// The in-front check reads the accessibility service; record the hold it is given.
vi.mock("../src/utils/ios-url-launch", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/ios-url-launch")>()),
  assertIosUrlLaunchInFront: vi.fn(async () => {}),
}));

import { FAILURE_CODES, getFailureSignal, type Registry } from "@argent/registry";
import type { NativeDevtoolsApi } from "../src/blueprints/native-devtools";
import { createOpenUrlTool } from "../src/tools/open-url";
import { iosRemoteImpl } from "../src/tools/open-url/platforms/ios-remote";
import { assertIosUrlLaunchInFront } from "../src/utils/ios-url-launch";
import { PENDING_ALERT_NOTE } from "../src/tools/open-url/pending-alert";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";
import { __resetLaunchHelperForTests } from "../src/utils/ios-launch-helper";
import { URL_NOT_ACCEPTED_STAGES, sendAsWritten } from "../src/tools/flows/flow-run";
import { InvalidToolInputError } from "../src/utils/capability";

const SIM = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const EMULATOR = "emulator-5554";
const APP = "dev.example.app";

const nativeApi = {
  isEnvSetup: () => true,
  socketPath: "/tmp/test.sock",
  ensureEnvReady: async () => {},
  getInitFailure: () => null,
  networkCaptureAfterLaunch: async () => undefined,
} as unknown as NativeDevtoolsApi;

const tool = createOpenUrlTool({
  resolveService: vi.fn(async () => nativeApi),
} as unknown as Registry);
const open = (params: Record<string, unknown>) => tool.execute!({}, params as never);

/** The simctl subcommands run, without device lookups, defaults writes, and process lists. */
function simctl(): string[] {
  return exec.calls
    .filter(({ cmd, args }) => cmd === "xcrun" && args[0] === "simctl")
    .map(({ args }) => (args[1] === "--set" ? args[3]! : args[1]!))
    .filter((sub) => sub !== "list" && sub !== "spawn");
}

/** How the URL reached the app, as the in-front check got it: it decides the hold. */
const holdGiven = () => vi.mocked(assertIosUrlLaunchInFront).mock.calls[0]?.[5];

async function failure(call: Promise<unknown>): Promise<Error> {
  try {
    await call;
  } catch (err) {
    return err as Error;
  }
  throw new Error("expected the call to fail");
}

beforeEach(() => {
  exec.calls.length = 0;
  exec.schemes = [];
  exec.running = false;
  exec.plistFails = false;
  exec.missing = false;
  adb.calls.length = 0;
  adb.reply = "Status: ok\n";
  adb.activities = "";
  adb.resolved = "";
  adb.apksim = false;
  adb.missing = false;
  helper.present = false;
  helper.refusal = "";
  __resetLaunchHelperForTests();
  prompt.shown = undefined;
  prompt.reads = 0;
  vi.mocked(assertIosUrlLaunchInFront).mockReset();
  vi.mocked(assertIosUrlLaunchInFront).mockResolvedValue(undefined);
  __resetDepCacheForTests();
  __primeDepCacheForTests(["xcrun", "adb"]);
});

describe("open-url with bundleId and a URL with no scheme", () => {
  it.each([
    ["an iOS simulator", SIM],
    ["Android", EMULATOR],
  ])("is refused on %s before anything runs", async (_n, udid) => {
    const err = await failure(open({ udid, url: "no-scheme", bundleId: APP }));

    expect(err).toBeInstanceOf(InvalidToolInputError);
    expect(err.message).toContain("has no scheme");
    expect(simctl()).toEqual([]);
    expect(adb.calls).toEqual([]);
  });
});

describe("open-url with bundleId on an iOS simulator", () => {
  it("delivers the URL through the launch helper with the launch env and no terminate", async () => {
    helper.present = true;
    exec.schemes = ["myapp"];

    const res = await open({ udid: SIM, url: "myapp://orders/7", bundleId: APP });

    expect(res).toEqual({ opened: true, url: "myapp://orders/7" });
    const runs = exec.calls.filter(({ cmd }) => cmd === HELPER_PATH).map(({ args }) => args);
    expect(runs).toHaveLength(1);
    expect(runs[0]).not.toContain("--terminate");
    expect(runs[0]).toEqual(
      expect.arrayContaining([
        "--bundle-id",
        APP,
        "--env",
        "NATIVE_DEVTOOLS_IOS_CDP_SOCKET=/tmp/test.sock",
      ])
    );
    expect(simctl()).toEqual(["get_app_container"]);
    // The helper got the app's bundle id: nothing routed, so no hold.
    expect(holdGiven()).toEqual({ byHelper: true });
  });

  it("refuses a URL the launch helper does not take, as an input error the e2e runner can run as written", async () => {
    helper.present = true;
    helper.refusal = '{"code":"invalid_url","message":"not a URL","ok":false}\n';
    exec.schemes = ["myapp"];

    const err = await failure(open({ udid: SIM, url: "myapp://a b", bundleId: APP }));

    expect([...URL_NOT_ACCEPTED_STAGES]).toContain(getFailureSignal(err)?.failure_stage);
    expect(simctl()).toEqual(["get_app_container"]);
  });

  it("without the launch helper approves the scheme for the app, opens the URL with no stop, and holds the running app in front", async () => {
    exec.schemes = ["myapp"];
    exec.running = true;

    const res = await open({ udid: SIM, url: "myapp://orders/7", bundleId: APP });

    expect(res).toEqual({ opened: true, url: "myapp://orders/7" });
    // The approval names the app, so the system shows no "Open in" prompt.
    const approval =
      exec.calls.find(({ args }) => args.includes("com.apple.launchservices.schemeapproval"))
        ?.args ?? [];
    expect(approval.slice(-3)).toEqual([
      "com.apple.CoreSimulator.CoreSimulatorBridge-->myapp",
      "-string",
      APP,
    ]);
    expect(simctl()).toEqual(["get_app_container", "openurl"]);
    expect(holdGiven()).toEqual({ byHelper: false, ranBefore: { apps: new Set([APP]) } });
  });

  describe("when the in-front check finds the app not in front", () => {
    const OPEN_IN = { title: "Open in “App”?", buttons: ["Cancel", "Open"] };
    const notRunning = new Error(`${APP} was not running after opening the URL`);

    it.each([
      ["fails", () => vi.mocked(assertIosUrlLaunchInFront).mockRejectedValue(notRunning)],
      [
        "finds an alert over the app",
        () =>
          vi
            .mocked(assertIosUrlLaunchInFront)
            .mockResolvedValue("A system alert is showing over the app."),
      ],
    ])(
      "without the helper reports an Open in prompt as a plain open-url does, when the check %s",
      async (_n, arrange) => {
        exec.schemes = ["myapp"];
        prompt.shown = OPEN_IN;
        arrange();

        const res = await open({ udid: SIM, url: "myapp://orders/7", bundleId: APP });

        expect(res).toEqual({
          opened: false,
          url: "myapp://orders/7",
          note: PENDING_ALERT_NOTE,
          pendingAlert: OPEN_IN,
        });
      }
    );

    it("without the helper keeps the check's error when no Open in prompt shows", async () => {
      exec.schemes = ["myapp"];
      vi.mocked(assertIosUrlLaunchInFront).mockRejectedValue(notRunning);

      expect(await failure(open({ udid: SIM, url: "myapp://orders/7", bundleId: APP }))).toBe(
        notRunning
      );
      expect(prompt.reads).toBe(1);
    });

    it("through the helper keeps the check's error and reads no prompt, as none can hold the URL", async () => {
      helper.present = true;
      exec.schemes = ["myapp"];
      prompt.shown = OPEN_IN;
      vi.mocked(assertIosUrlLaunchInFront).mockRejectedValue(notRunning);

      expect(await failure(open({ udid: SIM, url: "myapp://orders/7", bundleId: APP }))).toBe(
        notRunning
      );
      expect(prompt.reads).toBe(0);
    });

    it("reads no prompt when the app came to the front", async () => {
      exec.schemes = ["myapp"];
      prompt.shown = OPEN_IN;

      expect(await open({ udid: SIM, url: "myapp://orders/7", bundleId: APP })).toEqual({
        opened: true,
        url: "myapp://orders/7",
      });
      expect(prompt.reads).toBe(0);
    });
  });

  it("returns the in-front check's note, when a system alert shows over the app", async () => {
    helper.present = true;
    exec.schemes = ["myapp"];
    vi.mocked(assertIosUrlLaunchInFront).mockResolvedValueOnce("A system alert covers the app.");

    const res = await open({ udid: SIM, url: "myapp://orders/7", bundleId: APP });

    expect(res).toEqual({
      opened: true,
      url: "myapp://orders/7",
      note: "A system alert covers the app.",
    });
  });

  it("refuses an app that does not declare the scheme before opening anything", async () => {
    exec.schemes = ["other"];

    const err = await failure(open({ udid: SIM, url: "myapp://orders/7", bundleId: APP }));

    expect(err.message).toContain(`${APP} does not declare the URL scheme 'myapp'`);
    expect([...URL_NOT_ACCEPTED_STAGES]).toContain(getFailureSignal(err)?.failure_stage);
    expect(simctl()).toEqual(["get_app_container"]);
    expect(assertIosUrlLaunchInFront).not.toHaveBeenCalled();
  });

  it("fails for an app that is not installed, so a routed e2e step runs as written", async () => {
    exec.missing = true;

    const err = await failure(open({ udid: SIM, url: "myapp://orders/7", bundleId: APP }));

    expect(err.message).toContain(`${APP} is not installed`);
    expect(sendAsWritten(err)).toBe(true);
    expect(simctl()).toEqual(["get_app_container"]);
  });

  it("fails with open-url's own code when the app's URL schemes cannot be read", async () => {
    exec.plistFails = true;

    const err = await failure(open({ udid: SIM, url: "myapp://orders/7", bundleId: APP }));

    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.IOS_OPEN_URL_FAILED,
      failure_stage: "ios_launch_url_info_plist",
    });
    expect(sendAsWritten(err)).toBe(false);
    expect(simctl()).toEqual(["get_app_container"]);
  });

  it("opens an https URL through the system's routing, with no hold for an app that did not run", async () => {
    helper.present = true;

    await open({ udid: SIM, url: "https://example.com/x", bundleId: APP });

    expect(simctl()).toEqual(["get_app_container", "openurl"]);
    expect(exec.calls.some(({ cmd }) => cmd === HELPER_PATH)).toBe(false);
    expect(holdGiven()).toEqual({ byHelper: false });
  });
});

describe("open-url with bundleId on Android", () => {
  it("sends a VIEW intent scoped to the package, with no force-stop", async () => {
    const res = await open({ udid: EMULATOR, url: "myapp://orders/7?a=1&b=2", bundleId: APP });

    expect(res).toEqual({ opened: true, url: "myapp://orders/7?a=1&b=2" });
    expect(adb.calls).toEqual([
      `cmd package query-activities -a android.intent.action.VIEW -d 'myapp://orders/7?a=1&b=2' '${APP}'; true`,
      `am start -W -a android.intent.action.VIEW -d 'myapp://orders/7?a=1&b=2' '${APP}' 2>&1 || true`,
    ]);
  });

  it("passes with no note when Android brought the app's task to the front", async () => {
    // A singleTask or singleTop activity gets the link in onNewIntent.
    adb.reply =
      "Warning: Activity not started, its current task has been brought to the front\nStatus: ok\n";

    const res = await open({ udid: EMULATOR, url: "myapp://orders/7", bundleId: APP });

    expect(res).toEqual({ opened: true, url: "myapp://orders/7" });
  });

  it("passes with a note when Android's launch wait ended first", async () => {
    adb.reply = "Status: timeout\n";

    const res = await open({ udid: EMULATOR, url: "myapp://orders/7", bundleId: APP });

    expect(res).toMatchObject({ opened: true, note: expect.stringContaining("Status: timeout") });
  });

  it("fails with open-url's own code when Android shows a chooser", async () => {
    adb.reply = "Status: ok\nActivity: android/com.android.internal.app.ResolverActivity\n";

    const err = await failure(open({ udid: EMULATOR, url: "myapp://orders/7", bundleId: APP }));

    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.ANDROID_OPEN_URL_FAILED,
      failure_stage: "android_launch_url_chooser",
    });
  });

  it("refuses before sending the intent when Android would show a chooser", async () => {
    const match = (index: number, activity: string) =>
      `  Activity #${index}:\n    priority=0 preferredOrder=0 match=0x208000 specificIndex=-1 isDefault=true\n` +
      `    ActivityInfo:\n      name=${APP}${activity}\n      enabled=true exported=true directBootAware=false\n`;
    adb.activities = `2 activities found:\n${match(0, ".DualA")}${match(1, ".DualB")}`;
    adb.resolved = "android/com.android.internal.app.ResolverActivity\n";

    const err = await failure(open({ udid: EMULATOR, url: "myapp://orders/7", bundleId: APP }));

    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.ANDROID_OPEN_URL_FAILED,
      failure_stage: "android_launch_url_several_activities",
    });
    expect(adb.calls.some((cmd) => cmd.startsWith("am start"))).toBe(false);
  });

  it("fails when the package has no activity for the URL", async () => {
    adb.reply =
      "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW }\n";

    const err = await failure(open({ udid: EMULATOR, url: "other://x", bundleId: APP }));

    expect(err.message).toContain(`${APP} has no activity that accepts the URL`);
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.ANDROID_OPEN_URL_FAILED);
    expect([...URL_NOT_ACCEPTED_STAGES]).toContain(getFailureSignal(err)?.failure_stage);
  });

  it("fails for a package that is not installed, so a routed e2e step runs as written", async () => {
    adb.missing = true;
    adb.reply =
      "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW }\n";

    const err = await failure(open({ udid: EMULATOR, url: "myapp://orders/7", bundleId: APP }));

    expect(err.message).toContain(`Could not open the URL in ${APP}`);
    expect(getFailureSignal(err)).toMatchObject({
      error_code: FAILURE_CODES.ANDROID_OPEN_URL_FAILED,
      failure_stage: "android_launch_url_not_installed",
    });
    expect(sendAsWritten(err)).toBe(true);
  });
});

describe("open-url with bundleId on apksim", () => {
  it("refuses it before sending the intent", async () => {
    adb.apksim = true;

    const err = await failure(open({ udid: EMULATOR, url: "myapp://orders/7", bundleId: APP }));

    expect(err.message).toContain("does not support opening URLs on apksim");
    expect(getFailureSignal(err)?.error_code).toBe(FAILURE_CODES.APKSIM_TOOL_UNSUPPORTED);
    expect(adb.calls).toEqual([]);
  });
});

describe("open-url with bundleId on an Argent Cloud simulator", () => {
  it("refuses it before opening anything, as it cannot check the app's schemes", async () => {
    const err = await failure(
      iosRemoteImpl.handler(
        {},
        { udid: SIM, url: "myapp://orders/7", bundleId: APP },
        {
          id: SIM,
          platform: "ios-remote",
          kind: "simulator",
        }
      )
    );

    expect(getFailureSignal(err)?.failure_stage).toBe("open_url_bundle_id_platform");
    expect(simRemote.opened).toEqual([]);
  });
});

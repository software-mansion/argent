import { beforeEach, describe, expect, it, vi } from "vitest";

// `url` on launch-app and restart-app: the device commands each platform runs,
// what is refused before anything is stopped, and that a secret in the URL
// reaches only the device command.

type ExecCallback = (err: Error | null, out: { stdout: string; stderr: string }) => void;
type ExecReply = { stdout?: string; error?: Error & { stderr?: string } };

const exec = vi.hoisted(() => ({
  calls: [] as Array<{ cmd: string; args: string[] }>,
  reply: (_cmd: string, _args: string[]): ExecReply => ({}),
}));

vi.mock("node:child_process", async () => {
  const actual = await vi.importActual<typeof import("node:child_process")>("node:child_process");
  return {
    ...actual,
    execFile: (cmd: string, args: string[], opts: unknown, cb?: ExecCallback) => {
      const callback = (typeof opts === "function" ? opts : cb) as ExecCallback;
      exec.calls.push({ cmd, args });
      const { stdout = "", error } = exec.reply(cmd, args);
      callback(error ?? null, { stdout, stderr: error?.stderr ?? "" });
    },
  };
});

const adb = vi.hoisted(() => ({
  calls: [] as string[],
  apksim: false,
  reply: (_cmd: string): string => "Status: ok\n",
}));

vi.mock("../src/utils/adb", async (importActual) => {
  const actual = await importActual<typeof import("../src/utils/adb")>();
  return {
    ...actual,
    adbShell: vi.fn(async (_serial: string, cmd: string) => {
      // The apksim probe, not a device command.
      if (cmd === "getprop ro.droidsim") return adb.apksim ? "1\n" : "";
      adb.calls.push(cmd);
      return adb.reply(cmd);
    }),
  };
});

vi.mock("../src/utils/ios-devices", () => ({
  isTvOsSimulator: vi.fn(async () => false),
}));

const front = vi.hoisted(() => ({
  verdict: "in-front" as unknown,
}));

vi.mock("../src/utils/ios-front-app", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/ios-front-app")>()),
  awaitIosAppInFront: vi.fn(async () => front.verdict),
}));

// Missing by default, so the simctl path runs; the launch helper tests set a path.
const helper = vi.hoisted(() => ({ path: undefined as string | undefined }));

vi.mock("@argent/native-devtools-ios", async (importActual) => ({
  ...(await importActual<typeof import("@argent/native-devtools-ios")>()),
  simLauncherBinaryPath: () => {
    if (!helper.path) throw new Error("sim-launcher binary not found");
    return helper.path;
  },
}));

vi.mock("../src/utils/ios-device/devicectl", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/ios-device/devicectl")>()),
  ensureDeviceReady: vi.fn(async () => {}),
}));

import { ArtifactStore, getFailureSignal, type ClientSecrets } from "@argent/registry";
import type { NativeDevtoolsApi } from "../src/blueprints/native-devtools";
import { createLaunchAppTool } from "../src/tools/launch-app";
import { createRestartAppTool } from "../src/tools/restart-app";
import { InvalidToolInputError } from "../src/utils/capability";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";
import { rememberDeviceSet } from "../src/utils/ios-device-sets";
import { isTvOsSimulator } from "../src/utils/ios-devices";
import { awaitIosAppInFront } from "../src/utils/ios-front-app";
import { __resetLaunchHelperForTests, appEnvFromSimctlEnv } from "../src/utils/ios-launch-helper";
import { __resetTypedSecretsForTesting, typedSecrets } from "../src/utils/typed-secrets";

const SIM = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const PHONE = "00008110-000978540290401E";
const EMULATOR = "emulator-5554";
const BUNDLE_ID = "dev.example.app";
const APP_PATH = "/sims/dev.example.app.app";
const SECRET = "tok-9f8e7d6c5b4a";
const HELPER = "/fake/sim-launcher";

const nativeApi = {
  isEnvSetup: () => true,
  socketPath: "/tmp/test.sock",
  ensureEnvReady: async () => {},
  getInitFailure: () => null,
  networkCaptureAfterLaunch: async () => undefined,
} as unknown as NativeDevtoolsApi;

function makeRegistry() {
  return { resolveService: vi.fn(async () => nativeApi) } as any;
}

function clientSecrets(values: Record<string, string>): ClientSecrets {
  return Object.assign(new Map(Object.entries(values)), { exclusive: true });
}

/** simctl calls in order, without device lookups and accessibility defaults writes. */
function simctlSteps(): string[][] {
  return exec.calls
    .filter(({ cmd, args }) => cmd === "xcrun" && args[0] === "simctl")
    .map(({ args }) => (args[1] === "--set" ? args.slice(3) : args.slice(1)))
    .filter((args) => args[0] !== "list")
    .filter(
      (args) => !(args[0] === "spawn" && !args.includes("com.apple.launchservices.schemeapproval"))
    );
}

function helperCalls(): string[][] {
  return exec.calls.filter(({ cmd }) => cmd === HELPER).map(({ args }) => args);
}

/** A helper run that ends with `exit`, printing `stdout`, as execFile reports it. */
function helperExit(exit: number | null, stdout = "", extra: Record<string, unknown> = {}) {
  return {
    error: Object.assign(new Error(`Command failed: ${HELPER} --url ...`), {
      code: exit,
      stdout,
      stderr: "",
      ...extra,
    }),
  };
}

function declares(...schemes: string[]) {
  exec.reply = (cmd, args) => {
    if (cmd === "xcrun" && args.includes("get_app_container")) return { stdout: `${APP_PATH}\n` };
    if (cmd === "plutil") {
      return { stdout: JSON.stringify([{ CFBundleURLSchemes: schemes }]) };
    }
    return {};
  };
}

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
  exec.reply = () => ({});
  adb.calls.length = 0;
  adb.apksim = false;
  adb.reply = () => "Status: ok\n";
  __resetDepCacheForTests();
  __primeDepCacheForTests(["xcrun", "adb"]);
  __resetTypedSecretsForTesting();
  front.verdict = "in-front";
  helper.path = undefined;
  __resetLaunchHelperForTests();
});

describe("url input", () => {
  it.each([
    [SIM, "http://"],
    [EMULATOR, "https://"],
  ])("on %s, restart-app refuses %s before it stops the app", async (udid, url) => {
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(tool.execute!({}, { udid, bundleId: BUNDLE_ID, url }));

    expect(err.message).toContain(`\`url\` '${url}' is not a valid http(s) URL.`);
    expect(getFailureSignal(err)?.failure_stage).toBe("launch_url_invalid");
    expect([...exec.calls, ...adb.calls]).toEqual([]);
  });

  it("checks an http(s) URL once its placeholder is resolved", async () => {
    const tool = createLaunchAppTool(makeRegistry());
    const options = {
      clientSecrets: clientSecrets({ HOST: "example.com", BAD: "http://" }),
      artifacts: new ArtifactStore(),
    };

    await tool.execute!(
      {},
      { udid: EMULATOR, bundleId: BUNDLE_ID, url: "https://{{secret:HOST}}/x" },
      options
    );
    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "{{secret:BAD}}" }, options)
    );

    expect(adb.calls).toEqual([
      `cmd package query-activities -a android.intent.action.VIEW -d 'https://example.com/x' '${BUNDLE_ID}'; true`,
      `am start -W -a android.intent.action.VIEW -d 'https://example.com/x' '${BUNDLE_ID}' 2>&1 || true`,
    ]);
    expect(err.message).toContain("`url` '{{secret:BAD}}' is not a valid http(s) URL.");
  });

  it.each([
    ["launch-app", createLaunchAppTool],
    ["restart-app", createRestartAppTool],
  ] as const)("%s trims surrounding whitespace and refuses a blank url", (_name, create) => {
    const schema = create(makeRegistry()).zodSchema!;
    const parse = (url: string) => schema.safeParse({ udid: SIM, bundleId: BUNDLE_ID, url });

    expect((parse(" myapp://x ").data as { url?: string } | undefined)?.url).toBe("myapp://x");
    expect(parse("   ").success).toBe(false);
  });
});

describe("url on an iOS simulator", () => {
  it("restart-app approves the scheme as the URL spells it, stops the app, then opens the URL", async () => {
    declares("myapp");
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "MyApp://screen/a?x=1" });

    expect(simctlSteps()).toEqual([
      ["get_app_container", SIM, BUNDLE_ID, "app"],
      [
        "spawn",
        SIM,
        "defaults",
        "write",
        "com.apple.launchservices.schemeapproval",
        "com.apple.CoreSimulator.CoreSimulatorBridge-->MyApp",
        "-string",
        BUNDLE_ID,
      ],
      ["terminate", SIM, BUNDLE_ID],
      ["openurl", SIM, "MyApp://screen/a?x=1"],
    ]);
  });

  it("launch-app opens the URL without stopping the app", async () => {
    declares("myapp");
    const tool = createLaunchAppTool(makeRegistry());

    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://x" });

    expect(simctlSteps().map(([verb]) => verb)).toEqual(["get_app_container", "spawn", "openurl"]);
  });

  it("opens an https URL through simctl with no approval, also when the launch helper exists", async () => {
    helper.path = HELPER;
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "https://example.com/a" });

    expect(simctlSteps().map(([verb]) => verb)).toEqual([
      "get_app_container",
      "terminate",
      "openurl",
    ]);
    expect(helperCalls()).toEqual([]);
  });

  it("refuses a scheme the app does not declare before anything is stopped", async () => {
    declares("other");
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(err.message).toContain(`${BUNDLE_ID} does not declare the URL scheme 'myapp'`);
    expect(simctlSteps().map(([verb]) => verb)).toEqual(["get_app_container"]);
  });

  it("reports a failed scheme read under restart-app's own code", async () => {
    exec.reply = (cmd, args) =>
      args.includes("get_app_container")
        ? {
            error: new Error(
              "Command failed: xcrun simctl get_app_container: CoreSimulator timed out"
            ),
          }
        : {};
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(err.message).toContain("so the URL was not opened");
    expect(getFailureSignal(err)?.error_code).toBe("IOS_RESTART_LAUNCH_FAILED");
  });

  it("refuses launchArgs with an https url before any device command", async () => {
    helper.path = HELPER;
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: "https://example.com", launchArgs: ["-Flag"] }
      )
    );

    expect(err.message).toContain("Launch arguments cannot be combined with an http(s) `url`");
    expect(exec.calls).toEqual([]);
  });

  it("names the app in front and the alert when the app does not come to the front", async () => {
    front.verdict = { other: { bundleId: "com.apple.mobilesafari", alertVisible: true } };
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "https://example.com" })
    );

    expect(err.message).toContain(
      `${BUNDLE_ID} was not in front after opening the URL: com.apple.mobilesafari is in front, and a system alert is showing.`
    );
    expect(getFailureSignal(err)?.error_code).toBe("IOS_LAUNCH_URL_NOT_IN_FRONT");
  });

  it.each([
    ["restart-app, the app not running", "restart", "-", true],
    ["restart-app, the app running behind", "restart", "4242", false],
    ["launch-app, which does not stop the app", "launch", "-", false],
  ] as const)(
    "says the app was stopped and does not run only when it is so: %s",
    async (_label, which, pid, says) => {
      front.verdict = { other: { bundleId: "com.apple.mobilesafari", alertVisible: false } };
      const reply = exec.reply;
      exec.reply = (cmd, args) =>
        args.includes("launchctl")
          ? { stdout: `${pid}\t0\tUIKitApplication:${BUNDLE_ID}[a1b2][rb-legacy]\n` }
          : reply(cmd, args);
      const tool = (which === "restart" ? createRestartAppTool : createLaunchAppTool)(
        makeRegistry()
      );

      const err = await failure(
        tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "https://example.com" })
      );

      expect(err.message).toContain("com.apple.mobilesafari is in front");
      expect(err.message.includes(`${BUNDLE_ID} was stopped first and is not running now.`)).toBe(
        says
      );
    }
  );

  it("fails when the front app is unknown and the app has no process", async () => {
    declares("myapp");
    front.verdict = "unknown";
    const reply = exec.reply;
    exec.reply = (cmd, args) =>
      args.includes("launchctl")
        ? { stdout: `-\t0\tUIKitApplication:${BUNDLE_ID}[a1b2][rb-legacy]\n` }
        : reply(cmd, args);
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(err.message).toContain(`${BUNDLE_ID} was not running after opening the URL`);
  });

  it("passes when the front app is unknown but the app runs", async () => {
    declares("myapp");
    front.verdict = "unknown";
    const reply = exec.reply;
    exec.reply = (cmd, args) =>
      args.includes("launchctl")
        ? { stdout: `4242\t0\tUIKitApplication:${BUNDLE_ID}[a1b2][rb-legacy]\n` }
        : reply(cmd, args);
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://x" });
  });
});

describe("url on an iOS simulator, before the URL is opened", () => {
  it.each([
    ["running", "4242", true],
    ["not running", null, false],
  ])("launch-app holds the front check only when the app was %s", async (_state, pid, held) => {
    declares("myapp");
    const reply = exec.reply;
    exec.reply = (cmd, args) =>
      args.includes("launchctl")
        ? { stdout: pid ? `${pid}\t0\tUIKitApplication:${BUNDLE_ID}[a1b2][rb-legacy]\n` : "" }
        : reply(cmd, args);
    const tool = createLaunchAppTool(makeRegistry());

    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://x" });

    const hold = vi.mocked(awaitIosAppInFront).mock.calls.at(-1)?.[4]?.hold;
    expect(hold !== undefined).toBe(held);
  });

  it("reports a scheme list it cannot read, not a missing scheme", async () => {
    exec.reply = (cmd, args) => {
      if (args.includes("get_app_container")) return { stdout: `${APP_PATH}\n` };
      if (cmd === "plutil") {
        return {
          error: Object.assign(new Error("Command failed: plutil"), {
            stderr: "Info.plist: (The file couldn't be opened because you don't have permission.)",
          }),
        };
      }
      return {};
    };
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(err.message).toContain(`Could not read the URL schemes of ${BUNDLE_ID}`);
    expect(getFailureSignal(err)?.error_code).toBe("IOS_RESTART_LAUNCH_FAILED");
    expect(simctlSteps().map(([verb]) => verb)).toEqual(["get_app_container"]);
  });

  it("refuses an https URL for an app that is not installed before anything is stopped", async () => {
    exec.reply = (_cmd, args) =>
      args.includes("get_app_container")
        ? { error: Object.assign(new Error("No such file or directory"), { stderr: "" }) }
        : {};
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "https://example.com/a" })
    );

    expect(err.message).toContain(`${BUNDLE_ID} is not installed`);
    expect(simctlSteps().map(([verb]) => verb)).toEqual(["get_app_container"]);
  });
});

describe("url on an iOS simulator with the launch helper", () => {
  const URL = "myapp://screen/a?x=1";

  /** The values the helper got for `flag`, which it takes once per value. */
  function flagValues(argv: string[] | undefined, flag: string): string[] {
    const own = argv?.slice(0, argv.includes("--") ? argv.indexOf("--") : undefined) ?? [];
    return own.flatMap((arg, i) => (arg === flag ? [own[i + 1] ?? ""] : []));
  }

  /** The app declares myapp; the launch helper answers with `reply`. */
  function withHelper(reply: () => ExecReply = () => ({ stdout: '{"ok":true,"pid":42}\n' })) {
    helper.path = HELPER;
    declares("myapp");
    const base = exec.reply;
    exec.reply = (cmd, args) => (cmd === HELPER ? reply() : base(cmd, args));
  }

  it("restart-app launches through the helper with terminate and the app's env, and writes no approval", async () => {
    withHelper();
    vi.stubEnv("SIMCTL_CHILD_EXTRA", "a=b");
    const tool = createRestartAppTool(makeRegistry());

    try {
      await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL });
    } finally {
      vi.unstubAllEnvs();
    }

    const [argv] = helperCalls();
    expect(flagValues(argv, "--udid")).toEqual([SIM]);
    expect(flagValues(argv, "--bundle-id")).toEqual([BUNDLE_ID]);
    expect(flagValues(argv, "--url")).toEqual([URL]);
    expect(argv).toContain("--terminate");
    expect(flagValues(argv, "--env")).toEqual(
      expect.arrayContaining(["EXTRA=a=b", "NATIVE_DEVTOOLS_IOS_CDP_SOCKET=/tmp/test.sock"])
    );
    expect(simctlSteps().map(([verb]) => verb)).toEqual(["get_app_container"]);
  });

  it("passes the device set and the launch arguments", async () => {
    withHelper();
    rememberDeviceSet(SIM, "/sets/private");
    const tool = createRestartAppTool(makeRegistry());

    try {
      await tool.execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: URL, launchArgs: ["-Flag", "YES"] }
      );
    } finally {
      rememberDeviceSet(SIM, null);
    }

    const [argv] = helperCalls();
    expect(flagValues(argv, "--device-set")).toEqual(["/sets/private"]);
    // The app's own arguments come last, after `--`, so none reads as a helper flag.
    expect(argv?.slice(argv.indexOf("--"))).toEqual(["--", "-Flag", "YES"]);
  });

  it("launch-app delivers to the running app, and terminates only to apply launch arguments", async () => {
    withHelper();
    const tool = createLaunchAppTool(makeRegistry());

    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL });
    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL, launchArgs: ["-Flag"] });

    const [running, restarted] = helperCalls();
    expect(running).not.toContain("--terminate");
    expect(restarted).toContain("--terminate");
    expect(restarted?.slice(-2)).toEqual(["--", "-Flag"]);
    expect(simctlSteps().map(([verb]) => verb)).toEqual(["get_app_container", "get_app_container"]);
  });

  it.each([
    ["the binary is missing", undefined],
    [
      "the binary cannot start",
      () => ({
        error: Object.assign(new Error(`spawn ${HELPER} EACCES`), {
          code: "EACCES",
          syscall: `spawn ${HELPER}`,
        }),
      }),
    ],
    [
      "the loader refuses the binary",
      () =>
        helperExit(null, "", {
          signal: "SIGABRT",
          stderr: "dyld[123]: Symbol not found: _OBJC_CLASS_$_Foo\n",
        }),
    ],
    [
      "the helper reports it cannot work here (exit 6)",
      () => helperExit(6, '{"code":"core_simulator_unavailable","message":"no","ok":false}\n'),
    ],
  ])("falls back to the simctl path when %s", async (_case, reply) => {
    withHelper(reply);
    if (!reply) helper.path = undefined;
    const tool = createRestartAppTool(makeRegistry());

    const result = await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL });

    expect(result).toEqual({ restarted: true, bundleId: BUNDLE_ID });
    expect(simctlSteps().map(([verb]) => verb)).toEqual([
      "get_app_container",
      "spawn",
      "terminate",
      "openurl",
    ]);
  });

  it.each([
    [3, "device_not_found", "was not found"],
    [4, "device_not_booted", "is not booted"],
    [7, "device_set_not_found", "device set"],
    [2, "invalid_arguments", "refused its arguments"],
  ])("fails without the fallback when the helper exits %i (%s)", async (exit, code, message) => {
    withHelper(() => helperExit(exit, `{"ok":false,"code":"${code}","message":"x"}\n`));
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL }));

    expect(err.message).toContain(message);
    expect(getFailureSignal(err)?.error_code).toBe("IOS_RESTART_LAUNCH_FAILED");
    expect(simctlSteps().map(([verb]) => verb)).toEqual(["get_app_container"]);
  });

  const ROSETTA =
    "could not load CoreSimulator: dlopen(/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator, 0x0002): " +
    "tried: '/Library/Developer/PrivateFrameworks/CoreSimulator.framework/CoreSimulator' " +
    "(mach-o file, but is an incompatible architecture (have 'arm64e', need 'x86_64'))";

  it.each([
    ["the binary is missing", undefined, "The launch helper is missing from this Argent install."],
    [
      "the binary cannot start",
      () => ({
        error: Object.assign(new Error(`spawn ${HELPER} EACCES`), {
          code: "EACCES",
          syscall: `spawn ${HELPER}`,
        }),
      }),
      "The launch helper could not start. The system said: EACCES",
    ],
    [
      "the loader refuses the binary",
      () =>
        helperExit(null, "", {
          signal: "SIGABRT",
          stderr: "dyld[123]: Symbol not found: _OBJC_CLASS_$_Foo\n  Referenced from: <x>\n",
        }),
      "The launch helper could not start. The system said: dyld[123]: Symbol not found: _OBJC_CLASS_$_Foo",
    ],
    [
      "the helper reports it cannot work here (exit 6)",
      () =>
        helperExit(
          6,
          `${JSON.stringify({ code: "core_simulator_unavailable", message: ROSETTA, ok: false })}\n`
        ),
      `The launch helper cannot run with this Xcode or macOS. It said: ${ROSETTA}`,
    ],
    [
      "exit 6 prints no JSON",
      () => helperExit(6, "not json\n"),
      "The launch helper cannot run with this Xcode or macOS.",
    ],
    [
      "exit 6 prints nothing",
      () => helperExit(6),
      "The launch helper cannot run with this Xcode or macOS.",
    ],
  ])(
    "refuses launch arguments on the fallback path when %s, says why, and stops or opens nothing",
    async (_case, reply, why) => {
      withHelper(reply);
      if (!reply) helper.path = undefined;
      const tool = createRestartAppTool(makeRegistry());

      const err = await failure(
        tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL, launchArgs: ["-Flag"] })
      );

      expect(err.message).toBe(
        "Launch arguments and a `url` cannot be combined on this simulator: the launch helper " +
          "cannot be used, and the fallback passes no arguments. Nothing was stopped or " +
          `launched. Drop the launch arguments or the \`url\`. ${why}`
      );
      expect(simctlSteps().map(([verb]) => verb)).toEqual(["get_app_container"]);
    }
  );

  it("quotes exit 6's message as one short line, with no URL or secret", async () => {
    const secretUrl = `myapp://login?t=${SECRET}`;
    const message = `CoreSimulator raised for ${secretUrl}\n\u001b[31mnext\u0007 ${"x".repeat(600)}`;
    withHelper(() =>
      helperExit(6, `${JSON.stringify({ code: "core_simulator_unavailable", message })}\n`)
    );
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!(
        {},
        {
          udid: SIM,
          bundleId: BUNDLE_ID,
          url: "myapp://login?t={{secret:TOKEN}}",
          launchArgs: ["-Flag"],
        },
        { clientSecrets: clientSecrets({ TOKEN: SECRET }), artifacts: new ArtifactStore() }
      )
    );

    const said = err.message.split("It said: ")[1] ?? "";
    expect(said).toMatch(/^CoreSimulator raised for <url> \[31mnext x+…$/);
    expect(Array.from(said)).toHaveLength(301);
    expect(err.message).not.toMatch(/\p{Cc}/u);
    expect(JSON.stringify({ message: err.message, signal: getFailureSignal(err) })).not.toContain(
      SECRET
    );
  });

  it("skips the helper once it could not start, unless the call has launch arguments", async () => {
    withHelper(() => ({
      error: Object.assign(new Error(`spawn ${HELPER} EACCES`), {
        code: "EACCES",
        syscall: `spawn ${HELPER}`,
      }),
    }));
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL });
    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL });
    await failure(
      tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL, launchArgs: ["-Flag"] })
    );

    expect(helperCalls()).toHaveLength(2);
  });

  it.each([
    [
      "a lack of processes",
      {
        error: Object.assign(new Error(`spawn ${HELPER} EAGAIN`), {
          code: "EAGAIN",
          syscall: `spawn ${HELPER}`,
        }),
      },
    ],
    ["the helper's unavailable exit", helperExit(6)],
  ])("does not remember %s: the next launch tries the helper again", async (_case, failed) => {
    let busy = true;
    withHelper(() => (busy ? failed : { stdout: '{"ok":true,"pid":42}\n' }));
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL });
    busy = false;
    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL });

    expect(helperCalls()).toHaveLength(2);
    expect(simctlSteps().filter(([verb]) => verb === "openurl")).toHaveLength(1);
  });

  it.each([
    [
      "launch_failed (exit 1)",
      () =>
        helperExit(
          1,
          `{"code":"launch_failed","message":"FBSOpenApplicationErrorDomain 4 for ${URL}","ok":false}\n`
        ),
      `Failed to launch ${BUNDLE_ID} on ${SIM} with the URL. The launch helper said: FBSOpenApplicationErrorDomain 4 for <url>`,
    ],
    [
      "timed_out (exit 8)",
      () => helperExit(8, "not json"),
      "did not finish within 30s. The app may still start.",
    ],
    [
      "a run killed at the deadline",
      () => helperExit(null, "", { killed: true, signal: "SIGKILL" }),
      "did not finish within 30s",
    ],
    ["device_not_booted (exit 4)", () => helperExit(4), `Simulator ${SIM} is not booted`],
    [
      "a crash with no output",
      () => helperExit(null, "", { signal: "SIGSEGV" }),
      "Failed to launch",
    ],
  ])("fails with no second launch on %s", async (_case, reply, message) => {
    withHelper(reply);
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL }));

    expect(err.message).toContain(message);
    expect(err.message).not.toContain(URL);
    expect(helperCalls()).toHaveLength(1);
    expect(simctlSteps().map(([verb]) => verb)).toEqual(["get_app_container"]);
  });

  describe("on an Apple TV", () => {
    const HOME = "com.apple.HeadBoard";

    /**
     * A registry whose TV focus reader names each of `fronts` in turn, then the
     * last one, and logs each read among the device commands.
     */
    function tvRegistry(...fronts: Array<string | undefined>) {
      const tv = {
        describe: async () => {
          const bundleId = fronts.length > 1 ? fronts.shift() : fronts[0];
          exec.calls.push({ cmd: "front", args: [String(bundleId)] });
          return { bundleId, focused: null, focusable: [] };
        },
      };
      return {
        resolveService: vi.fn(async (urn: string) =>
          urn.startsWith("TvControl:") ? tv : nativeApi
        ),
      } as any;
    }

    /** The terminate, the front reads, the helper run, and the `simctl openurl`, in order. */
    function steps(): string[] {
      return exec.calls.flatMap(({ cmd, args }) =>
        cmd === HELPER
          ? ["helper"]
          : cmd === "front"
            ? [`front ${args[0]}`]
            : cmd === "xcrun" && args.includes("terminate")
              ? ["terminate"]
              : cmd === "xcrun" && args.includes("openurl")
                ? ["openurl"]
                : []
      );
    }

    beforeEach(() => {
      vi.mocked(isTvOsSimulator).mockResolvedValue(true);
      return () => vi.mocked(isTvOsSimulator).mockResolvedValue(false);
    });

    // An app that dies in front makes tvOS open the home screen. A helper that
    // stops and opens the app in one call can open it first, behind the home screen.
    it("restart-app stops the app and launches it once the home screen is in front", async () => {
      withHelper();
      const registry = tvRegistry(BUNDLE_ID, undefined, "com.apple.PineBoard", HOME);

      await createRestartAppTool(registry).execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: URL, launchArgs: ["-Flag"] }
      );

      expect(steps()).toEqual([
        "terminate",
        `front ${BUNDLE_ID}`,
        "front undefined",
        "front com.apple.PineBoard",
        `front ${HOME}`,
        "helper",
      ]);
      expect(helperCalls()[0]).not.toContain("--terminate");
      expect(helperCalls()[0]?.slice(-2)).toEqual(["--", "-Flag"]);
    });

    it("launch-app with launch arguments waits for the home screen too", async () => {
      withHelper();

      await createLaunchAppTool(tvRegistry(BUNDLE_ID, HOME)).execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: URL, launchArgs: ["-Flag"] }
      );

      expect(steps()).toEqual(["terminate", `front ${BUNDLE_ID}`, `front ${HOME}`, "helper"]);
    });

    it("launch-app gives the URL to the running app without stopping it", async () => {
      withHelper();

      await createLaunchAppTool(tvRegistry(BUNDLE_ID)).execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: URL }
      );

      expect(steps()).toEqual(["helper"]);
      expect(helperCalls()[0]).not.toContain("--terminate");
    });

    it("does not stop the app again before the fallback opens the URL", async () => {
      withHelper(() => helperExit(6));

      const result = await createRestartAppTool(tvRegistry(HOME)).execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: URL }
      );

      expect(result).toEqual({ restarted: true, bundleId: BUNDLE_ID });
      expect(steps()).toEqual(["terminate", `front ${HOME}`, "helper", "openurl"]);
    });

    // An InvalidToolInputError would say that nothing was done.
    it.each([
      ["the helper is unavailable for launch arguments", () => helperExit(6), ["-Flag"]],
      [
        "the simulator rejects the url",
        () => helperExit(2, '{"ok":false,"code":"invalid_url","message":"bad"}\n'),
        undefined,
      ],
    ])("says the app was stopped when %s", async (_case, reply, launchArgs) => {
      withHelper(reply);

      const err = await failure(
        createRestartAppTool(tvRegistry(HOME)).execute!(
          {},
          { udid: SIM, bundleId: BUNDLE_ID, url: URL, ...(launchArgs && { launchArgs }) }
        )
      );

      expect(steps()).toEqual(["terminate", `front ${HOME}`, "helper"]);
      expect(err).not.toBeInstanceOf(InvalidToolInputError);
      expect(getFailureSignal(err)?.error_code).toBe("TOOL_INPUT_INVALID");
      expect(err.message).toContain(`${BUNDLE_ID} was stopped first and may not be running.`);
      expect(err.message).not.toContain("Nothing was stopped");
    });

    it("restart-app opens an http(s) link once the home screen is in front", async () => {
      const registry = tvRegistry(BUNDLE_ID, HOME);

      await createRestartAppTool(registry).execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: "https://example.com/a" }
      );

      expect(steps()).toEqual(["terminate", `front ${BUNDLE_ID}`, `front ${HOME}`, "openurl"]);
    });
  });

  it("says the app may have exited at start when the helper gave it the URL and it is gone", async () => {
    withHelper();
    // The home screen at the end of the wait, and no process of the app.
    front.verdict = { other: { bundleId: "com.apple.springboard", alertVisible: false } };
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL }));

    expect(err.message).toBe(
      `${BUNDLE_ID} was not running after opening the URL: the home screen is in front. ` +
        "Argent gave the URL to the app itself, so the app may have exited at start."
    );
  });

  it("names a secret by its placeholder and quotes no URL in a helper failure", async () => {
    const secretUrl = `myapp://login?t=${SECRET}`;
    withHelper(() =>
      helperExit(1, JSON.stringify({ code: "launch_failed", message: `bad ${secretUrl}` }), {
        stderr: secretUrl,
      })
    );
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://login?t={{secret:TOKEN}}" },
        { clientSecrets: clientSecrets({ TOKEN: SECRET }), artifacts: new ArtifactStore() }
      )
    );

    expect(helperCalls()[0]).toContain(secretUrl);
    expect(err.cause).toBeUndefined();
    expect(JSON.stringify({ message: err.message, signal: getFailureSignal(err) })).not.toContain(
      SECRET
    );
  });
  it.each([
    [
      "through the launch helper",
      () => withHelper(),
      () => expect(helperCalls()[0]).toContain("--terminate"),
    ],
    [
      "on the simctl fallback",
      () => withHelper(() => helperExit(6)),
      () => expect(simctlSteps().map(([verb]) => verb)).toContain("openurl"),
    ],
  ])(
    "says restart-app stopped the app, which does not run now, %s",
    async (_path, setup, tookPath) => {
      setup();
      front.verdict = { other: { bundleId: "com.example.twin", alertVisible: false } };
      const reply = exec.reply;
      exec.reply = (cmd, args) =>
        args.includes("launchctl")
          ? { stdout: `-\t0\tUIKitApplication:${BUNDLE_ID}[a1b2][rb-legacy]\n` }
          : reply(cmd, args);
      const tool = createRestartAppTool(makeRegistry());

      const err = await failure(tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: URL }));

      tookPath();
      expect(err.message).toContain("com.example.twin is in front");
      expect(err.message).toContain(`${BUNDLE_ID} was stopped first and is not running now.`);
    }
  );
});

// The e2e runner keeps its pin on the app when restart-app refuses its input
// (an InvalidToolInputError in the cause chain): such a refusal must come
// before the app was stopped, by Argent or by the launch helper's terminate.
describe("a refused url launch on an iOS simulator", () => {
  function refused(err: unknown): boolean {
    for (let e = err; e instanceof Error; e = e.cause) {
      if (e instanceof InvalidToolInputError) return true;
    }
    return false;
  }

  /** The app declares myapp; the launch helper exits with `exit` and `stdout`. */
  function helperExits(exit: number, stdout = "") {
    helper.path = HELPER;
    declares("myapp");
    const base = exec.reply;
    exec.reply = (cmd, args) => (cmd === HELPER ? helperExit(exit, stdout) : base(cmd, args));
  }

  it.each([
    ["an undeclared scheme", () => declares("other"), "myapp://x", undefined],
    [
      "an https url for an app that is not installed",
      () => {
        exec.reply = (_cmd, args) =>
          args.includes("get_app_container")
            ? { error: Object.assign(new Error("No such file or directory"), { stderr: "" }) }
            : {};
      },
      "https://example.com/a",
      undefined,
    ],
    ["launch arguments with an https url", () => {}, "https://example.com/a", ["-Flag"]],
    [
      "launch arguments when the helper is missing",
      () => declares("myapp"),
      "myapp://x",
      ["-Flag"],
    ],
    [
      "a url the simulator rejects (helper exit 2)",
      () => helperExits(2, '{"ok":false,"code":"invalid_url","message":"bad"}\n'),
      "myapp://x",
      undefined,
    ],
    [
      "an app that is not installed (helper exit 5)",
      () => helperExits(5, '{"ok":false,"code":"app_not_installed","message":"gone"}\n'),
      "myapp://x",
      undefined,
    ],
  ])("refuses %s before the app is stopped", async (_case, setup, url, launchArgs) => {
    setup();
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url, ...(launchArgs && { launchArgs }) })
    );

    expect(refused(err)).toBe(true);
    expect(simctlSteps().map(([verb]) => verb)).not.toContain("terminate");
    expect(simctlSteps().map(([verb]) => verb)).not.toContain("openurl");
  });

  it.each([1, 8])(
    "does not refuse input when the helper exits %i after it may have stopped the app",
    async (exit) => {
      helperExits(exit);
      const tool = createRestartAppTool(makeRegistry());

      const err = await failure(
        tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://x" })
      );

      expect(refused(err)).toBe(false);
    }
  );
});

describe("url on Android", () => {
  const URL = "myapp://p/a?x=1&y='2'#frag";
  const START = `am start -W -a android.intent.action.VIEW -d 'myapp://p/a?x=1&y='\\''2'\\''#frag' '${BUNDLE_ID}' 2>&1 || true`;

  it("restart-app stops the app, then sends a VIEW intent scoped to the package", async () => {
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: URL });

    expect(adb.calls).toEqual([
      `cmd package query-activities -a android.intent.action.VIEW -d 'myapp://p/a?x=1&y='\\''2'\\''#frag' '${BUNDLE_ID}'; true`,
      `am force-stop '${BUNDLE_ID}'`,
      START,
    ]);
  });

  it("launch-app sends the intent without stopping the app", async () => {
    const tool = createLaunchAppTool(makeRegistry());

    await tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: URL });

    expect(adb.calls).toEqual([
      `cmd package query-activities -a android.intent.action.VIEW -d 'myapp://p/a?x=1&y='\\''2'\\''#frag' '${BUNDLE_ID}'; true`,
      START,
    ]);
  });

  it("targets the named activity with the same action and data", async () => {
    const tool = createLaunchAppTool(makeRegistry());

    await tool.execute!(
      {},
      { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x", activity: ".DeepActivity" }
    );

    expect(adb.calls).toEqual([
      `am start -W -a android.intent.action.VIEW -d 'myapp://x' -n '${BUNDLE_ID}/.DeepActivity' 2>&1 || true`,
    ]);
  });

  it("fails on an unresolved intent although am start exits 0", async () => {
    adb.reply = (cmd) =>
      cmd.startsWith("am start")
        ? "Starting: Intent { act=android.intent.action.VIEW dat=myapp://x }\n" +
          "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=myapp://x }\n"
        : cmd.startsWith("pm path")
          ? `package:/data/app/${BUNDLE_ID}/base.apk\n`
          : "";
    const tool = createLaunchAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(err.message).toContain(`${BUNDLE_ID} has no activity that accepts the URL`);
  });

  /** `am start -W` output for a VIEW intent, with `lines` between the banner and the times. */
  const amStart = (...lines: string[]) =>
    [
      `Starting: Intent { act=android.intent.action.VIEW dat=myapp://x/... pkg=${BUNDLE_ID} }`,
      ...lines,
      "WaitTime: 312",
      "Complete",
    ].join("\n") + "\n";

  it("fails when the system chooser opened, because two activities of the app accept the URL", async () => {
    adb.reply = (cmd) =>
      cmd.startsWith("am start")
        ? amStart(
            "Status: ok",
            "LaunchState: COLD",
            "Activity: android/com.android.internal.app.ResolverActivity",
            "TotalTime: 290"
          )
        : "";
    const tool = createLaunchAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(err.message).toContain("chooser");
    expect(getFailureSignal(err)?.failure_stage).toBe("android_launch_url_chooser");
  });

  it.each([
    [
      "an app's own activity named like the chooser",
      amStart("Status: ok", `Activity: ${BUNDLE_ID}/.ResolverActivity`),
    ],
    [
      "a link given to the running top activity",
      amStart(
        "Warning: Activity not started, intent has been delivered to currently running top-most instance.",
        "Status: ok",
        `Activity: ${BUNDLE_ID}/.MainActivity`
      ),
    ],
    [
      // A singleTask or singleTop activity still gets the link in onNewIntent.
      "a task brought to the front by the link that started it",
      amStart(
        "Warning: Activity not started, its current task has been brought to the front",
        "Status: ok",
        `Activity: ${BUNDLE_ID}/.MainActivity`
      ),
    ],
  ])("launch-app passes without a note for %s", async (_case, out) => {
    adb.reply = (cmd) => (cmd.startsWith("am start") ? out : "");
    const tool = createLaunchAppTool(makeRegistry());

    const result = (await tool.execute!(
      {},
      { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" }
    )) as { note?: string };

    expect(result).toEqual({ launched: true, bundleId: BUNDLE_ID });
  });

  it.each([
    ["restart-app", createRestartAppTool, "ANDROID_RESTART_FAILED"],
    ["launch-app", createLaunchAppTool, "ANDROID_LAUNCH_AM_START_FAILED"],
  ])("reports a failed start under %s's code", async (_tool, create, code) => {
    adb.reply = (cmd) => (cmd.startsWith("am start") ? amStart("Status: null") : "");
    const tool = create(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(getFailureSignal(err)?.error_code).toBe(code);
  });

  it("says the app is not installed, under restart-app's code", async () => {
    adb.reply = (cmd) =>
      cmd.startsWith("am start")
        ? "Error: Activity not started, unable to resolve Intent { dat=myapp://x }\n"
        : "";
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(err.message).toContain(`It is not installed on ${EMULATOR}`);
    expect(getFailureSignal(err)?.error_code).toBe("ANDROID_RESTART_FAILED");
  });
});

describe("url on Android, failures by tool", () => {
  const UNRESOLVED =
    "Starting: Intent { act=android.intent.action.VIEW dat=myapp://x }\n" +
    "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=myapp://x }\n";
  const NO_CLASS =
    "Starting: Intent { act=android.intent.action.VIEW dat=myapp://x }\nError type 3\n" +
    `Error: Activity class {${BUNDLE_ID}/${BUNDLE_ID}.Gone} does not exist.\n`;

  it.each([
    ["an unresolved intent", UNRESOLVED, "ANDROID_RESTART_FAILED"],
    ["a failed start", NO_CLASS, "ANDROID_RESTART_FAILED"],
  ])("restart-app reports %s under its own code", async (_label, out, code) => {
    adb.reply = (cmd) =>
      cmd.startsWith("am start")
        ? out
        : cmd.startsWith("pm path")
          ? `package:/data/app/${BUNDLE_ID}/base.apk\n`
          : "";
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(getFailureSignal(err)?.error_code).toBe(code);
  });
});

describe("url on Android, an app that does not take the link", () => {
  const UNRESOLVED =
    "Starting: Intent { act=android.intent.action.VIEW dat=myapp://x }\n" +
    "Error: Activity not started, unable to resolve Intent { act=android.intent.action.VIEW dat=myapp://x }\n";
  const QUERY = `cmd package query-activities -a android.intent.action.VIEW -d 'myapp://x' '${BUNDLE_ID}'; true`;
  // As Android 15 and 16 print it: an activity whose filter has no category DEFAULT is listed, but am start does not reach it.
  const NO_DEFAULT =
    "1 activities found:\n  Activity #0:\n" +
    "    priority=0 preferredOrder=0 match=0x208000 specificIndex=-1 isDefault=false\n" +
    `    ActivityInfo:\n      name=${BUNDLE_ID}.NoDefault\n      enabled=true exported=true directBootAware=false\n`;
  const ACCEPTED = NO_DEFAULT.replace("isDefault=false", "isDefault=true");

  it("launch-app says an app that is not installed is not installed", async () => {
    adb.reply = (cmd) => (cmd.startsWith("am start") ? UNRESOLVED : "");
    const tool = createLaunchAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(err.message).toContain("It is not installed");
    expect(getFailureSignal(err)?.failure_stage).toBe("android_launch_url_not_installed");
  });

  it.each([
    ["no activity", "No activities found\n"],
    ["only an activity without category DEFAULT", NO_DEFAULT],
  ])("restart-app does not stop the app when %s takes the link", async (_label, query) => {
    adb.reply = (cmd) =>
      cmd.startsWith("cmd package query-activities")
        ? query
        : cmd.startsWith("pm path")
          ? `package:/data/app/${BUNDLE_ID}/base.apk\n`
          : "Status: ok\n";
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(err.message).toContain("The app was not stopped");
    expect(getFailureSignal(err)?.failure_stage).toBe("android_restart_url_not_taken");
    expect(adb.calls.some((cmd) => cmd.startsWith("am force-stop"))).toBe(false);
  });

  it("restart-app keeps the launch stage for a link am start refuses after the stop", async () => {
    adb.reply = (cmd) =>
      cmd === QUERY
        ? ACCEPTED
        : cmd.startsWith("am start")
          ? UNRESOLVED
          : cmd.startsWith("pm path")
            ? `package:/data/app/${BUNDLE_ID}/base.apk\n`
            : "";
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(adb.calls).toContain(`am force-stop '${BUNDLE_ID}'`);
    expect(getFailureSignal(err)?.failure_stage).toBe("android_launch_url_unresolved");
  });

  it("restart-app checks the link, then stops the app and starts it", async () => {
    adb.reply = (cmd) => (cmd === QUERY ? ACCEPTED : "Status: ok\n");
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" });

    expect(adb.calls.map((cmd) => cmd.split(" ").slice(0, 3).join(" "))).toEqual([
      "cmd package query-activities",
      "am force-stop 'dev.example.app'",
      "am start -W",
    ]);
  });
});

describe("url on Android, an app with two activities that take the link", () => {
  const INTENT = `-a android.intent.action.VIEW -d 'myapp://x' '${BUNDLE_ID}'; true`;
  const QUERY = `cmd package query-activities ${INTENT}`;
  const RESOLVE = `cmd package resolve-activity --brief ${INTENT}`;
  // With MATCH_DEFAULT_ONLY, as `am start` resolves.
  const RESOLVE_DEFAULT_ONLY = `cmd package resolve-activity --brief --query-flags 65536 ${INTENT}`;
  // As Android 9 and 16 print it, without the lines Argent does not read.
  const match = (
    index: number,
    activity: string,
    { isDefault = true, exported = true, permission = "", priority = 0 } = {}
  ) =>
    `  Activity #${index}:\n    priority=${priority} preferredOrder=0 match=0x208000 specificIndex=-1 isDefault=${isDefault}\n` +
    `    ActivityInfo:\n      name=${BUNDLE_ID}${activity}\n      packageName=${BUNDLE_ID}\n` +
    `      enabled=true exported=${exported} directBootAware=false\n` +
    (permission && `      permission=${permission}\n`) +
    `      ApplicationInfo:\n        packageName=${BUNDLE_ID}\n        enabled=true minSdkVersion=23\n`;
  const TWO = `2 activities found:\n${match(0, ".DualA")}${match(1, ".DualB")}`;
  const RESOLVER =
    "priority=0 preferredOrder=0 match=0x0 specificIndex=-1 isDefault=false\n" +
    "android/com.android.internal.app.ResolverActivity\n";

  function android(query: string, resolved: string): void {
    adb.reply = (cmd) =>
      cmd === QUERY
        ? query
        : cmd.startsWith("cmd package resolve-activity")
          ? resolved
          : "Status: ok\n";
  }

  it.each([
    ["restart-app", createRestartAppTool, "ANDROID_RESTART_FAILED", "The app was not stopped."],
    ["launch-app", createLaunchAppTool, "ANDROID_LAUNCH_AM_START_FAILED", "The link was not sent."],
  ])(
    "%s refuses before it stops the app or sends the link",
    async (_tool, create, code, ending) => {
      android(TWO, RESOLVER);
      const tool = create(makeRegistry());

      const err = await failure(
        tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
      );

      expect(err.message).toContain(ending);
      expect(err.message).toContain("`activity`");
      expect(getFailureSignal(err)).toMatchObject({
        error_code: code,
        failure_stage: "android_launch_url_several_activities",
      });
      // Without `--query-flags`, which Android 9 does not know.
      expect(adb.calls).toEqual([QUERY, RESOLVE]);
    }
  );

  it("restart-app refuses when two activities stay after one that is not exported", async () => {
    android(TWO + match(2, ".Internal", { exported: false }), RESOLVER);
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(getFailureSignal(err)?.failure_stage).toBe("android_launch_url_several_activities");
    expect(adb.calls).toEqual([QUERY, RESOLVE]);
  });

  it.each([
    ["the user picked one of them with Always", TWO, `${BUNDLE_ID}/.DualB\n`],
    ["Android names an app's own .ResolverActivity", TWO, `${BUNDLE_ID}/.ResolverActivity\n`],
    [
      "only one of them has category DEFAULT",
      `2 activities found:\n${match(0, ".DualA")}${match(1, ".DualB", { isDefault: false })}`,
      RESOLVER,
    ],
    // Android names its resolver, which then opens the only activity the shell can start.
    [
      "only one of them is exported",
      `2 activities found:\n${match(0, ".DualA")}${match(1, ".Internal", { exported: false })}`,
      RESOLVER,
    ],
    [
      "only one of them needs no permission",
      `2 activities found:\n${match(0, ".DualA")}${match(1, ".Guarded", { permission: "dev.example.SIGNATURE" })}`,
      RESOLVER,
    ],
    [
      "the only other one that is exported has a lower priority",
      `3 activities found:\n${match(0, ".Internal", { exported: false })}${match(1, ".DualA")}` +
        match(2, ".DualB", { priority: -1 }),
      RESOLVER,
    ],
    ["Android's answer cannot be read", TWO, ""],
  ])("restart-app stops and starts the app when %s", async (_case, query, resolved) => {
    android(query, resolved);
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" });

    expect(adb.calls).toContain(`am force-stop '${BUNDLE_ID}'`);
    expect(adb.calls.at(-1)).toMatch(/^am start -W/);
  });

  it.each(["query-activities", "resolve-activity"])(
    "launch-app sends the link when the %s call fails",
    async (command) => {
      adb.reply = (cmd) => {
        if (cmd.startsWith(`cmd package ${command}`)) throw new Error("adb timed out");
        return cmd === QUERY ? TWO : "Status: ok\n";
      };
      const tool = createLaunchAppTool(makeRegistry());

      await tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" });

      expect(adb.calls.at(-1)).toMatch(/^am start -W/);
    }
  );

  it("restart-app leaves a content: link to am start, which also matches its MIME type", async () => {
    adb.reply = (cmd) =>
      cmd.startsWith("cmd package query-activities")
        ? TWO
        : cmd.startsWith("cmd package resolve-activity")
          ? RESOLVER
          : "Status: ok\n";
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!(
      {},
      { udid: EMULATOR, bundleId: BUNDLE_ID, url: "content://dev.example.files/1" }
    );

    expect(adb.calls.map((cmd) => cmd.split(" ").slice(0, 2).join(" "))).toEqual([
      "am force-stop",
      "am start",
    ]);
  });

  it("restart-app keeps an Always choice that a third activity without category DEFAULT would drop", async () => {
    // The user picked DualA with "Always" among the two activities `am start`
    // weighs. Resolving without MATCH_DEFAULT_ONLY also weighs MainActivity, so
    // Android drops that choice and names its resolver.
    const three =
      `3 activities found:\n${match(0, ".DualA")}${match(1, ".DualB")}` +
      match(2, ".MainActivity", { isDefault: false });
    adb.reply = (cmd) =>
      cmd === QUERY
        ? three
        : cmd === RESOLVE_DEFAULT_ONLY
          ? `${BUNDLE_ID}/.DualA\n`
          : cmd.startsWith("cmd package resolve-activity")
            ? RESOLVER
            : "Status: ok\n";
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" });

    expect(adb.calls.slice(0, 2)).toEqual([QUERY, RESOLVE_DEFAULT_ONLY]);
    expect(adb.calls).toContain(`am force-stop '${BUNDLE_ID}'`);
    expect(adb.calls.at(-1)).toMatch(/^am start -W/);
  });

  it("launch-app with `activity` sends the link to it with no check", async () => {
    android(TWO, RESOLVER);
    const tool = createLaunchAppTool(makeRegistry());

    await tool.execute!(
      {},
      { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x", activity: ".DualB" }
    );

    expect(adb.calls).toEqual([
      `am start -W -a android.intent.action.VIEW -d 'myapp://x' -n '${BUNDLE_ID}/.DualB' 2>&1 || true`,
    ]);
  });
});

describe("url on a physical iPhone", () => {
  it("restart-app passes terminate, the URL, and the args to devicectl in order", async () => {
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!(
      {},
      { udid: PHONE, bundleId: BUNDLE_ID, url: "myapp://x", launchArgs: ["-Flag", "YES"] }
    );

    const launch = exec.calls.find(({ args }) => args.includes("launch"));
    expect(launch?.args.slice(1)).toEqual([
      "device",
      "process",
      "launch",
      "--device",
      PHONE,
      "--terminate-existing",
      "--payload-url",
      "myapp://x",
      BUNDLE_ID,
      "--",
      "-Flag",
      "YES",
    ]);
  });

  it("launch-app on a physical iPhone sends the URL with no argument separator", async () => {
    const tool = createLaunchAppTool(makeRegistry());

    await tool.execute!({}, { udid: PHONE, bundleId: BUNDLE_ID, url: "myapp://x" });

    const launch = exec.calls.find(({ args }) => args.includes("launch"));
    expect(launch?.args.slice(launch.args.indexOf("--payload-url"))).toEqual([
      "--payload-url",
      "myapp://x",
      BUNDLE_ID,
    ]);
    expect(launch?.args).not.toContain("--terminate-existing");
  });
});

describe("the env the launch helper gives the app", () => {
  it("is what simctl launch gives it: the SIMCTL_CHILD_ vars, prefix stripped", () => {
    expect(
      appEnvFromSimctlEnv({
        SIMCTL_CHILD_A: "1",
        SIMCTL_CHILD_B: "x=y",
        SIMCTL_CHILD_: "empty name",
        SIMCTL_CHILD_UNSET: undefined,
        PATH: "/usr/bin",
      })
    ).toEqual({ A: "1", B: "x=y" });
  });
});

describe("url checks", () => {
  it("refuses a URL with no scheme", async () => {
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "screen/a" })
    );

    expect(err.message).toContain("'screen/a' has no scheme");
    expect(adb.calls).toEqual([]);
  });

  it("refuses url on apksim before the app is stopped", async () => {
    adb.apksim = true;
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://x" })
    );

    expect(getFailureSignal(err)?.error_code).toBe("APKSIM_TOOL_UNSUPPORTED");
    expect(adb.calls).toEqual([]);
  });

  it("refuses url on a platform without support and names it", async () => {
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!(
        {},
        { udid: "macos-app-dev.example.app", bundleId: BUNDLE_ID, url: "myapp://x" }
      )
    );

    expect(err.message).toContain("not supported on Mac apps");
  });
});

describe("a secret in url", () => {
  const options = {
    clientSecrets: clientSecrets({ TOKEN: SECRET }),
    artifacts: new ArtifactStore(),
  };

  it("reaches the device command resolved, and is noted for the device", async () => {
    const tool = createRestartAppTool(makeRegistry());

    const result = await tool.execute!(
      {},
      { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://login?t={{secret:TOKEN}}" },
      options
    );

    expect(adb.calls.find((cmd) => cmd.startsWith("am start"))).toContain(
      `-d 'myapp://login?t=${SECRET}'`
    );
    expect(JSON.stringify(result)).not.toContain(SECRET);
    expect(typedSecrets()).toEqual([{ name: "TOKEN", value: SECRET }]);
  });

  it("is named by its placeholder in an error that quotes the am start output", async () => {
    adb.reply = (cmd) =>
      cmd.startsWith("am start")
        ? `Error: Activity not started, unable to resolve Intent { dat=myapp://login?t=${SECRET} }\n`
        : cmd.startsWith("pm path")
          ? `package:/data/app/${BUNDLE_ID}/base.apk\n`
          : "";
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!(
        {},
        { udid: EMULATOR, bundleId: BUNDLE_ID, url: "myapp://login?t={{secret:TOKEN}}" },
        options
      )
    );

    expect(err.message).toContain("{{secret:TOKEN}}");
    expect(err.message).not.toContain(SECRET);
  });

  it("is named by its placeholder in a failed openurl and its cause", async () => {
    exec.reply = (cmd, args) => {
      if (args.includes("get_app_container")) return { stdout: `${APP_PATH}\n` };
      if (cmd === "plutil") return { stdout: JSON.stringify([{ CFBundleURLSchemes: ["myapp"] }]) };
      if (args.includes("openurl")) {
        return {
          error: Object.assign(new Error(`Command failed: xcrun simctl openurl ${args.at(-1)}`), {
            stderr: `cannot open ${args.at(-1)}`,
          }),
        };
      }
      return {};
    };
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://login?t={{secret:TOKEN}}" },
        options
      )
    );

    const chain: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) chain.push(e.message);
    expect(chain.length).toBeGreaterThan(1);
    expect(chain.join("\n")).not.toContain(SECRET);
    expect(chain.join("\n")).toContain("{{secret:TOKEN}}");
  });
});

describe("a secret in the scheme", () => {
  // Schemes are case-insensitive, so Argent compares and writes them lowercased.
  // No run of this value survives lowercasing, so only the lowercased form can find it.
  const VALUE = "QzXwVkPjMn";
  const url = "{{secret:SCHEME}}://login";
  const options = {
    clientSecrets: clientSecrets({ SCHEME: VALUE }),
    artifacts: new ArtifactStore(),
  };

  /** Every message along the cause chain, which the agent sees too. */
  function chainText(err: Error): string {
    const chain: string[] = [];
    for (let e: unknown = err; e instanceof Error; e = e.cause) chain.push(e.message);
    return chain.join("\n");
  }

  function expectPlaceholderOnly(err: Error) {
    const text = chainText(err).toLowerCase();
    const lower = VALUE.toLowerCase();
    for (let i = 0; i + 4 <= lower.length; i++) expect(text).not.toContain(lower.slice(i, i + 4));
    expect(err.message).toContain("{{secret:SCHEME}}");
  }

  it("is named by its placeholder when the app does not declare the scheme", async () => {
    declares("other");
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url }, options));

    expect(err.message).toContain("does not declare the URL scheme");
    expectPlaceholderOnly(err);
  });

  it("is named by its placeholder when the approval cannot be written", async () => {
    declares("qzxwvkpjmn");
    const reply = exec.reply;
    exec.reply = (cmd, args) =>
      args.includes("com.apple.launchservices.schemeapproval")
        ? { error: new Error(`Command failed: xcrun simctl spawn ${args.slice(1).join(" ")}`) }
        : reply(cmd, args);
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url }, options));

    expect(err.message).toContain("Could not approve the URL scheme");
    expectPlaceholderOnly(err);
  });

  it("is named by its placeholder when another app comes to the front", async () => {
    declares("qzxwvkpjmn");
    front.verdict = { other: { bundleId: "com.example.twin", alertVisible: false } };
    const tool = createLaunchAppTool(makeRegistry());

    const err = await failure(tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url }, options));

    expect(err.message).toContain("If another installed app declares the scheme");
    expectPlaceholderOnly(err);
  });
});

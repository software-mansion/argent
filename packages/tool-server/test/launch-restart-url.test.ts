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

vi.mock("../src/utils/ios-device/devicectl", async (importActual) => ({
  ...(await importActual<typeof import("../src/utils/ios-device/devicectl")>()),
  ensureDeviceReady: vi.fn(async () => {}),
}));

import { ArtifactStore, getFailureSignal, type ClientSecrets } from "@argent/registry";
import type { NativeDevtoolsApi } from "../src/blueprints/native-devtools";
import { createLaunchAppTool } from "../src/tools/launch-app";
import { createRestartAppTool } from "../src/tools/restart-app";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";
import { __resetTypedSecretsForTesting, typedSecrets } from "../src/utils/typed-secrets";

const SIM = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
const PHONE = "00008110-000978540290401E";
const EMULATOR = "emulator-5554";
const BUNDLE_ID = "dev.example.app";
const APP_PATH = "/sims/dev.example.app.app";
const SECRET = "tok-9f8e7d6c5b4a";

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

  it("writes no approval for an https URL", async () => {
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url: "https://example.com/a" });

    expect(simctlSteps()).toEqual([
      ["terminate", SIM, BUNDLE_ID],
      ["openurl", SIM, "https://example.com/a"],
    ]);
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

    expect(err.message).toContain("Could not read the URL schemes");
    expect(getFailureSignal(err)?.error_code).toBe("IOS_RESTART_LAUNCH_FAILED");
  });

  it("refuses launchArgs with url before any device command", async () => {
    const tool = createRestartAppTool(makeRegistry());

    const err = await failure(
      tool.execute!(
        {},
        { udid: SIM, bundleId: BUNDLE_ID, url: "myapp://x", launchArgs: ["-Flag", "YES"] }
      )
    );

    expect(err.message).toContain("cannot be combined on a simulator");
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

describe("url on Android", () => {
  const URL = "myapp://p/a?x=1&y='2'#frag";
  const START = `am start -W -a android.intent.action.VIEW -d 'myapp://p/a?x=1&y='\\''2'\\''#frag' '${BUNDLE_ID}' 2>&1 || true`;

  it("restart-app stops the app, then sends a VIEW intent scoped to the package", async () => {
    const tool = createRestartAppTool(makeRegistry());

    await tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: URL });

    expect(adb.calls).toEqual([
      `cmd package query-activities --brief -a android.intent.action.VIEW -d 'myapp://p/a?x=1&y='\\''2'\\''#frag' '${BUNDLE_ID}'; true`,
      `am force-stop '${BUNDLE_ID}'`,
      START,
    ]);
  });

  it("launch-app sends the intent without stopping the app", async () => {
    const tool = createLaunchAppTool(makeRegistry());

    await tool.execute!({}, { udid: EMULATOR, bundleId: BUNDLE_ID, url: URL });

    expect(adb.calls).toEqual([START]);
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
  const QUERY = `cmd package query-activities --brief -a android.intent.action.VIEW -d 'myapp://x' '${BUNDLE_ID}'; true`;
  // As Android 15 and 16 print it: an activity whose filter has no category DEFAULT is listed, but am start does not reach it.
  const NO_DEFAULT =
    "1 activities found:\n  Activity #0:\n" +
    "    priority=0 preferredOrder=0 match=0x208000 specificIndex=-1 isDefault=false\n" +
    `    ${BUNDLE_ID}/.NoDefault\n`;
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
    front.verdict = { other: { bundleId: "com.apple.springboard", alertVisible: true } };
    const tool = createLaunchAppTool(makeRegistry());

    const err = await failure(tool.execute!({}, { udid: SIM, bundleId: BUNDLE_ID, url }, options));

    expect(err.message).toContain("If another installed app declares the scheme");
    expectPlaceholderOnly(err);
  });
});

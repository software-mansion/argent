import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FAILURE_CODES, FailureError, type DeviceInfo, type Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";
import type { FlowTreeTarget } from "../../src/tools/flows/flow-actions";
import { InvalidToolInputError } from "../../src/utils/capability";

// A `tool: open-url` step that names no `bundleId` sends a custom-scheme link
// to the app `launch` pinned, as `launch` with `url` would minus the restart.
// An `http(s)` link, a step that names its own app, a run with no pin, a
// physical iPhone, and a link the pinned app turns out not to accept run as
// written. The pin holds.

let treeTargets: Array<FlowTreeTarget | undefined>;
vi.mock("../../src/tools/flows/flow-ios-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-ios-tree")>()),
  queryIosSimulatorFlowTree: vi.fn(
    async (_r: unknown, _d: unknown, target?: FlowTreeTarget): Promise<DescribeTreeData> => {
      treeTargets.push(target ? { ...target } : undefined);
      return { tree: screen(), source: "ax-service" };
    }
  ),
  queryIosDeviceFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: screen(),
    source: "native-devtools",
  })),
  readIosSimulatorUiTree: vi.fn(async () => ({
    schemaVersion: 1,
    source: "ax-service",
    roots: [],
    truncated: false,
    foregroundApp: APP,
    unsupportedFields: [],
    degraded: false,
  })),
}));
vi.mock("../../src/tools/flows/flow-android-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-android-tree")>()),
  queryAndroidFullHierarchy: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: screen(),
    source: "android-devtools",
  })),
}));

import {
  createRunFlowTool,
  launchNoteWarning,
  pinnedUrlReceiver,
  type FlowRunResult,
} from "../../src/tools/flows/flow-run";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const IOS = "00000000-0000-0000-0000-0000000000ab";
const ANDROID = "emulator-5554";
const PHONE = "00008120-000A44443333801E";
const APP = "com.acme.app";
let tmpDir: string;

function screen(): DescribeNode {
  const frame = { x: 0.1, y: 0.1, width: 0.8, height: 0.1 };
  return {
    role: "AXWindow",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: [{ role: "AXOther", frame, children: [], identifier: "ready", label: "Ready" }],
  };
}

/** Every open-url call of the run, in order. */
let opens: Array<Record<string, unknown>>;
/** What open-url throws when a call names an app. */
let refusal: Error | undefined;
/** The run's signal; a test can abort it during the call that names an app. */
let controller: AbortController;
let abortOnRefusal: boolean;
/** What open-url returns when a call names an app, in place of opening it. */
let blocked: unknown;
/** The note open-url returns when a call names an app. */
let appNote: string | undefined;
/** The note open-url returns when a call names no app: advice on web links. */
let webNote: string | undefined;
/** What open-url throws when a call names no app. */
let writtenRefusal: Error | undefined;
/** The prompt that holds the link when a call names no app, as open-url reports it. */
let writtenPrompt: Record<string, unknown> | undefined;
/** The note launch-app and restart-app return. */
let launchNote: string | undefined;
/** A tool that aborts the run during its call, then resolves, as a check cut short does. */
let abortDuring: string | undefined;

function registry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "list-devices") return { devices: [] };
      if (id === abortDuring) controller.abort();
      if (id === "launch-app" || id === "restart-app") {
        return { [id === "launch-app" ? "launched" : "restarted"]: true, note: launchNote };
      }
      if (id === "open-url") {
        opens.push(args);
        if (args.bundleId !== undefined && refusal) {
          if (abortOnRefusal) controller.abort();
          throw refusal;
        }
        if (args.bundleId === undefined && writtenRefusal) throw writtenRefusal;
        if (args.bundleId === undefined && writtenPrompt)
          return { opened: false, url: args.url, ...writtenPrompt };
        if (args.bundleId !== undefined && blocked) return blocked;
        if (args.bundleId !== undefined && appNote)
          return { opened: true, url: args.url, note: appNote };
        return { opened: true, url: args.url, ...(webNote ? { note: webNote } : {}) };
      }
      return { ok: true };
    }),
    resolveService: vi.fn(async (urn: string) =>
      urn.startsWith("AndroidDevtools") ? { isReady: () => true } : {}
    ),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;
}

async function run(steps: string, device = IOS, launch = true, shutdown = "") {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  const key = device === ANDROID ? "android" : "ios";
  const first = launch ? `  - launch: { ${key}: ${APP} }\n` : "";
  await fs.writeFile(
    path.join(dir, "link.yaml"),
    `version: 3\nsteps:\n${first}${steps}  - assert: { visible: { id: ready } }\n` +
      (shutdown ? `shutdown:\n${shutdown}` : ""),
    "utf8"
  );
  const r = await createRunFlowTool(registry()).execute(
    {},
    { name: "link", project_root: tmpDir, device },
    { signal: controller.signal } as never
  );
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r as FlowRunResult;
}

const statuses = (r: FlowRunResult) => r.steps.map((s) => `${s.kind}:${s.status}`);
const openStep = (url: string, extra = "") =>
  `  - tool: open-url\n    args: { url: "${url}"${extra} }\n`;

beforeEach(async () => {
  treeTargets = [];
  opens = [];
  refusal = undefined;
  controller = new AbortController();
  abortOnRefusal = false;
  blocked = undefined;
  appNote = undefined;
  webNote = undefined;
  writtenRefusal = undefined;
  writtenPrompt = undefined;
  launchNote = undefined;
  abortDuring = undefined;
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-open-url-pin-"));
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("tool: open-url after a launch", () => {
  it.each([
    ["an iOS simulator", IOS],
    ["Android", ANDROID],
  ])("sends a custom-scheme link to the pinned app on %s", async (_n, device) => {
    const r = await run(openStep("acme://orders/7?a=1&b=2"), device);

    expect(statuses(r)).toEqual(["launch:pass", "tool:pass", "assert:pass"]);
    expect(opens).toEqual([
      expect.objectContaining({ url: "acme://orders/7?a=1&b=2", bundleId: APP }),
    ]);
    // The report says which app got the link.
    expect(r.steps[1]!.args).toMatchObject({ bundleId: APP });
  });

  it("routes a mixed-case scheme and sends the URL as the file writes it", async () => {
    // A simulator looks up the scheme approval by the scheme's own casing.
    const r = await run(openStep("AcMe://Orders/7"));

    expect(statuses(r)).toEqual(["launch:pass", "tool:pass", "assert:pass"]);
    expect(opens).toEqual([expect.objectContaining({ url: "AcMe://Orders/7", bundleId: APP })]);
  });

  it("keeps the pin for the reads after it", async () => {
    await run(openStep("acme://home"));

    expect(treeTargets.length).toBeGreaterThan(0);
    expect(treeTargets.every((t) => t?.bundleId === APP)).toBe(true);
  });

  it.each([["https://acme.example/orders/7"], ["HTTP://acme.example/x"]])(
    "leaves %s to the system's routing",
    async (url) => {
      const r = await run(openStep(url));

      expect(statuses(r)).toEqual(["launch:pass", "tool:pass", "assert:pass"]);
      expect(opens).toEqual([expect.not.objectContaining({ bundleId: expect.anything() })]);
    }
  );

  it("keeps the app a step names", async () => {
    await run(openStep("acme://home", ", bundleId: com.other.app"));

    expect(opens).toEqual([expect.objectContaining({ bundleId: "com.other.app" })]);
  });

  it("names no app when no launch pinned one", async () => {
    const r = await run(openStep("acme://home"), IOS, false);

    expect(statuses(r)).toEqual(["tool:pass", "assert:pass"]);
    expect(opens).toEqual([expect.not.objectContaining({ bundleId: expect.anything() })]);
  });

  it.each([
    [
      "an iOS app that does not declare the scheme",
      IOS,
      new InvalidToolInputError("com.acme.app does not declare the URL scheme 'other'.", {
        failure_stage: "ios_launch_url_scheme_undeclared",
      }),
    ],
    [
      "an iOS link the launch helper does not take as a URL",
      IOS,
      new InvalidToolInputError("The simulator does not accept `url` as a URL.", {
        failure_stage: "ios_launch_url_helper_invalid_url",
      }),
    ],
    [
      "an iOS app that is no longer installed",
      IOS,
      new InvalidToolInputError(
        "com.acme.app is not installed on X. Install it with reinstall-app.",
        {
          failure_stage: "ios_launch_url_app_container",
          error_kind: "not_found",
        }
      ),
    ],
    [
      "an Android package that is no longer installed",
      ANDROID,
      new FailureError("Could not open the URL in com.acme.app. It is not installed.", {
        error_code: FAILURE_CODES.ANDROID_OPEN_URL_FAILED,
        failure_stage: "android_launch_url_not_installed",
        failure_area: "tool_server",
        error_kind: "not_found",
      }),
    ],
    [
      "an Android package with no activity for the link",
      ANDROID,
      new FailureError("com.acme.app has no activity that accepts the URL.", {
        error_code: FAILURE_CODES.ANDROID_OPEN_URL_FAILED,
        failure_stage: "android_launch_url_unresolved",
        failure_area: "tool_server",
        error_kind: "subprocess",
      }),
    ],
  ])("runs the step as written for %s", async (_n, device, err) => {
    refusal = err;

    const r = await run(openStep("other://x"), device);

    expect(statuses(r)).toEqual(["launch:pass", "tool:pass", "assert:pass"]);
    expect(opens).toEqual([
      expect.objectContaining({ bundleId: APP }),
      expect.not.objectContaining({ bundleId: expect.anything() }),
    ]);
    expect(r.steps[1]!.args).not.toHaveProperty("bundleId");
  });

  it("reports the step as written, with no warning, when it ran as written", async () => {
    refusal = new InvalidToolInputError("com.acme.app does not declare the URL scheme 'other'.", {
      failure_stage: "ios_launch_url_scheme_undeclared",
    });
    webNote = "Opening the link through the system can show a browser.";

    const r = await run(openStep("other://x"));

    expect(statuses(r)).toEqual(["launch:pass", "tool:pass", "assert:pass"]);
    expect(r.steps[1]!.result).toMatchObject({ note: webNote });
    expect(r.steps[1]!.warning).toBeUndefined();
  });

  it.each([
    ["after the pinned app refused the link", true],
    ["with no pinned app", false],
  ])("warns that the link waits behind a prompt when it ran as written %s", async (_n, launch) => {
    refusal = new InvalidToolInputError("com.acme.app does not declare the URL scheme 'other'.", {
      failure_stage: "ios_launch_url_scheme_undeclared",
    });
    const note = "iOS asks whether to open the app, so the URL has not opened.";
    writtenPrompt = {
      note,
      pendingAlert: { title: "Open in “Other”?", buttons: ["Cancel", "Open"] },
    };

    const r = await run(openStep("other://x"), IOS, launch);
    const step = r.steps[launch ? 1 : 0]!;

    expect(step.status).toBe("pass");
    expect(step.result).toMatchObject({
      opened: false,
      pendingAlert: { buttons: ["Cancel", "Open"] },
    });
    expect(step.warning).toBe(note);
    expect(step.args).not.toHaveProperty("bundleId");
  });

  it("fails the step with the error of the open as written", async () => {
    refusal = new InvalidToolInputError("com.acme.app does not declare the URL scheme 'other'.", {
      failure_stage: "ios_launch_url_scheme_undeclared",
    });
    writtenRefusal = new FailureError("Failed to open URL on iOS simulator X.", {
      error_code: FAILURE_CODES.IOS_OPEN_URL_FAILED,
      failure_stage: "ios_open_url_simctl_openurl",
      failure_area: "tool_server",
      error_kind: "subprocess",
    });

    const r = await run(openStep("other://x"));

    expect(statuses(r)).toEqual(["launch:pass", "tool:error", "assert:skip"]);
    expect(r.steps[1]!.reason).toContain("Failed to open URL on iOS simulator X.");
    expect(opens).toHaveLength(2);
  });

  it.each([
    [IOS, FAILURE_CODES.IOS_OPEN_URL_FAILED, "ios_launch_url_simctl_openurl"],
    // simctl failed to read the app's container: the app may well be installed.
    [IOS, FAILURE_CODES.IOS_OPEN_URL_FAILED, "ios_launch_url_app_container"],
    // A chooser is on screen: the system would show one again.
    [ANDROID, FAILURE_CODES.ANDROID_OPEN_URL_FAILED, "android_launch_url_chooser"],
  ])(
    "fails the step on any other error of the pinned app, without a second open (%s, %s)",
    async (device, code, stage) => {
      refusal = new FailureError("Failed to open the URL in com.acme.app.", {
        error_code: code,
        failure_stage: stage,
        failure_area: "tool_server",
        error_kind: "subprocess",
      });

      const r = await run(openStep("acme://home"), device);

      expect(statuses(r)).toEqual(["launch:pass", "tool:error", "assert:skip"]);
      expect(r.steps[1]!.reason).toContain("Failed to open the URL in com.acme.app.");
      expect(opens).toHaveLength(1);
    }
  );

  it("passes with the app's note as the step warning when an alert may cover the app", async () => {
    appNote = "A system alert shows over com.acme.app. Read the screen with describe.";

    const r = await run(openStep("acme://home"));

    expect(statuses(r)).toEqual(["launch:pass", "tool:pass", "assert:pass"]);
    expect(r.steps[1]!.warning).toBe(appNote);
  });

  it("does not show the web-link advice of an open-url step it did not route", async () => {
    webNote = "Opening the link through the system can show a browser.";

    const r = await run(openStep("https://acme.com/x"));

    expect(r.steps[1]!.result).toMatchObject({ note: webNote });
    expect(r.steps[1]!.warning).toBeUndefined();
  });

  it("fails the step with its own message when the app's URL schemes cannot be read", async () => {
    refusal = new FailureError(
      "Could not read the URL schemes of com.acme.app on X, so the URL was not opened.",
      {
        error_code: FAILURE_CODES.IOS_OPEN_URL_FAILED,
        failure_stage: "ios_launch_url_info_plist",
        failure_area: "tool_server",
        error_kind: "subprocess",
      }
    );

    const r = await run(openStep("acme://orders/7"));

    expect(statuses(r)).toEqual(["launch:pass", "tool:error", "assert:skip"]);
    expect(r.steps[1]!.reason).toContain("Could not read the URL schemes of com.acme.app");
    expect(opens).toHaveLength(1);
  });

  it("fails the step when native devtools blocks the open, and keeps the pin", async () => {
    blocked = { status: "init_failed", message: "native devtools could not start" };

    const r = await run(
      openStep("acme://home"),
      IOS,
      true,
      "  - assert: { visible: { id: ready } }\n"
    );

    expect(statuses(r)).toEqual(["launch:pass", "tool:fail", "assert:skip", "assert:pass"]);
    expect(r.steps[1]!.reason).toContain("open-url did not run (init_failed)");
    expect(opens).toHaveLength(1);
    expect(treeTargets.at(-1)).toMatchObject({ bundleId: APP });
  });

  it("does not run the step again when the run is aborted during the first open", async () => {
    refusal = new InvalidToolInputError("com.acme.app does not declare the URL scheme 'other'.", {
      failure_stage: "ios_launch_url_scheme_undeclared",
    });
    abortOnRefusal = true;

    const r = await run(openStep("other://x"));

    expect(opens).toHaveLength(1);
    expect(r.steps[1]?.status).not.toBe("pass");
  });
});

describe("tool: open-url on a physical iPhone", () => {
  // As on the phone: devicectl starts the named app with any link it is
  // given, and refuses a custom scheme that names no app.
  beforeEach(() => {
    writtenRefusal = new InvalidToolInputError(
      "devicectl cannot resolve which app handles this URL scheme on a physical device. " +
        "Pass bundleId naming the app that receives the URL, or use launch-app to open the app directly."
    );
  });

  it.each([["shortcuts://run-shortcut?name=x"], ["App-prefs:General"], ["other-app://oauth"]])(
    "runs %s as written, so a scheme the app may not own fails with the advice to pass bundleId",
    async (url) => {
      const r = await run(openStep(url), PHONE);

      expect(statuses(r)).toEqual(["launch:pass", "tool:error", "assert:skip"]);
      expect(r.steps[1]!.reason).toMatch(/Pass bundleId/);
      expect(opens).toEqual([expect.not.objectContaining({ bundleId: expect.anything() })]);
    }
  );
});

describe("a run aborted while a step's tool still runs", () => {
  it.each([
    ["a tool: open-url step routed to the pinned app", "open-url", openStep("acme://home")],
    [
      "a tool: launch-app step",
      "launch-app",
      "  - tool: launch-app\n    args: { bundleId: com.acme.app }\n",
    ],
  ])("does not report %s as passed when the tool resolves", async (_n, tool, step) => {
    abortDuring = tool;

    const r = await run(step);

    expect(r.steps[1]?.status).toBe("skip");
  });

  it("does not report the launch as passed when restart-app resolves", async () => {
    abortDuring = "restart-app";

    const r = await run("");

    expect(r.steps[0]?.status).toBe("skip");
  });
});

describe("the app's note on a launch step", () => {
  const COVERED = "A system alert is showing over the app. Read the screen with describe.";
  const TIMEOUT =
    "Android started the app, but its launch wait ended first (Status: timeout). Wait for the app's screen before the next action.";
  const launchAppStep = (extra = "") =>
    `  - tool: launch-app\n    args: { bundleId: com.acme.app${extra} }\n`;

  it("shows a covered note of a launch entry as its warning", async () => {
    launchNote = COVERED;

    const r = await run("");

    expect(r.steps[0]!.warning).toBe(COVERED);
  });

  it.each([
    ["an iOS simulator", IOS],
    ["Android", ANDROID],
  ])("shows a covered note of tool: launch-app with a url as its warning on %s", async (_n, d) => {
    const r0 = await run(launchAppStep(', url: "acme://x"'), d);
    expect(r0.steps[1]!.warning).toBeUndefined();
    launchNote = COVERED;

    const r = await run(launchAppStep(', url: "acme://x"'), d);

    expect(statuses(r)).toEqual(["launch:pass", "tool:pass", "assert:pass"]);
    expect(r.steps[1]!.warning).toBe(COVERED);
  });

  it("shows the Android launch-wait note of tool: launch-app without a url", async () => {
    launchNote = TIMEOUT;

    const r = await run(launchAppStep(), ANDROID);

    expect(r.steps[1]!.warning).toBe(TIMEOUT);
  });

  it("shows the note of tool: restart-app as launch shows it", async () => {
    launchNote = TIMEOUT;

    const r = await run("  - tool: restart-app\n    args: { bundleId: com.acme.app }\n", ANDROID);

    expect(r.steps[0]!.warning).toBe(launchNote);
    expect(r.steps[1]!.warning).toBe(launchNote);
  });
});

describe("the launch notes a step shows as its warning", () => {
  const device = (platform: DeviceInfo["platform"], kind: DeviceInfo["kind"]): DeviceInfo => ({
    id: "X",
    platform,
    kind,
  });
  const note = { note: "n" };
  const withUrl = { bundleId: APP, url: "acme://x" };

  it.each([
    ["restart-app on a Mac app", "restart-app", { bundleId: APP }, device("macos", "app")],
    [
      "launch-app with a url on an iOS simulator",
      "launch-app",
      withUrl,
      device("ios", "simulator"),
    ],
    ["open-url with bundleId on Android", "open-url", withUrl, device("android", "emulator")],
    [
      "launch-app without a url on Android",
      "launch-app",
      { bundleId: APP },
      device("android", "emulator"),
    ],
  ])("include %s", (_n, tool, args, d) => {
    expect(launchNoteWarning(tool, args, note, d)).toBe("n");
  });

  it.each([
    [
      "launch-app on a Mac app (already running)",
      "launch-app",
      { bundleId: APP },
      device("macos", "app"),
    ],
    [
      "launch-app with a url on a physical iPhone (signing)",
      "launch-app",
      withUrl,
      device("ios", "device"),
    ],
    [
      "open-url with bundleId on a physical iPhone (Safari)",
      "open-url",
      withUrl,
      device("ios", "device"),
    ],
    ["open-url without bundleId", "open-url", { url: "https://x" }, device("ios", "simulator")],
    ["a tool that starts no app", "describe", withUrl, device("ios", "simulator")],
  ])("leave out %s", (_n, tool, args, d) => {
    expect(launchNoteWarning(tool, args, note, d)).toBeUndefined();
  });
});

describe("the app a tool: open-url step sends its link to", () => {
  const device = (platform: DeviceInfo["platform"], kind: DeviceInfo["kind"]): DeviceInfo => ({
    id: "X",
    platform,
    kind,
  });
  const args = { url: "acme://orders/7" };

  it.each([
    ["an iOS simulator", device("ios", "simulator")],
    ["Android", device("android", "emulator")],
  ])("is the pinned app on %s", (_n, d) => {
    expect(pinnedUrlReceiver("open-url", args, d, APP)).toBe(APP);
  });

  // Measured on an iOS 27.0 simulator: Messages and Maps take these links also
  // from an app that declares the scheme.
  it.each([["sms"], ["maps"]])("leaves %s to the system on an iOS simulator", (scheme) => {
    const d = device("ios", "simulator");
    expect(pinnedUrlReceiver("open-url", { url: `${scheme}:x` }, d, APP)).toBeUndefined();
  });

  // The simulator has no Mail, Phone, or FaceTime: it offers these links to the
  // app that declares the scheme, as it offers a custom scheme.
  it.each([["mailto"], ["tel"], ["facetime"], ["facetime-audio"]])(
    "sends a %s link to the pinned app on an iOS simulator",
    (scheme) => {
      const d = device("ios", "simulator");
      expect(pinnedUrlReceiver("open-url", { url: `${scheme}:x` }, d, APP)).toBe(APP);
    }
  );

  it("sends a tel link to the pinned app on Android, which checks that the app takes it", () => {
    expect(
      pinnedUrlReceiver("open-url", { url: "tel:123" }, device("android", "emulator"), APP)
    ).toBe(APP);
  });

  it.each([
    ["a physical iPhone", device("ios", "device")],
    ["an Argent Cloud simulator", device("ios-remote", "simulator")],
    ["HarmonyOS", device("harmony", "device")],
    ["a Mac app", device("macos", "app")],
    ["Chromium", device("chromium", "app")],
    ["Vega", device("vega", "vvd")],
  ])("is not set on %s", (_n, d) => {
    expect(pinnedUrlReceiver("open-url", args, d, APP)).toBeUndefined();
  });
});

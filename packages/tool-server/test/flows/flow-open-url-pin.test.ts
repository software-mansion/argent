import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { FAILURE_CODES, FailureError, type DeviceInfo, type Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";
import type { FlowTreeTarget } from "../../src/tools/flows/flow-actions";
import { InvalidToolInputError } from "../../src/utils/capability";
import { URL_NOT_ACCEPTED_STAGE } from "../../src/utils/launch-url";

// A `tool: open-url` step that names no `bundleId` sends a custom-scheme link
// to the app `launch` pinned, as `launch` with `url` would minus the restart.
// An `http(s)` link, a step that names its own app, a run with no pin, and a
// link the pinned app turns out not to accept run as written. The pin holds.

let treeTargets: Array<FlowTreeTarget | undefined>;
vi.mock("../../src/tools/flows/flow-ios-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-ios-tree")>()),
  queryIosSimulatorFlowTree: vi.fn(
    async (_r: unknown, _d: unknown, target?: FlowTreeTarget): Promise<DescribeTreeData> => {
      treeTargets.push(target ? { ...target } : undefined);
      return { tree: screen(), source: "ax-service" };
    }
  ),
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
  pinnedUrlReceiver,
  type FlowRunResult,
} from "../../src/tools/flows/flow-run";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const IOS = "00000000-0000-0000-0000-0000000000ab";
const ANDROID = "emulator-5554";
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

function registry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "list-devices") return { devices: [] };
      if (id === "open-url") {
        opens.push(args);
        if (args.bundleId !== undefined && refusal) {
          if (abortOnRefusal) controller.abort();
          throw refusal;
        }
        if (args.bundleId !== undefined && blocked) return blocked;
        if (args.bundleId !== undefined && appNote)
          return { opened: true, url: args.url, note: appNote };
        return { opened: true, url: args.url };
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
        failure_stage: URL_NOT_ACCEPTED_STAGE.iosSchemeUndeclared,
      }),
    ],
    [
      "an iOS link the launch helper does not take as a URL",
      IOS,
      new InvalidToolInputError("The simulator does not accept `url` as a URL.", {
        failure_stage: URL_NOT_ACCEPTED_STAGE.iosHelperInvalidUrl,
      }),
    ],
    [
      "an Android package with no activity for the link",
      ANDROID,
      new FailureError("com.acme.app has no activity that accepts the URL.", {
        error_code: FAILURE_CODES.ANDROID_OPEN_URL_FAILED,
        failure_stage: URL_NOT_ACCEPTED_STAGE.androidUnresolved,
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

  it.each([
    [IOS, FAILURE_CODES.IOS_OPEN_URL_FAILED, "ios_launch_url_simctl_openurl"],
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
    appNote = "advice";

    const r = await run(openStep("https://acme.com/x"));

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
      failure_stage: URL_NOT_ACCEPTED_STAGE.iosSchemeUndeclared,
    });
    abortOnRefusal = true;

    const r = await run(openStep("other://x"));

    expect(opens).toHaveLength(1);
    expect(r.steps[1]?.status).not.toBe("pass");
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
    ["a physical iPhone", device("ios", "device")],
    ["Android", device("android", "emulator")],
  ])("is the pinned app on %s", (_n, d) => {
    expect(pinnedUrlReceiver("open-url", args, d, APP)).toBe(APP);
  });

  it.each([
    ["mailto", device("ios", "simulator")],
    ["tel", device("ios", "device")],
  ])("leaves the Apple app scheme %s to the system on iOS", (scheme, d) => {
    expect(pinnedUrlReceiver("open-url", { url: `${scheme}:x` }, d, APP)).toBeUndefined();
  });

  it("sends a tel link to the pinned app on Android, which checks that the app takes it", () => {
    expect(
      pinnedUrlReceiver("open-url", { url: "tel:123" }, device("android", "emulator"), APP)
    ).toBe(APP);
  });

  it.each([
    ["an Argent Cloud simulator", device("ios-remote", "simulator")],
    ["HarmonyOS", device("harmony", "device")],
    ["a Mac app", device("macos", "app")],
    ["Chromium", device("chromium", "app")],
    ["Vega", device("vega", "vvd")],
  ])("is not set on %s", (_n, d) => {
    expect(pinnedUrlReceiver("open-url", args, d, APP)).toBeUndefined();
  });
});

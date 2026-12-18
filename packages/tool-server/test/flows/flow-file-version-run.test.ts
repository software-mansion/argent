import { beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ServiceState, type Registry } from "@argent/registry";
import type { AXTreeResponse } from "../../src/blueprints/ax-service";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";
import { useMacosAppsFlag } from "../helpers/macos-apps-flag";
import { claimKey, deviceClaims } from "../../src/utils/device-claims";

// Runs of each file version through the REAL `e2e-execute`. On an iOS simulator
// a file older than `version: 3` runs on the runner from before version 3
// (version-2/), which reads the view hierarchy; a version 3 file runs on the
// current runner, which reads the accessibility tree. A physical iPhone,
// Android and a Mac app run every version on the current runner.
//
// The simulator sources are real behind mocked services, so a test sees which
// service and which native devtools method a read used. The physical-device,
// Android and Mac app sources answer a fixed tree. Pass-through spies record
// which runner read the tree and from which source.

/** One entry per tree read, in order: the runner that read it. */
let runners: string[];
/** One entry per tree read, in order: the source it went to. */
let sources: string[];
/** Calls of `readIosSimulatorUiTree` outside a tree read: the current runner's launch gate. */
let axGateReads: number;

vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/flows/flow-tree")>();
  return {
    ...actual,
    fetchFlowTree: vi.fn((...args: Parameters<typeof actual.fetchFlowTree>) => {
      runners.push("current");
      return actual.fetchFlowTree(...args);
    }),
  };
});
vi.mock("../../src/tools/flows/version-2/flow-tree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/flows/version-2/flow-tree")>();
  return {
    ...actual,
    fetchFlowTree: vi.fn((...args: Parameters<typeof actual.fetchFlowTree>) => {
      runners.push("version-2");
      return actual.fetchFlowTree(...args);
    }),
  };
});
vi.mock("../../src/tools/flows/version-2/flow-ios-tree", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/tools/flows/version-2/flow-ios-tree")>();
  return {
    ...actual,
    queryFullHierarchyTree: vi.fn((...args: Parameters<typeof actual.queryFullHierarchyTree>) => {
      sources.push("vh");
      return actual.queryFullHierarchyTree(...args);
    }),
  };
});
vi.mock("../../src/tools/flows/flow-ios-tree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/flows/flow-ios-tree")>();
  return {
    ...actual,
    queryIosSimulatorFlowTree: vi.fn(
      (...args: Parameters<typeof actual.queryIosSimulatorFlowTree>) => {
        sources.push("ax");
        return actual.queryIosSimulatorFlowTree(...args);
      }
    ),
    readIosSimulatorUiTree: vi.fn((...args: Parameters<typeof actual.readIosSimulatorUiTree>) => {
      axGateReads += 1;
      return actual.readIosSimulatorUiTree(...args);
    }),
    queryIosDeviceFlowTree: vi.fn(async (): Promise<DescribeTreeData> => {
      sources.push("device");
      return { tree: fixedTree(), source: "xcuitest-runner" };
    }),
  };
});
vi.mock("../../src/tools/flows/flow-android-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-android-tree")>()),
  queryAndroidFullHierarchy: vi.fn(async (): Promise<DescribeTreeData> => {
    sources.push("android");
    return { tree: fixedTree(), source: "android-devtools" };
  }),
}));

vi.mock("../../src/tools/flows/flow-macos-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-macos-tree")>()),
  queryMacosTree: vi.fn(async (): Promise<DescribeTreeData> => {
    sources.push("macos");
    return { tree: fixedTree(), source: "macos-devtools" };
  }),
}));

import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow, type FlowFile, type FlowSelector } from "../../src/tools/flows/flow-utils";

const LOCAL = "00000000-0000-0000-0000-0000000000ab";
const REMOTE = `remote:${LOCAL}`;
const PHONE = "00008110-000978540290401E";
const ANDROID = "emulator-5554";
const MAC_APP = "macos-app-com.example.mac";
const APP = "com.example.app";

const ROW = { x: 0.1, y: 0.1, width: 0.8, height: 0.05 };
const FIELD = { x: 0.1, y: 0.2, width: 0.8, height: 0.05 };
const AX_ROW = { x: 0.1, y: 0.3, width: 0.8, height: 0.05 };

/** The physical-device, Android and Mac app tree: a ready row and an empty text field. */
function fixedTree(): DescribeNode {
  const n = (partial: Partial<DescribeNode>): DescribeNode => ({
    role: "AXStaticText",
    frame: ROW,
    children: [],
    ...partial,
  });
  return n({
    role: "AXWindow",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: [
      n({ identifier: "ready", label: "Ready" }),
      n({ identifier: "email", role: "AXTextField", frame: FIELD }),
    ],
  });
}

/** What the accessibility tree shows: the ready row, an empty field and an AX-only row. */
function axTree(foregroundApp: string): AXTreeResponse {
  return {
    alertVisible: false,
    screenFrame: { width: 400, height: 800 },
    nodes: [
      { index: 0, label: foregroundApp, bundleId: foregroundApp },
      { index: 1, parentIndex: 0, identifier: "ready", label: "Ready", frame: ROW },
      { index: 2, parentIndex: 0, identifier: "email", traits: ["textEntry"], frame: FIELD },
      { index: 3, parentIndex: 0, label: "AX Only", traits: ["staticText"], frame: AX_ROW },
    ],
    truncated: false,
    foregroundApp,
    interfaceOrientation: "portrait",
    treeVersion: 3,
  };
}

/** What `getFullHierarchy` returns: the ready row, an empty field and a VH-only view. */
function viewHierarchy(emailFocused = false) {
  const at = (r: typeof ROW) => ({
    x: r.x * 400,
    y: r.y * 800,
    width: r.width * 400,
    height: r.height * 800,
  });
  const full = { x: 0, y: 0, width: 400, height: 800 };
  return {
    windows: [
      {
        className: "UIWindow",
        frame: full,
        windowFrame: full,
        children: [
          { className: "RCTView", identifier: "ready", label: "Ready", windowFrame: at(ROW) },
          {
            className: "UITextField",
            identifier: "email",
            windowFrame: at(FIELD),
            ...(emailFocused ? { firstResponder: true } : {}),
          },
          { className: "RCTView", identifier: "vh-only", windowFrame: at(AX_ROW) },
        ],
      },
    ],
  };
}

interface Device {
  registry: Registry;
  /** Service URNs the run resolved, by namespace. */
  services: string[];
  /** Native devtools calls, as `<method>:<arg>`. */
  native: string[];
  /** The arguments of each `restart-app` call. */
  restarts: Record<string, unknown>[];
  /** The args of each `keyboard` call. */
  keyboard: Record<string, unknown>[];
  /** The args of each `open-url` call. */
  opens: Record<string, unknown>[];
}

function device(
  opts: {
    nativeDevtoolsDown?: boolean;
    /** Native devtools connects this long after each launch. */
    connectAfterMs?: number;
    /** When the email field holds focus: from the start, or once a tap lands. */
    emailFocus?: "always" | "after-tap";
  } = {}
): Device {
  const d: Device = {
    services: [],
    native: [],
    restarts: [],
    keyboard: [],
    opens: [],
    registry: undefined as unknown as Registry,
  };
  let tapped = false;
  let foreground = APP;
  let launchedAt = Date.now();
  const since = (ms = 0) => Date.now() - launchedAt >= ms;
  const nativeDevtools = {
    isConnected: (id: string) => {
      d.native.push(`isConnected:${id}`);
      return id === APP && since(opts.connectAfterMs);
    },
    listConnectedBundleIds: () => (since(opts.connectAfterMs) ? [APP] : []),
    getAppState: async (id: string) => ({
      bundleId: id,
      applicationState: "active",
      foregroundActiveSceneCount: 1,
      foregroundInactiveSceneCount: 0,
      backgroundSceneCount: 0,
      unattachedSceneCount: 0,
      isFrontmostCandidate: true,
    }),
    appConnectionState: async () => (since(opts.connectAfterMs) ? "connected" : "connecting"),
    reverifyEnv: async () => {},
    queryViewHierarchy: async (id: string, method: string, params?: { points?: unknown[] }) => {
      d.native.push(`${method}:${id}`);
      // The hit check: nothing covers an element, and no control is left out.
      if (method === "ViewHierarchy.hitTestPoints") {
        return { results: (params?.points ?? []).map(() => ({ self: true })), controls: [] };
      }
      return viewHierarchy(
        opts.emailFocus === "always" || (opts.emailFocus === "after-tap" && tapped)
      );
    },
  };
  d.registry = {
    getServiceState: () => ServiceState.RUNNING,
    resolveService: async (urn: string) => {
      const namespace = urn.split(":")[0]!;
      d.services.push(namespace);
      if (namespace === "NativeDevtools") {
        if (opts.nativeDevtoolsDown) throw new Error("socket closed");
        return nativeDevtools;
      }
      if (namespace === "AXService")
        return { degraded: false, tree: async () => axTree(foreground) };
      if (namespace === "AndroidDevtools") return { isReady: () => true };
      return {};
    },
    invokeTool: async (id: string, args: Record<string, unknown>, options?: object) => {
      if (id === "list-devices") {
        return {
          devices: [{ platform: "ios", kind: "simulator", udid: LOCAL, state: "Booted" }],
        };
      }
      // A nested run on the same device, as the real registry runs it.
      if (id === "e2e-execute") {
        return createRunFlowTool(d.registry).execute({}, args as never, options as never);
      }
      if (id === "restart-app") d.restarts.push(args);
      if (id === "gesture-tap") tapped = true;
      if (id === "keyboard") d.keyboard.push(args);
      if (id === "open-url") d.opens.push(args);
      if ((id === "restart-app" || id === "launch-app") && typeof args.bundleId === "string") {
        foreground = args.bundleId;
        launchedAt = Date.now();
      }
      return { ok: true };
    },
    getTool: (id: string) => ({
      inputSchema: {
        properties:
          id === "e2e-execute" ? { name: {}, project_root: {}, device: {} } : { udid: {} },
      },
    }),
  } as unknown as Registry;
  return d;
}

type Step = FlowFile["steps"][number];

let root: string;

async function writeFlow(name: string, version: number | undefined, steps: Step[]) {
  const dir = path.join(root, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, `${name}.yaml`),
    fileText(version, { executionPrerequisite: "", steps }),
    "utf8"
  );
}

/** The YAML of `flow` at `version`; without the `version` line when `version` is unset, as an older Argent wrote it. */
function fileText(version: number | undefined, flow: FlowFile): string {
  const yaml = serializeFlow(flow).replace(/^version: \d+\n/, "");
  return version === undefined ? yaml : `version: ${version}\n${yaml}`;
}

async function run(d: Device, deviceId: string, name = "flow"): Promise<FlowRunResult> {
  const r = await createRunFlowTool(d.registry).execute(
    {},
    { name, project_root: root, device: deviceId },
    { signal: new AbortController().signal } as never
  );
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r;
}

const statuses = (r: FlowRunResult): string[] => r.steps.map((s) => `${s.kind}:${s.status}`);

const assertVisible = (selector: FlowSelector): Step => ({
  kind: "assert",
  condition: "visible",
  selector,
});
const VH_ONLY = assertVisible({ identifier: "vh-only" });
const AX_ONLY = assertVisible({ text: "AX Only" });
const READY = assertVisible({ identifier: "ready" });

beforeEach(async () => {
  runners = [];
  sources = [];
  axGateReads = 0;
  // Removed by its own test's teardown: the concurrent tests below overwrite
  // `root`, so an afterEach would remove only the last one.
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-file-version-run-"));
  root = dir;
  return () => fs.rm(dir, { recursive: true, force: true });
});

describe("the runner each version runs on", () => {
  it.each([
    ["a version-less", undefined, LOCAL],
    ["a version 1", 1, LOCAL],
    ["a version 2", 2, LOCAL],
    ["a version-less", undefined, REMOTE],
    ["a version 2", 2, REMOTE],
  ])(
    "%s file on simulator %s runs on the runner from before version 3, on the view hierarchy",
    async (_n, version, id) => {
      await writeFlow("flow", version, [VH_ONLY]);
      const d = device();

      const result = await run(d, id);

      expect(statuses(result)).toEqual(["assert:pass"]);
      expect(runners).toEqual(["version-2"]);
      expect(sources).toEqual(["vh"]);
      expect(d.native).toContain(`ViewHierarchy.getFullHierarchy:${APP}`);
      expect(d.services).not.toContain("AXService");
    }
  );

  it.each([LOCAL, REMOTE])(
    "a version 3 file on simulator %s runs on the current runner, on the accessibility tree",
    async (id) => {
      await writeFlow("flow", 3, [AX_ONLY]);
      const d = device();

      const result = await run(d, id);

      expect(statuses(result)).toEqual(["assert:pass"]);
      expect(runners).toEqual(["current"]);
      expect(sources).toEqual(["ax"]);
      // The library answers the hit check, but the tree is not its view hierarchy.
      expect(d.native).not.toContain(`ViewHierarchy.getFullHierarchy:${APP}`);
    }
  );

  async function runsEveryVersionOnTheCurrentRunner(deviceId: string, source: string) {
    for (const version of [undefined, 1, 2, 3]) {
      runners = [];
      sources = [];
      await writeFlow("flow", version, [READY]);
      const result = await run(device(), deviceId);
      expect(statuses(result)).toEqual(["assert:pass"]);
      expect(runners).toEqual(["current"]);
      expect(sources).toEqual([source]);
    }
  }

  it.each([
    [PHONE, "device"],
    [ANDROID, "android"],
  ])("%s runs every version on the current runner", runsEveryVersionOnTheCurrentRunner);

  describe("on a Mac", () => {
    // A Mac app runs only on a Mac host, with the macos-apps flag on.
    useMacosAppsFlag();

    it(`${MAC_APP} runs every version on the current runner`, () =>
      runsEveryVersionOnTheCurrentRunner(MAC_APP, "macos"));
  });
});

describe("the device a run picks", () => {
  // The claim a run takes on the device it picks for its session ends with the
  // run, on either runner: released, the device is then free for another session.
  it.each([[2], [3]])("frees the claim of a version %i run once released", async (version) => {
    await writeFlow("flow", version, [READY]);
    const r = await createRunFlowTool(device().registry).execute(
      {},
      { name: "flow", project_root: root },
      { session: "a", signal: new AbortController().signal } as never
    );
    try {
      expect("steps" in r && statuses(r)).toEqual(["assert:pass"]);
      expect(deviceClaims.release("a")).toEqual([claimKey(LOCAL)]);
      expect(await deviceClaims.ownerOf(claimKey(LOCAL), "b")).toBeUndefined();
    } finally {
      deviceClaims.release("a");
    }
  });
});

describe("the launch gate", () => {
  it.each([[undefined], [2]])("waits for native devtools in a version %s file", async (version) => {
    await writeFlow("flow", version, [{ kind: "launch", app: APP }, READY]);
    const d = device();

    const result = await run(d, LOCAL);

    expect(statuses(result)).toEqual(["launch:pass", "assert:pass"]);
    expect(d.native[0]).toBe(`isConnected:${APP}`);
    expect(axGateReads).toBe(0);
  });

  // A launch url works in every file version, so the runner from before
  // version 3 passes it too.
  it.each([
    [LOCAL, "version-2"],
    [ANDROID, "current"],
  ])("starts the app with the url of a version 2 file on %s", async (id, runner) => {
    const url = "acme://scenario/split?a=1&b=2";
    await writeFlow("flow", 2, [
      { kind: "launch", app: { ios: { app: APP, url }, android: { app: APP, url } } },
      READY,
    ]);
    const d = device();

    const result = await run(d, id);

    expect(statuses(result)).toEqual(["launch:pass", "assert:pass"]);
    expect(runners).toEqual([runner]);
    expect(d.restarts).toEqual([expect.objectContaining({ bundleId: APP, url })]);
  });

  it("waits for the foreground app in a version 3 file", async () => {
    await writeFlow("flow", 3, [{ kind: "launch", app: APP }, READY]);
    const d = device();

    const result = await run(d, LOCAL);

    expect(statuses(result)).toEqual(["launch:pass", "assert:pass"]);
    expect(axGateReads).toBeGreaterThan(0);
    expect(d.native).not.toContain(`ViewHierarchy.getFullHierarchy:${APP}`);
  });
});

describe("`type` with `clear` on the runner from before version 3", () => {
  it("clears the field the tap focused", async () => {
    await writeFlow("flow", 2, [
      { kind: "type", into: { identifier: "email" }, text: "Ada", clear: true, submit: false },
    ]);
    const d = device({ emailFocus: "after-tap" });

    const result = await run(d, LOCAL);

    expect(statuses(result)).toEqual(["type:pass"]);
    expect(runners[0]).toBe("version-2");
    expect(d.keyboard).toEqual([{ text: "Ada", clear: true, udid: LOCAL }]);
  });

  it("fails without clearing when another field keeps focus", async () => {
    await writeFlow("flow", 2, [
      { kind: "type", into: { identifier: "ready" }, text: "Ada", clear: true },
    ]);
    const d = device({ emailFocus: "always" });

    const result = await run(d, LOCAL);

    expect(statuses(result)).toEqual(["type:fail"]);
    expect(result.steps[0]!.reason).toMatch(/^the tap on id="ready" left focus on .*id=email/);
    expect(d.keyboard).toEqual([]);
  });
});

const runStep = (flow: string): Step => ({ kind: "run", flow: `${flow}.yaml` });

describe("a file run by another", () => {
  it("a `run:` fragment runs on the runner of the test that runs it", async () => {
    await writeFlow("old", undefined, [AX_ONLY]);
    await writeFlow("new", 3, [VH_ONLY]);
    await writeFlow("flow", 3, [runStep("old")]);
    await writeFlow("old-flow", 2, [runStep("new")]);

    expect(statuses(await run(device(), LOCAL))).toEqual(["run:pass", "assert:pass"]);
    expect(statuses(await run(device(), LOCAL, "old-flow"))).toEqual(["run:pass", "assert:pass"]);
    expect(runners).toEqual(["current", "version-2"]);
    expect(sources).toEqual(["ax", "vh"]);
  });

  it("refuses a fragment with a selector state on the runner from before version 3", async () => {
    await writeFlow("new", 3, [assertVisible({ identifier: "vh-only", checked: true })]);
    await writeFlow("old-flow", 2, [runStep("new")]);

    const result = await run(device(), LOCAL, "old-flow");

    expect(statuses(result)).toEqual(["run:error"]);
    expect(result.steps[0]!.reason).toBe(
      "new.yaml uses a selector's `checked`, so it needs `version: 3` at the top of the e2e test that runs it"
    );
  });

  it("refuses a fragment with a `has` scope on the runner from before version 3", async () => {
    await writeFlow("new", 3, [
      assertVisible({ identifier: "vh-only", has: { identifier: "vh-only" } }),
    ]);
    await writeFlow("old-flow", undefined, [runStep("new")]);

    const result = await run(device(), LOCAL, "old-flow");

    expect(statuses(result)).toEqual(["run:error"]);
    expect(result.steps[0]!.reason).toBe(
      "new.yaml uses a selector's `has`, so it needs `version: 3` at the top of the e2e test that runs it"
    );
  });

  it("refuses a fragment with an `index` on the runner from before version 3", async () => {
    await writeFlow("new", 3, [assertVisible({ identifier: "vh-only", index: 0 })]);
    await writeFlow("old-flow", 2, [runStep("new")]);

    const result = await run(device(), LOCAL, "old-flow");

    expect(statuses(result)).toEqual(["run:error"]);
    expect(result.steps[0]!.reason).toBe(
      "new.yaml uses a selector's `index`, so it needs `version: 3` at the top of the e2e test that runs it"
    );
  });

  it("refuses a fragment with `scroll-to.from` on the runner from before version 3", async () => {
    await writeFlow("new", 3, [
      {
        kind: "scroll-to",
        target: { identifier: "vh-only" },
        direction: "down",
        from: { selector: { identifier: "ready" } },
      },
    ]);
    await writeFlow("old-flow", 2, [runStep("new")]);

    const result = await run(device(), LOCAL, "old-flow");

    expect(statuses(result)).toEqual(["run:error"]);
    expect(result.steps[0]!.reason).toBe(
      "new.yaml uses `scroll-to.from`, so it needs `version: 3` at the top of the e2e test that runs it"
    );
  });

  // The test that runs picks the runner, and only the version 3 runner sends
  // the link to the launched app.
  it("sends a fragment's `tool: open-url` link to the launched app only under a version 3 test", async () => {
    const openUrl: Step = { kind: "tool", name: "open-url", args: { url: "acme://orders/7" } };
    await writeFlow("old", 2, [openUrl]);
    await writeFlow("new", 3, [openUrl]);
    await writeFlow("flow", 3, [{ kind: "launch", app: APP }, runStep("old")]);
    await writeFlow("old-flow", 2, [{ kind: "launch", app: APP }, runStep("new")]);
    const current = device();
    const old = device();

    expect(statuses(await run(current, LOCAL))).toEqual(["launch:pass", "run:pass", "tool:pass"]);
    expect(statuses(await run(old, LOCAL, "old-flow"))).toEqual([
      "launch:pass",
      "run:pass",
      "tool:pass",
    ]);
    expect(current.opens).toEqual([expect.objectContaining({ bundleId: APP })]);
    expect(old.opens).toEqual([expect.not.objectContaining({ bundleId: expect.anything() })]);
  });

  it("an e2e test that `tool: e2e-execute` runs uses its own version", async () => {
    await writeFlow("old", 2, [VH_ONLY]);
    await writeFlow("new", 3, [AX_ONLY]);
    const execute = (name: string): Step => ({
      kind: "tool",
      name: "e2e-execute",
      args: { name, project_root: root },
    });
    await writeFlow("flow", 3, [execute("old"), AX_ONLY]);
    await writeFlow("old-flow", undefined, [execute("new"), VH_ONLY]);

    expect(statuses(await run(device(), LOCAL))).toEqual(["tool:pass", "assert:pass"]);
    expect(statuses(await run(device(), LOCAL, "old-flow"))).toEqual(["tool:pass", "assert:pass"]);
    expect(runners).toEqual(["version-2", "current", "current", "version-2"]);
    expect(sources).toEqual(["vh", "ax", "ax", "vh"]);
  });
});

const PLAIN =
  'no visible element matched selector id="missing" — if it is off-screen, add a scroll-to step before this one';

// A tap waits out the full auto-wait before it misses, so these run side by
// side; neither reads `sources` or `targets`.
describe.concurrent("a selector miss", () => {
  const missingTap: Step = { kind: "tap", selector: { identifier: "missing" } };

  async function missReason(
    version: number | undefined,
    deviceId: string,
    step: Step,
    opts?: Parameters<typeof device>[0]
  ) {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-file-version-miss-"));
    try {
      await fs.mkdir(path.join(dir, ".argent", "flows"), { recursive: true });
      await fs.writeFile(
        path.join(dir, ".argent", "flows", "miss.yaml"),
        fileText(version, { executionPrerequisite: "", steps: [step] })
      );
      const r = await createRunFlowTool(device(opts).registry).execute(
        {},
        { name: "miss", project_root: dir, device: deviceId },
        { signal: new AbortController().signal } as never
      );
      if (!("steps" in r) || r.steps[0]?.status !== "fail") {
        throw new Error(`expected the step to fail: ${JSON.stringify(r)}`);
      }
      return r.steps[0].reason ?? "";
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  }

  for (const [name, version] of [
    ["a version-less", undefined],
    ["a version 2", 2],
  ] as const) {
    it(`gives the reason from before version 3 in ${name} file`, async ({ expect }) => {
      expect(await missReason(version, LOCAL, missingTap)).toBe(PLAIN);
    }, 20_000);
  }

  it("explains a missing id from the accessibility tree in a version 3 file", async ({
    expect,
  }) => {
    const reason = await missReason(3, LOCAL, missingTap);
    expect(reason).toContain("no element with this id is in the accessibility tree right now");
  }, 20_000);
});

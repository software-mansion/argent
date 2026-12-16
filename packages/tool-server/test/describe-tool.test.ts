import { beforeEach, describe, expect, it, vi } from "vitest";
import { ArtifactStore, ServiceInitializationError } from "@argent/registry";
import type { AXServiceApi, AXDescribeResponse } from "../src/blueprints/ax-service";
import switchRows from "./fixtures/ios-switch-rows.json";
import { axDaemonExitError } from "../src/blueprints/ax-service";
import type { NativeDevtoolsApi, NativeDevtoolsAppState } from "../src/blueprints/native-devtools";
import { NON_INJECTABLE_NATIVE_WARNING } from "../src/blueprints/native-devtools";
import { createAwaitUiElementTool } from "../src/tools/await-ui-element";
import { createDescribeTool } from "../src/tools/describe";
import { describeFingerprint } from "../src/tools/describe/changes";
import { describeIos, __resetBootCaveatStateForTests } from "../src/tools/describe/platforms/ios";
import { __primeDepCacheForTests, __resetDepCacheForTests } from "../src/utils/check-deps";
import { isTvOsSimulator } from "../src/utils/ios-devices";
import { unknownOrientationNote } from "../src/utils/ios-ui-orientation";

// describeIos probes the runtime kind to short-circuit tvOS. Mock it so these
// unit tests stay hermetic (no real `simctl`) and default to the iOS path; the
// dedicated tvOS test below overrides it per-call.
vi.mock("../src/utils/ios-devices", () => ({
  isTvOsSimulator: vi.fn(async () => false),
}));
const mockIsTvOsSimulator = vi.mocked(isTvOsSimulator);

// The describe tool no longer surfaces the JSON tree — `result.description`
// is the text rendering produced by format-tree.ts. `elementLineCount` counts
// the per-element lines (everything indented under a section header), which
// is what the old `tree.children.length` was effectively measuring once you
// ignore the root AXGroup wrapper.
function elementLineCount(description: string): number {
  return description.split("\n").filter((l) => /^ {2}(\[e\d+\] )?AX/.test(l)).length;
}

function makeAXServiceApi(
  response: AXDescribeResponse,
  options?: { degraded?: boolean }
): AXServiceApi {
  return {
    degraded: options?.degraded ?? false,
    describe: async () => response,
    alertCheck: async () => response.alertVisible,
    livePanel: async () => null,
    orientation: async () => ({}),
    foregroundApp: async () => ({ alertVisible: false }),
    fill: async () => ({ focused: false, verified: false }),
    tree: async () => ({ alertVisible: false, nodes: [], truncated: false }),
    ping: async () => true,
  };
}

function makeNativeDevtoolsApi(options: {
  connectedBundleIds?: string[];
  requiresRestart?: boolean;
  state?: NativeDevtoolsAppState;
  describeScreenResult?: unknown;
}): NativeDevtoolsApi {
  const connected = new Set(options.connectedBundleIds ?? []);
  return {
    isEnvSetup: () => true,
    socketPath: "/tmp/test.sock",
    ensureEnvReady: async () => {},
    reverifyEnv: async () => {},
    retryEnvNow: async () => {},
    armsEnv: true,
    withdrawEnv: async () => {},
    getInitFailure: () => null,
    isConnected: (bundleId) => connected.has(bundleId),
    isAppRunning: async () => true,
    listConnectedBundleIds: () => [...connected],
    appConnectionState: async () =>
      options.state ?? (options.requiresRestart ? "stale_process" : "connected"),
    startNetworkCapture: async () => false,
    stopNetworkCapture: async () => ({ confirmed: true }),
    isNetworkCaptureStarted: () => false,
    isNetworkCaptureStopped: () => false,
    networkCaptureMark: () => undefined,
    refreshLentNetworkCapture: async () => {},
    takeCaptureGap: () => false,
    networkRecords: () => undefined,
    networkCaptureAfterLaunch: async () => undefined,
    setNetworkConditions: async () => {},
    getAppState: async (bundleId) => ({
      bundleId,
      applicationState: "active",
      foregroundActiveSceneCount: 1,
      foregroundInactiveSceneCount: 0,
      backgroundSceneCount: 0,
      unattachedSceneCount: 0,
      isFrontmostCandidate: true,
    }),
    detectFrontmostBundleId: async () => [...connected][0] ?? null,
    queryViewHierarchy: async () =>
      options.describeScreenResult ?? {
        screenFrame: { x: 0, y: 0, width: 440, height: 956 },
        elements: [],
      },
  } as NativeDevtoolsApi;
}

const nativeTree = (bundleId: string) =>
  makeNativeDevtoolsApi({
    connectedBundleIds: [bundleId],
    describeScreenResult: {
      screenFrame: { x: 0, y: 0, width: 440, height: 956 },
      elements: [
        {
          frame: { x: 20, y: 150, width: 400, height: 44 },
          tapPoint: { x: 220, y: 172 },
          normalizedFrame: { x: 0.045, y: 0.157, width: 0.909, height: 0.046 },
          normalizedTapPoint: { x: 0.5, y: 0.18 },
          traits: ["button"],
          label: "Go",
        },
      ],
    },
  });

function makeMockRegistry(options: {
  axService?: AXServiceApi;
  nativeDevtools?: NativeDevtoolsApi;
}) {
  return {
    resolveService: vi.fn(async (urn: string) => {
      if (urn.startsWith("AXService:")) {
        if (options.axService) return options.axService;
        throw new Error("ax-service not available");
      }
      if (urn.startsWith("NativeDevtools:")) {
        if (options.nativeDevtools) return options.nativeDevtools;
        throw new Error("native-devtools not available");
      }
      throw new Error(`unknown service: ${urn}`);
    }),
  } as any;
}

describe("describe tool", () => {
  beforeEach(() => {
    // `describe` dispatches by udid shape (classifyDevice). The tests pass
    // iOS-shape udids that route to the iOS branch, whose `requires:["xcrun"]`
    // would shell out to probe PATH on Linux CI without xcrun. Prime the dep
    // cache so neither branch probes — handlers run with mock services.
    __resetDepCacheForTests();
    __primeDepCacheForTests(["xcrun", "adb"]);
    mockIsTvOsSimulator.mockResolvedValue(false);
    // The externally-booted caveat is emitted once per device per server
    // lifetime, so the "already told" set survives between tests that share a
    // udid unless it is cleared here.
    __resetBootCaveatStateForTests();
  });

  it("returns elements from ax-service daemon", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      screenFrame: { width: 440, height: 956 },
      elements: [
        {
          label: "General",
          frame: { x: 0.045, y: 0.337, width: 0.909, height: 0.046 },
          traits: ["button"],
        },
      ],
    });

    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.source).toBe("ax-service");
    expect(result.description).toContain("Source: ax-service | Mode: flat");
    expect(result.description).toMatch(/AXButton\s+"General"/);
  });

  it.each([
    ["com.apple.Preferences", "@(0.823,0.572)"],
    ["com.example.app", "(0.04,0.558,0.861,0.027)"],
    ["com.apple.mobilesafari", "(0.04,0.558,0.861,0.027)"],
  ])(
    "prints a switch row's tap point only in Apple's own apps: %s",
    async (bundleId, expectedCoords) => {
      const axApi = {
        ...makeAXServiceApi(switchRows.customToggleStyle as AXDescribeResponse),
        foregroundApp: async () => ({ alertVisible: false, bundleId }),
        tree: vi.fn(),
      };
      const tool = createDescribeTool(makeMockRegistry({ axService: axApi }));

      const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
      const lines = result.description.split("\n");
      expect(lines.map((l) => l.replace(/^ {2}\[e\d+\] /, "  "))).toContain(
        `  AXSwitch "Small check row" value="0" ${expectedCoords}`
      );
      expect(axApi.tree).not.toHaveBeenCalled();
    }
  );

  it("compares changes with the describe the agent read, not the read after an action", async () => {
    const button = (label: string, y: number) => ({
      label,
      frame: { x: 0.1, y, width: 0.8, height: 0.05 },
      traits: ["button"],
    });
    const response: AXDescribeResponse = {
      alertVisible: false,
      screenFrame: { width: 440, height: 956 },
      elements: [button("Add", 0.1)],
    };
    const tool = createDescribeTool(makeMockRegistry({ axService: makeAXServiceApi(response) }));
    const udid = "CCCCCCCC-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

    await tool.execute({}, { udid });
    response.elements = [button("Add", 0.1), button("Call mom", 0.2)];
    await tool.execute({}, { udid }, { artifacts: new ArtifactStore(), reuseSettledTree: true });
    const result = await tool.execute({}, { udid, changes: true });

    expect(result.changes).toEqual([
      expect.stringMatching(/^\+ \[e\d+\] AXButton "Call mom" @\(0.5,0.225\)$/),
    ]);
  });

  it("names the describe a session's read after an action compares against", async () => {
    const button = (label: string, y: number) => ({
      label,
      frame: { x: 0.1, y, width: 0.8, height: 0.05 },
      traits: ["button"],
    });
    const response: AXDescribeResponse = {
      alertVisible: false,
      screenFrame: { width: 440, height: 956 },
      elements: [button("Add", 0.1)],
    };
    const tool = createDescribeTool(makeMockRegistry({ axService: makeAXServiceApi(response) }));
    const udid = "DDDDDDDD-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
    const afterAction = { artifacts: new ArtifactStore(), reuseSettledTree: true, session: "s" };

    const first = await tool.execute(
      {},
      { udid },
      { artifacts: new ArtifactStore(), session: "s" }
    );
    response.elements = [button("Add", 0.1), button("Call mom", 0.2)];
    const read = await tool.execute({}, { udid, changes: true }, afterAction);

    expect(read.changes).toEqual([
      expect.stringMatching(/^\+ \[e\d+\] AXButton "Call mom" @\(0.5,0.225\)$/),
    ]);
    expect(read.changesSince).toBe(describeFingerprint(first.description));
    const agentCall = await tool.execute(
      {},
      { udid, changes: true },
      { artifacts: new ArtifactStore(), session: "s" }
    );
    expect(agentCall.changes).toEqual([]);
    expect(agentCall.changesSince).toBeUndefined();
  });

  it("returns dialog elements when alertVisible is true", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: true,
      screenFrame: { width: 440, height: 956 },
      elements: [
        {
          label: "Allow Once",
          frame: { x: 0.1, y: 0.5, width: 0.8, height: 0.05 },
          traits: ["button"],
        },
        {
          label: "Don\u2019t Allow",
          frame: { x: 0.1, y: 0.56, width: 0.8, height: 0.05 },
          traits: ["button"],
        },
      ],
    });

    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.source).toBe("ax-service");
    expect(elementLineCount(result.description)).toBe(2);
    expect(result.description).toMatch(/AXButton\s+"Allow Once"/);
    expect(result.description).toMatch(/AXButton\s+"Don\u2019t Allow"/);
  });

  it("returns empty root when no elements and no native fallback", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      elements: [],
    });

    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.source).toBe("ax-service");
    expect(result.description).toContain("Source: ax-service | Mode: flat");
    expect(elementLineCount(result.description)).toBe(0);

    const raw = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", raw: true });
    expect(raw.description).toContain("ROOT AXGroup (0,0,1,1)");
  });

  it("uses bundleId for native-devtools fallback when AX returns empty", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      elements: [],
    });

    // An injectable (non-Apple) app: the native fallback queries it by the
    // provided bundleId. (Apple system apps are gated off the native path — see
    // the non-injectable test below.)
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: ["com.example.settings"],
      describeScreenResult: {
        screenFrame: { x: 0, y: 0, width: 440, height: 956 },
        elements: [
          {
            frame: { x: 20, y: 150, width: 400, height: 44 },
            tapPoint: { x: 220, y: 172 },
            normalizedFrame: { x: 0.045, y: 0.157, width: 0.909, height: 0.046 },
            normalizedTapPoint: { x: 0.5, y: 0.18 },
            traits: ["button"],
            label: "General",
          },
        ],
      },
    });

    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.settings" }
    );
    expect(result.source).toBe("native-devtools");
    expect(result.description).toMatch(/AXButton\s+"General"/);
  });

  it("falls back to native-devtools with auto-target when AX returns empty", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      elements: [],
    });

    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: ["com.example.app"],
      describeScreenResult: {
        screenFrame: { x: 0, y: 0, width: 440, height: 956 },
        elements: [
          {
            frame: { x: 10, y: 100, width: 420, height: 40 },
            tapPoint: { x: 220, y: 120 },
            normalizedFrame: { x: 0.023, y: 0.105, width: 0.955, height: 0.042 },
            normalizedTapPoint: { x: 0.5, y: 0.126 },
            traits: ["staticText"],
            label: "Hello World",
          },
        ],
      },
    });

    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.source).toBe("native-devtools");
    expect(result.description).toContain('"Hello World"');
    expect(result.hint).toContain("omits system dialogs");
    expect(result.should_restart).toBeUndefined();
  });

  it("returns should_restart when native-devtools app requires restart", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      elements: [],
    });

    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: ["com.example.app"],
      requiresRestart: true,
    });

    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
    );
    expect(result.source).toBe("ax-service");
    expect(result.should_restart).toBe(true);
    expect(elementLineCount(result.description)).toBe(0);
    // The boolean alone is an undocumented JSON field; the reason the relaunch
    // is warranted has to travel with it.
    expect(result.hint).toContain("restart-app");
  });

  it("carries the loop escape for a process it could not inspect", async () => {
    // `indeterminate` is the only unconnected state a *running* app reaches on
    // ios-remote, whose app processes cannot be inspected. describe sets
    // should_restart there and await-ui-element renders it as "call restart-app
    // and retry", so without the diagnosis riding along the agent restarts
    // forever with nothing ever naming the tool-server.
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: [],
      state: "indeterminate",
    });
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
    );
    expect(result.source).toBe("ax-service");
    expect(result.should_restart).toBe(true);
    expect(result.hint).toContain("do not keep restarting the app");
    expect(result.hint).toContain("argent server stop && argent server start --detach");
  });

  it("names the stopped app rather than only flagging a restart", async () => {
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: [],
      state: "not_running",
    });
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
    );
    expect(result.should_restart).toBe(true);
    expect(result.hint).toContain("com.example.app");
    expect(result.hint).toContain("launch-app");
  });

  it("keeps the AX-degraded hint alongside the connection diagnosis", async () => {
    // The two hints answer different questions — how to fix the sim boot, and
    // why the native fallback is silent — so neither may displace the other.
    // Both arms of the should_restart split build the hint separately, so
    // covering one leaves the other free to drop it.
    const remedies: Record<string, string> = {
      stale_process: "restart-app",
      unregistered: "argent server stop && argent server start --detach",
    };
    for (const [state, remedy] of Object.entries(remedies)) {
      const axApi = makeAXServiceApi({ alertVisible: false, elements: [] }, { degraded: true });
      const nativeApi = makeNativeDevtoolsApi({
        connectedBundleIds: [],
        state: state as "stale_process" | "unregistered",
      });
      const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
      const tool = createDescribeTool(registry);

      const result = await tool.execute(
        {},
        { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
      );
      expect(result.hint, `${state} must keep the boot guidance`).toContain("boot-device");
      expect(result.hint, `${state} must keep its own remedy`).toContain(remedy);
    }
  });

  // `appConnectionState` re-applies the launchd env before it can answer, so it
  // rejects on a sim that went away mid-call. An empty tree returned bare there
  // reads as "nothing on screen" rather than "could not be read".
  it("still explains itself when the connection probe throws", async () => {
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    const nativeApi = makeNativeDevtoolsApi({ connectedBundleIds: [], state: "stale_process" });
    nativeApi.appConnectionState = async () => {
      throw new Error("Invalid device: AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA");
    };
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
    );
    expect(result.hint).toBeDefined();
    expect(result.hint).toContain("do not keep restarting the app");
  });

  // Without `bundleId`, `resolveNativeTargetApp` draws its candidates from the
  // connected list — so every state the diagnosis explains throws out of the
  // resolution, before anything is measured. This is the DEFAULT form of the
  // call, so the two forms would otherwise answer differently for one device
  // state.
  it("explains an unreadable empty screen even with no bundleId to measure", async () => {
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    const nativeApi = makeNativeDevtoolsApi({ connectedBundleIds: [], state: "unregistered" });
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });

    expect(result.hint).toBeDefined();
    expect(result.hint).toMatch(/not evidence that nothing is on screen/);
    // No app was resolved, so no state was measured and no relaunch may be
    // prescribed — the empty read is marked untrustworthy, nothing more.
    expect(result.should_restart).toBeUndefined();
  });

  // The blueprint is registered unconditionally, so on an iOS target a failed
  // resolution never means "no such service" — it means the service did not come
  // up (commonly a socket bind losing to a concurrent same-udid server). A
  // failed attempt at corroboration, so the empty read is still unexplained.
  it("explains the read when the native-devtools service fails to come up", async () => {
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });

    expect(result.hint).toMatch(/not evidence that nothing is on screen/);
    expect(result.should_restart).toBeUndefined();
  });

  // All three sites that emit this hint are reachable with an explicit
  // bundleId, so "pass bundleId" would name the step the caller already took.
  it("does not tell a caller that passed bundleId to pass bundleId", async () => {
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    const nativeApi = makeNativeDevtoolsApi({ connectedBundleIds: ["com.example.app"] });
    nativeApi.queryViewHierarchy = async () => {
      throw new Error("inspector timeout after 5000ms");
    };
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
    );

    expect(result.hint).toMatch(/not evidence that nothing is on screen/);
    expect(result.hint).not.toMatch(/Pass `bundleId`/);
    // Dropping the bundleId half must not drop `screenshot` with it — the only
    // action left when the hierarchy cannot be read.
    expect(result.hint).toMatch(/screenshot/);
  });

  // The ax-service's own hint is the simulator's state and carries the only
  // corrective action for it; the read-level note must not displace it.
  it("keeps the ax-degraded boot guidance ahead of the unreadable-hierarchy note", async () => {
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] }, { degraded: true });
    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });

    expect(result.hint).toContain("boot-device");
    expect(result.hint).toMatch(/not evidence that nothing is on screen/);
    // "ahead of" is the point: a reader who stops at the first sentence must
    // reach the sim-level corrective action, not the note about one read.
    // Presence alone passes with the two swapped.
    expect(result.hint!.indexOf("boot-device")).toBeLessThan(
      result.hint!.indexOf("not evidence that nothing is on screen")
    );
  });

  it("does NOT return should_restart while the app is still connecting", async () => {
    // await-ui-element renders `should_restart` as "call restart-app and retry",
    // and exec is what starts the dial — so obeying it mid-handshake discards the
    // connection being waited on and resets the age the verdict reads.
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: [],
      state: "connecting",
    });
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
    );
    expect(result.source).toBe("ax-service");
    expect(result.should_restart).toBeUndefined();
    expect(result.hint).toContain("Wait a few seconds");
    // The prohibition, not just the absence of the hyphenated tool name — the
    // hint is describe's only prose channel, and "then relaunch the app" would
    // satisfy every other assertion here. With its colon, so that a qualified
    // "…more than once" cannot pass off one relaunch as permitted: here the
    // first one is already the one that discards the handshake.
    expect(result.hint).toContain("Do NOT restart the app:");
    expect(result.hint).not.toMatch(/restart-app/);
  });

  it("does NOT return should_restart when the app is injected but unregistered", async () => {
    // The process here already launched with this service's injection in place,
    // so a relaunch reproduces it and `should_restart` would rebuild the
    // restart-app → describe loop. The diagnosis travels as a hint instead,
    // which still marks the empty read untrustworthy for await-ui-element.
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: [],
      state: "unregistered",
    });
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
    );
    expect(result.source).toBe("ax-service");
    expect(result.should_restart).toBeUndefined();
    expect(result.hint).toContain("argent server stop && argent server start --detach");
    expect(result.hint).not.toMatch(/restart-app/);
  });

  it("does NOT return should_restart for a non-injectable Apple system app (no restart loop)", async () => {
    // A com.apple.* app cannot be relied on to load the dylib, so it may never
    // connect — yet the simulator's launchd env is applied process-wide, so its
    // process carries the injection tokens and the measurement judges it on age.
    // Older than this tool-server's listener (the usual case: system apps are
    // already running when the server starts) reads `stale_process`, whose
    // remedy is restart-app. Without an injectability gate that is
    // should_restart:true → restart → AX still empty → describe → unbounded
    // loop. The fallback must return the (empty) AX result with a screenshot
    // hint instead.
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: [],
      requiresRestart: true, // real behavior: a com.apple.* app never connects
    });
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.apple.Preferences" }
    );
    expect(result.source).toBe("ax-service");
    expect(result.should_restart).toBeUndefined();
    expect(elementLineCount(result.description)).toBe(0);
    expect(result.hint).toMatch(/system app/i);
    // Reached only after describe's own AX path returned empty, so this hint
    // leads with `screenshot` rather than re-recommending `describe`. It still
    // carries the same native-* dead-end warning verbatim as the precheck throw
    // and the native-devtools-status description.
    expect(result.hint).toMatch(/`screenshot`/);
    expect(result.hint).toContain(NON_INJECTABLE_NATIVE_WARNING);
    // One of the agent-facing surfaces that must agree with the rest on HOW
    // certain the injectability claim is (see the cross-surface check in
    // native-devtools-status.test.ts): #453 saw the dylib fail to load on iOS
    // 26.5, an E2E run saw it succeed on 18.5, so no surface may claim
    // impossibility while all keep the terminal do-not-retry instruction.
    expect(result.hint).not.toMatch(/can never (be injected|load|inject)/);
    expect(result.hint).toMatch(/will NOT\s+help|cannot be relied on/);
  });

  it("keeps the degraded re-boot hint for a com.apple.* app when the ax-service is degraded", async () => {
    // When the sim was not booted through argent, the ax-service is degraded and
    // returns an empty tree, so describe reaches the non-injectable branch. Here
    // the empty tree is a fixable sim-config problem, not proof the system app is
    // undescribable: a proper `boot-device force=true` may let the ax-service
    // read this app's full tree. So the terminal "use screenshot" hint must NOT
    // clobber the re-boot guidance — otherwise the agent never learns its sim is
    // degraded (which affects every describe call). should_restart still stays
    // unset, so the restart loop remains broken.
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] }, { degraded: true });
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: [],
      requiresRestart: true,
    });
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.apple.Preferences" }
    );
    expect(result.source).toBe("ax-service");
    expect(result.should_restart).toBeUndefined();
    expect(elementLineCount(result.description)).toBe(0);
    // The degraded re-boot guidance wins over the terminal screenshot hint.
    expect(result.hint).toMatch(/boot-device/i);
    expect(result.hint).not.toContain(NON_INJECTABLE_NATIVE_WARNING);
  });

  it("returns the terminal hint for an explicit system app even when native-devtools is unavailable", async () => {
    // Injectability of an explicit bundleId is static, so the terminal hint
    // must not depend on the native-devtools service resolving (a downed
    // ios-remote tunnel or a dispose race would otherwise swallow it into the
    // generic catch and return no guidance at all).
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] });
    // No native devtools service provided — resolveService throws for it.
    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.apple.Preferences" }
    );
    expect(result.source).toBe("ax-service");
    expect(result.should_restart).toBeUndefined();
    expect(result.hint).toContain(NON_INJECTABLE_NATIVE_WARNING);
  });

  it("returns the real AX tree for a non-injectable system app when AX is non-empty (early return, before the gate)", async () => {
    // The common case for a com.apple.* app: its accessibility tree is NON-empty
    // (Settings et al. expose a rich AX tree). describe must return that real
    // tree via the `tree.children.length > 0` early return, which is reached
    // BEFORE the injectability gate — the gate only guards the empty-tree native
    // fallback. If the gate were ever hoisted above the early return it would
    // silently replace a real system-app tree with the terminal screenshot hint;
    // the other non-injectable tests use an empty tree and would not catch that,
    // so this test is the guard for the populated-tree path.
    const axApi = makeAXServiceApi({
      alertVisible: false,
      screenFrame: { width: 440, height: 956 },
      elements: [
        {
          label: "General",
          frame: { x: 0.045, y: 0.337, width: 0.909, height: 0.046 },
          traits: ["button"],
        },
      ],
    });
    // requiresRestart:true mirrors a real com.apple.* app (it never connects);
    // it must stay irrelevant here because the non-empty tree returns before the
    // native fallback that would ever consult it.
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: [],
      requiresRestart: true,
    });
    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.apple.Preferences" }
    );
    expect(result.source).toBe("ax-service");
    expect(result.should_restart).toBeUndefined();
    expect(result.description).toMatch(/AXButton\s+"General"/);
    expect(elementLineCount(result.description)).toBe(1);
    // The real tree must be returned untouched, with no terminal non-injectable
    // hint clobbering it — `hint` is the field the screenshot guidance lands in.
    expect(result.hint).toBeUndefined();
  });

  it("returns empty AX result when native-devtools is unavailable", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      elements: [],
    });

    // No native devtools service provided — resolveService will throw
    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.source).toBe("ax-service");
    expect(elementLineCount(result.description)).toBe(0);
    expect(result.should_restart).toBeUndefined();
  });

  it("returns degraded result with hint when ax-service is unavailable", async () => {
    const registry = makeMockRegistry({});
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.source).toBe("ax-service");
    expect(result.hint).toMatch(/boot-device/);
    expect(elementLineCount(result.description)).toBe(0);
  });

  it("returns multiple elements with correct roles", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      screenFrame: { width: 440, height: 956 },
      elements: [
        {
          label: "Search",
          frame: { x: 0.05, y: 0.16, width: 0.9, height: 0.04 },
          traits: ["searchField"],
          value: "Search",
        },
        {
          label: "General",
          frame: { x: 0.05, y: 0.34, width: 0.9, height: 0.05 },
          traits: ["button", "staticText"],
        },
        {
          label: "Accessibility",
          frame: { x: 0.05, y: 0.4, width: 0.9, height: 0.05 },
          traits: ["button", "staticText"],
        },
      ],
    });

    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.source).toBe("ax-service");
    expect(elementLineCount(result.description)).toBe(3);
    // value is dropped when it duplicates label — see format-tree.ts hasContent comment
    expect(result.description).toMatch(/AXTextField\s+"Search"\s+@\(/);
    expect(result.description).not.toMatch(/value="Search"/);
    expect(result.description).toMatch(/AXButton\s+"General"/);
    expect(result.description).toMatch(/AXButton\s+"Accessibility"/);
  });

  it("resolves ax-service with the correct URN", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      screenFrame: { width: 440, height: 956 },
      elements: [
        {
          label: "Item",
          frame: { x: 0.05, y: 0.3, width: 0.9, height: 0.05 },
          traits: ["staticText"],
        },
      ],
    });

    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    await tool.execute({}, { udid: "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB" });
    expect(registry.resolveService).toHaveBeenCalledWith(
      "AXService:BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB",
      {
        device: { id: "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB", platform: "ios", kind: "simulator" },
        transport: "unix",
      }
    );
  });

  it("includes hint when ax-service is degraded (sim booted outside argent)", async () => {
    const axApi = makeAXServiceApi(
      {
        alertVisible: false,
        screenFrame: { width: 440, height: 956 },
        elements: [
          {
            label: "General",
            frame: { x: 0.045, y: 0.337, width: 0.909, height: 0.046 },
            traits: ["button"],
          },
        ],
      },
      { degraded: true }
    );

    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.source).toBe("ax-service");
    expect(result.hint).toMatch(/boot-device/);
    expect(result.hint).toMatch(/system dialogs/i);
  });

  // ── Externally-booted caveat: wording and repetition ─────────────────────
  // A sim booted by the developer (`xcrun simctl boot`, Xcode, `expo run:ios`)
  // never gets the pre-boot AX prefs, so `degraded` stays true for its whole
  // life. Verified on an externally-booted iOS 18.6 sim: describe returns the
  // full tree — the Maps location prompt included, all three buttons tappable —
  // so the caveat must neither order a reboot that would kill the developer's
  // Metro session nor repeat itself on every call.

  it("states the limitation without ordering a reboot when the degraded read returned a tree", async () => {
    const axApi = makeAXServiceApi(
      {
        alertVisible: false,
        screenFrame: { width: 440, height: 956 },
        elements: [
          {
            label: "General",
            frame: { x: 0.045, y: 0.337, width: 0.9, height: 0.046 },
            traits: [],
          },
        ],
      },
      { degraded: true }
    );
    const tool = createDescribeTool(makeMockRegistry({ axService: axApi }));

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });

    // The tree read fine, so the caveat is a statement, not an instruction:
    // no MUST, and no "do it now / before continuing" urgency for an agent to
    // obey literally.
    expect(result.hint).not.toMatch(/MUST/);
    expect(result.hint).not.toMatch(/\bnow\b/i);
    expect(result.hint).not.toMatch(/before continuing/i);
    // It still names the remedy.
    expect(result.hint).toMatch(/boot-device/);
  });

  it("emits the degraded caveat once per device, not on every describe", async () => {
    const axApi = makeAXServiceApi(
      {
        alertVisible: false,
        screenFrame: { width: 440, height: 956 },
        elements: [
          {
            label: "General",
            frame: { x: 0.045, y: 0.337, width: 0.9, height: 0.046 },
            traits: [],
          },
        ],
      },
      { degraded: true }
    );
    const tool = createDescribeTool(makeMockRegistry({ axService: axApi }));
    const udid = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

    const first = await tool.execute({}, { udid });
    const second = await tool.execute({}, { udid });
    const third = await tool.execute({}, { udid });

    expect(first.hint).toContain("pre-boot accessibility settings");
    expect(second.hint).toBeUndefined();
    expect(third.hint).toBeUndefined();
    // Suppressing the caveat must not cost the caller the tree itself.
    expect(elementLineCount(second.description)).toBe(1);
  });

  it("tells the caveat again after the device has read healthy in between", async () => {
    // A udid can leave the state the caveat describes and come back to it: boot
    // through argent (or hand the udid to a fresh sim), then boot externally
    // again. That second external boot has never been told, so keying "already
    // told" to the tool-server's lifetime silences it for good after one cycle.
    const elements = [
      { label: "General", frame: { x: 0.045, y: 0.337, width: 0.9, height: 0.046 }, traits: [] },
    ];
    const response = { alertVisible: false, screenFrame: { width: 440, height: 956 }, elements };
    const udid = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";
    const degradedTool = () =>
      createDescribeTool(
        makeMockRegistry({ axService: makeAXServiceApi(response, { degraded: true }) })
      );
    const healthyTool = createDescribeTool(
      makeMockRegistry({ axService: makeAXServiceApi(response, { degraded: false }) })
    );

    expect((await degradedTool().execute({}, { udid })).hint).toContain(
      "pre-boot accessibility settings"
    );
    expect((await degradedTool().execute({}, { udid })).hint).toBeUndefined();
    // Rebooted through argent: no caveat, and the device is no longer one the
    // caveat has been told about.
    expect((await healthyTool.execute({}, { udid })).hint).toBeUndefined();
    // Booted externally again — a state this session has not reported yet.
    expect((await degradedTool().execute({}, { udid })).hint).toContain(
      "pre-boot accessibility settings"
    );
  });

  it("tells each degraded device its own caveat", async () => {
    const axApi = makeAXServiceApi(
      {
        alertVisible: false,
        screenFrame: { width: 440, height: 956 },
        elements: [
          {
            label: "General",
            frame: { x: 0.045, y: 0.337, width: 0.9, height: 0.046 },
            traits: [],
          },
        ],
      },
      { degraded: true }
    );
    const tool = createDescribeTool(makeMockRegistry({ axService: axApi }));

    const first = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    const other = await tool.execute({}, { udid: "BBBBBBBB-BBBB-BBBB-BBBB-BBBBBBBBBBBB" });

    expect(first.hint).toContain("pre-boot accessibility settings");
    expect(other.hint).toContain("pre-boot accessibility settings");
  });

  it("repeats the blind-read caveat every call instead of deduping it", async () => {
    // An empty tree from a degraded sim is the one case where the reboot earns
    // its cost, and `isBlindRead` (await-ui-element / flows) reads a present
    // `hint` on an empty tree as "this emptiness is untrustworthy". Deduping
    // here would let a later `hidden` wait resolve true off a blind read.
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] }, { degraded: true });
    const tool = createDescribeTool(makeMockRegistry({ axService: axApi }));
    const udid = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

    const first = await tool.execute({}, { udid });
    const second = await tool.execute({}, { udid });

    expect(first.hint).toMatch(/boot-device/);
    expect(second.hint).toEqual(first.hint);
    expect(first.hint).toMatch(/no elements/i);
  });

  it("keeps the blind-read caveat when native-devtools fills the tree the AX read left empty", async () => {
    // Reproduced on a fresh iOS 18.6 sim whose AX read went blind for the whole
    // boot: with the location prompt on screen, native-devtools returned the
    // injected app's own 20 elements and the dialog was not among them. That
    // tree is populated but carries no SpringBoard chrome and no system dialog
    // at all, so it is no evidence the AX subsystem works — reading it as such
    // downgrades the caveat to the standing note, which the per-device gate
    // then deletes, leaving the agent a tree silently missing a modal that is
    // blocking the screen.
    const axApi = makeAXServiceApi({ alertVisible: false, elements: [] }, { degraded: true });
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: ["com.example.settings"],
      describeScreenResult: {
        screenFrame: { x: 0, y: 0, width: 440, height: 956 },
        elements: [
          {
            frame: { x: 20, y: 150, width: 400, height: 44 },
            tapPoint: { x: 220, y: 172 },
            normalizedFrame: { x: 0.045, y: 0.157, width: 0.909, height: 0.046 },
            normalizedTapPoint: { x: 0.5, y: 0.18 },
            traits: ["button"],
            label: "General",
          },
        ],
      },
    });
    const tool = createDescribeTool(
      makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi })
    );
    const udid = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

    const first = await tool.execute({}, { udid, bundleId: "com.example.settings" });
    const second = await tool.execute({}, { udid, bundleId: "com.example.settings" });

    expect(first.source).toBe("native-devtools");
    expect(first.description).toMatch(/AXButton\s+"General"/);
    // The reboot is what recovers the AX read, so it stays named…
    expect(first.hint).toMatch(/no elements/i);
    expect(first.hint).toMatch(/boot-device/);
    // …and repeats, because the per-device gate only ever drops the standing
    // note, which this path must not be producing.
    expect(second.hint).toEqual(first.hint);
  });

  it("waits for an accessibility read to confirm a system dialog is hidden", async () => {
    const ax = makeAXServiceApi({ alertVisible: false, elements: [] }, { degraded: true });
    const bundleId = "com.example.app";
    const registry = makeMockRegistry({ axService: ax, nativeDevtools: nativeTree(bundleId) });
    const wait = createAwaitUiElementTool(registry);
    const params = {
      udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
      bundleId,
      selector: { text: "Allow Notifications" },
      timeoutMs: 100,
      pollIntervalMs: 10,
    };

    const hidden = await wait.execute({}, { ...params, condition: "hidden" });
    expect(hidden).toMatchObject({ success: false, cause: "unreadable" });
    expect(hidden.note).toContain("app-only tree");
    expect(hidden.note).toContain("boot-device");
    expect(
      await wait.execute({}, { ...params, selector: { text: "Go" }, condition: "visible" })
    ).toMatchObject({ success: true });

    ax.describe = vi
      .fn()
      .mockResolvedValueOnce({ alertVisible: false, elements: [] })
      .mockResolvedValue({
        alertVisible: false,
        elements: [{ label: "Home", traits: [], frame: { x: 0, y: 0, width: 1, height: 1 } }],
      });
    expect(await wait.execute({}, { ...params, condition: "hidden" })).toMatchObject({
      success: true,
    });
    expect(ax.describe).toHaveBeenCalledTimes(2);
  });

  it("keeps the caveat on every internal describeIos read, which the tool alone dedupes", async () => {
    // await-ui-element / flows / await-screen-idle poll describeIos directly and
    // fold the last read's hint into one terminal note. The per-device gate
    // lives at the tool boundary, so their diagnostics stay intact.
    const axApi = makeAXServiceApi(
      {
        alertVisible: false,
        screenFrame: { width: 440, height: 956 },
        elements: [
          {
            label: "General",
            frame: { x: 0.045, y: 0.337, width: 0.9, height: 0.046 },
            traits: [],
          },
        ],
      },
      { degraded: true }
    );
    const registry = makeMockRegistry({ axService: axApi });
    const device = {
      id: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA",
      platform: "ios" as const,
      kind: "simulator" as const,
    };

    const first = await describeIos(registry, device, {}, { isTvOs: false });
    const second = await describeIos(registry, device, {}, { isTvOs: false });

    expect(first.hint).toContain("pre-boot accessibility settings");
    expect(second.hint).toEqual(first.hint);
  });

  it("omits hint when ax-service is not degraded", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      screenFrame: { width: 440, height: 956 },
      elements: [
        {
          label: "General",
          frame: { x: 0.045, y: 0.337, width: 0.909, height: 0.046 },
          traits: ["button"],
        },
      ],
    });

    const registry = makeMockRegistry({ axService: axApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.hint).toBeUndefined();
  });

  it("returns empty AX result when native queryViewHierarchy returns an error", async () => {
    const axApi = makeAXServiceApi({
      alertVisible: false,
      elements: [],
    });

    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: ["com.example.app"],
      describeScreenResult: { error: "view hierarchy unavailable" },
    });

    const registry = makeMockRegistry({ axService: axApi, nativeDevtools: nativeApi });
    const tool = createDescribeTool(registry);

    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
    );
    expect(result.source).toBe("ax-service");
    expect(elementLineCount(result.description)).toBe(0);
    // The third site that returns an empty tree after a failed corroboration —
    // its two siblings (the resolve catch and the outer catch) are both pinned,
    // and this one answered with an in-band error rather than throwing. Returned
    // bare, the empty tree reads as a blank screen, and `await-ui-element`'s
    // blind-read guard keys off exactly `hint` / `should_restart`: with neither
    // set, a `hidden` wait resolves against an element still on screen.
    expect(result.hint).toMatch(/not evidence that nothing is on screen/);
    expect(result.hint).toContain("view hierarchy unavailable");
    // Nothing was measured about the app, so no relaunch may be prescribed.
    expect(result.should_restart).toBeUndefined();
  });

  it("routes a tvOS target to the focus-driven view instead of the iOS ax-service", async () => {
    mockIsTvOsSimulator.mockResolvedValue(true);
    // The TV focus backend answers; the iOS ax-service must never be resolved
    // for an Apple TV device.
    const tvApi = {
      describe: vi.fn().mockResolvedValue({
        bundleId: "com.example.tv",
        focused: { label: "Home", isFocused: true },
        focusable: [{ label: "Home", isFocused: true }, { label: "Search" }],
      }),
      recycleAx: vi.fn().mockResolvedValue(undefined),
    };
    const registry = {
      resolveService: vi.fn(async (urn: string) => {
        if (urn.startsWith("TvControl:")) return tvApi;
        throw new Error(`ax-service must not be resolved for tvOS: ${urn}`);
      }),
    } as any;
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: "DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD" });

    expect(result.source).toBe("tv-focus");
    expect(result.description).toContain("Focused: Home");
    expect(result.description).toContain("Focusable (2):");
    expect(result.hint).toBeUndefined();
    // Resolved the TV control service, never the iOS ax-service.
    expect(registry.resolveService).toHaveBeenCalledWith(
      "TvControl:DDDDDDDD-DDDD-DDDD-DDDD-DDDDDDDDDDDD",
      expect.anything()
    );
  });
});

describe("describe tool — ax-service read failure", () => {
  beforeEach(() => {
    __resetDepCacheForTests();
    __primeDepCacheForTests(["xcrun", "adb"]);
    mockIsTvOsSimulator.mockResolvedValue(false);
    __resetBootCaveatStateForTests();
  });

  function throwingAxApi(degraded: boolean): AXServiceApi {
    return {
      degraded,
      describe: async () => {
        throw new Error("ax-service query timed out: describe");
      },
      alertCheck: async () => false,
      ping: async () => true,
      livePanel: async () => null,
      orientation: async () => ({}),
      foregroundApp: async () => ({ alertVisible: false }),
      fill: async () => ({ focused: false, verified: false }),
      tree: async () => ({ alertVisible: false, nodes: [], truncated: false }),
    };
  }

  // A query timeout on a sim that WAS booted through argent used to be reported
  // as the boot caveat — "call boot-device with force=true" — sending the agent
  // to reboot a healthy simulator. The read failure has to be named as itself.
  it("names the read failure instead of the boot caveat when the sim was booted through argent", async () => {
    const registry = makeMockRegistry({ axService: throwingAxApi(false) });
    const tool = createDescribeTool(registry);
    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(elementLineCount(result.description)).toBe(0);
    expect(result.hint).toContain("ax-service query timed out: describe");
    expect(result.hint).not.toContain("pre-boot accessibility settings");
  });

  it("keeps the boot caveat ahead of the read failure when the sim was booted externally", async () => {
    const registry = makeMockRegistry({ axService: throwingAxApi(true) });
    const tool = createDescribeTool(registry);
    const result = await tool.execute({}, { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA" });
    expect(result.hint).toContain("pre-boot accessibility settings");
    expect(result.hint).toContain("ax-service query timed out: describe");
    expect(result.hint!.indexOf("pre-boot accessibility settings")).toBeLessThan(
      result.hint!.indexOf("timed out")
    );
  });

  it("still serves the native-devtools tree after a read failure", async () => {
    const nativeApi = makeNativeDevtoolsApi({
      connectedBundleIds: ["com.example.app"],
      describeScreenResult: {
        screenFrame: { x: 0, y: 0, width: 440, height: 956 },
        elements: [
          {
            frame: { x: 20, y: 150, width: 400, height: 44 },
            tapPoint: { x: 220, y: 172 },
            normalizedFrame: { x: 0.045, y: 0.157, width: 0.909, height: 0.046 },
            normalizedTapPoint: { x: 0.5, y: 0.18 },
            traits: ["button"],
            label: "Go",
          },
        ],
      },
    });
    const registry = makeMockRegistry({
      axService: throwingAxApi(false),
      nativeDevtools: nativeApi,
    });
    const tool = createDescribeTool(registry);
    const result = await tool.execute(
      {},
      { udid: "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA", bundleId: "com.example.app" }
    );
    expect(result.source).toBe("native-devtools");
    expect(result.hint).toContain("ax-service query timed out: describe");
    expect(result.hint).not.toContain("pre-boot accessibility settings");
  });
});

// Issue #800: on Intel Macs the ax-service daemon dies of SIGSEGV on every
// attach. It was reported as a simulator "not booted through argent", whose
// remedy is `boot-device force=true`; the reboot started the same binary into
// the same crash, the same hint came back, and an agent rebooted a healthy
// simulator every 30 seconds until its session was killed.
describe("describe tool — ax-service daemon crash", () => {
  beforeEach(() => {
    __resetDepCacheForTests();
    __primeDepCacheForTests(["xcrun", "adb"]);
    mockIsTvOsSimulator.mockResolvedValue(false);
    __resetBootCaveatStateForTests();
  });

  const UDID = "AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA";

  // What `resolveService` rejects with when the factory does: the registry
  // wraps the blueprint's own error.
  function startFailure(exit: { code: number | null; signal?: string }): Error {
    const cause = axDaemonExitError(exit, "connecting");
    return new ServiceInitializationError(`AXService:${UDID}`, cause.message, { cause });
  }

  function registryWhereAxFailsToStart(
    failure: Error,
    nativeDevtools?: NativeDevtoolsApi
  ): ReturnType<typeof makeMockRegistry> {
    const registry = makeMockRegistry({ nativeDevtools });
    const resolve = registry.resolveService.getMockImplementation()!;
    registry.resolveService.mockImplementation(async (urn: string) => {
      if (urn.startsWith("AXService:")) throw failure;
      return resolve(urn);
    });
    return registry;
  }

  // The daemon connected and died during the read, which is how the crash
  // arrives when it attaches before it faults.
  function axApiThatCrashesOnRead(degraded: boolean): AXServiceApi {
    return {
      ...makeAXServiceApi({ alertVisible: false, elements: [] }, { degraded }),
      describe: async () => {
        throw axDaemonExitError({ code: 139, signal: "SIGSEGV" }, "connected");
      },
    };
  }

  it("says the service crashed instead of prescribing a reboot", async () => {
    const registry = registryWhereAxFailsToStart(startFailure({ code: 139, signal: "SIGSEGV" }));
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: UDID });

    expect(elementLineCount(result.description)).toBe(0);
    expect(result.hint).toMatch(/ax-service.*SIGSEGV/i);
    expect(result.hint).not.toContain("pre-boot accessibility settings");
    // Both remedies are named only to be ruled out.
    expect(result.hint).not.toMatch(/call boot-device/);
    expect(result.should_restart).toBeUndefined();
  });

  it("names whichever signal it was", async () => {
    const registry = registryWhereAxFailsToStart(startFailure({ code: 134, signal: "SIGABRT" }));
    const tool = createDescribeTool(registry);

    const result = await tool.execute({}, { udid: UDID });

    expect(result.hint).toContain("SIGABRT");
  });

  it("keeps the boot caveat for a start that failed without a crash or a measured boot state", async () => {
    // An exit code, and a daemon the simulator killed on its way down: a
    // reboot can bring the daemon back after either. These errors carry no
    // measurement of how the sim was booted, which the real factory attaches
    // (see ax-service-daemon-exit.test.ts), so they are still taken for a sim
    // not booted through argent.
    for (const exit of [{ code: 1 }, { code: 137, signal: "SIGKILL" }]) {
      const tool = createDescribeTool(registryWhereAxFailsToStart(startFailure(exit)));
      const result = await tool.execute({}, { udid: UDID });
      expect(result.hint).toContain("pre-boot accessibility settings");
      expect(result.hint).toContain("Call boot-device with force=true");
      expect(result.hint).not.toContain("crashed");
      // No read took place, and the error is not dropped.
      expect(result.hint).not.toContain("read returned no elements");
      expect(result.hint).toMatch(
        exit.signal
          ? /was killed by SIGKILL before connecting/
          : /exited with code 1 before connecting/
      );
    }
  });

  it("keeps an ordinary read failure an ordinary read failure", async () => {
    const axApi: AXServiceApi = {
      ...makeAXServiceApi({ alertVisible: false, elements: [] }),
      describe: async () => {
        throw new Error("ax-service daemon disconnected");
      },
    };
    const tool = createDescribeTool(makeMockRegistry({ axService: axApi }));

    const result = await tool.execute({}, { udid: UDID });

    expect(result.hint).toContain(
      "The accessibility read failed (ax-service daemon disconnected)."
    );
    expect(result.hint).not.toContain("crashed");
  });

  it("reports a crash during the read the same way, also on a sim booted externally", async () => {
    // Degraded and blind would otherwise be the blind caveat: "the read
    // returned no elements ... call boot-device with force=true". No read took
    // place, and the reboot is the loop.
    for (const degraded of [false, true]) {
      const tool = createDescribeTool(
        makeMockRegistry({ axService: axApiThatCrashesOnRead(degraded) })
      );
      const result = await tool.execute({}, { udid: UDID });
      expect(result.hint).toMatch(/ax-service.*SIGSEGV/i);
      expect(result.hint).not.toContain("pre-boot accessibility settings");
      expect(result.hint).not.toContain("The accessibility read failed");
    }
  });

  it("serves the native tree with the crash hint, on every call", async () => {
    // Never deduped: the native tree carries no system dialog and no
    // SpringBoard chrome, so each one may be missing what covers the screen.
    const tool = createDescribeTool(
      registryWhereAxFailsToStart(
        startFailure({ code: 139, signal: "SIGSEGV" }),
        nativeTree("com.example.app")
      )
    );

    const first = await tool.execute({}, { udid: UDID, bundleId: "com.example.app" });
    const second = await tool.execute({}, { udid: UDID, bundleId: "com.example.app" });

    expect(first.source).toBe("native-devtools");
    expect(first.description).toMatch(/AXButton\s+"Go"/);
    expect(first.hint).toMatch(/ax-service.*SIGSEGV/i);
    // The native tree's frames could not be turned upright without the
    // service, which names the UI's orientation, and the hint says so.
    expect(first.hint).toContain(
      unknownOrientationNote(
        { unknownReason: "the accessibility service is not running" },
        "these frames are in"
      )
    );
    expect(second.hint).toBe(first.hint);
  });

  describe("and the standing boot caveat", () => {
    // The crash hint says nothing about how the sim was booted, but the read
    // that crashed knew: the service reports it once connected, and a failed
    // start carries what the factory measured. The once-per-device state goes
    // by that, as it does for a read that worked.
    const response = {
      alertVisible: false,
      screenFrame: { width: 440, height: 956 },
      elements: [
        { label: "General", frame: { x: 0.045, y: 0.337, width: 0.9, height: 0.046 }, traits: [] },
      ],
    };
    const degradedRead = () =>
      createDescribeTool(
        makeMockRegistry({ axService: makeAXServiceApi(response, { degraded: true }) })
      ).execute({}, { udid: UDID });
    const crashedRead = (degraded: boolean) =>
      createDescribeTool(makeMockRegistry({ axService: axApiThatCrashesOnRead(degraded) })).execute(
        {},
        { udid: UDID }
      );

    it("is not re-armed by a crash on a sim still not booted through argent", async () => {
      expect((await degradedRead()).hint).toContain("pre-boot accessibility settings");
      expect((await crashedRead(true)).hint).toContain("crashed with SIGSEGV");
      // Same sim, same state: the caveat already told stays told.
      expect((await degradedRead()).hint).toBeUndefined();
    });

    it("is re-armed by a crash on a sim booted through argent", async () => {
      // The crashed read found the sim off the state the caveat describes, as a
      // read that timed out in its place would have. A later external boot of
      // the same udid has not been told.
      expect((await degradedRead()).hint).toContain("pre-boot accessibility settings");
      expect((await crashedRead(false)).hint).toContain("crashed with SIGSEGV");
      expect((await degradedRead()).hint).toContain("pre-boot accessibility settings");
    });

    it.each([true, false])(
      "is not consumed by a crash that comes first (sim not booted through argent: %s)",
      async (degraded) => {
        // A crashed read told the agent nothing about the boot, so the first
        // degraded read after it still owes the caveat.
        expect((await crashedRead(degraded)).hint).toContain("crashed with SIGSEGV");
        expect((await degradedRead()).hint).toContain("pre-boot accessibility settings");
        expect((await degradedRead()).hint).toBeUndefined();
      }
    );

    it("is not re-armed by a crash whose boot state nothing measured", async () => {
      expect((await degradedRead()).hint).toContain("pre-boot accessibility settings");
      const unmeasured = createDescribeTool(
        registryWhereAxFailsToStart(startFailure({ code: 139, signal: "SIGSEGV" }))
      );
      expect((await unmeasured.execute({}, { udid: UDID })).hint).toContain("crashed with SIGSEGV");
      expect((await degradedRead()).hint).toBeUndefined();
    });

    it("is not re-armed by a start that failed without a crash, its boot state unmeasured", async () => {
      // The crash's twin: the daemon was just as gone, and its hint is no more
      // a caveat than the crash hint is. The measured cases, over a real start,
      // are in ax-service-daemon-exit.test.ts.
      expect((await degradedRead()).hint).toContain("pre-boot accessibility settings");
      const failed = createDescribeTool(registryWhereAxFailsToStart(startFailure({ code: 1 })));
      expect((await failed.execute({}, { udid: UDID })).hint).toContain(
        "ax-service exited with code 1 before connecting"
      );
      expect((await degradedRead()).hint).toBeUndefined();
    });
  });

  it("sets the native fallback's own diagnosis apart from the crash", async () => {
    // `unregistered` prescribes a tool-server restart for native devtools. The
    // crash hint has just said a restart does not fix the crash, so the
    // diagnosis has to read as the fallback's, with the crash hint first.
    const tool = createDescribeTool(
      registryWhereAxFailsToStart(
        startFailure({ code: 139, signal: "SIGSEGV" }),
        makeNativeDevtoolsApi({ state: "unregistered" })
      )
    );

    const result = await tool.execute({}, { udid: UDID, bundleId: "com.example.app" });

    expect(result.hint).toMatch(/ax-service.*SIGSEGV/i);
    expect(result.hint).toMatch(/SIGSEGV.*native fallback.*unrelated to the crash/is);
    expect(result.hint).toContain("never registered its connection");
    expect(result.should_restart).toBeUndefined();
  });

  it("still flags the restart that brings the native fallback up", async () => {
    // With the accessibility read gone the native tree is the only one left,
    // and a stale process is one relaunch away from serving it.
    const tool = createDescribeTool(
      registryWhereAxFailsToStart(
        startFailure({ code: 139, signal: "SIGSEGV" }),
        makeNativeDevtoolsApi({ state: "stale_process" })
      )
    );

    const result = await tool.execute({}, { udid: UDID, bundleId: "com.example.app" });

    expect(result.should_restart).toBe(true);
    expect(result.hint).toMatch(/ax-service.*SIGSEGV/i);
    expect(result.hint).toContain("call restart-app then retry");
  });

  it("adds the system-app dead end to the crash hint instead of dropping it", async () => {
    const tool = createDescribeTool(
      registryWhereAxFailsToStart(startFailure({ code: 139, signal: "SIGSEGV" }))
    );

    const result = await tool.execute({}, { udid: UDID, bundleId: "com.apple.Preferences" });

    expect(result.hint).toMatch(/ax-service.*SIGSEGV/i);
    expect(result.hint).toContain(NON_INJECTABLE_NATIVE_WARNING);
    expect(result.should_restart).toBeUndefined();
  });

  it("keeps the crash hint ahead of a native fallback that could not be read", async () => {
    const tool = createDescribeTool(
      registryWhereAxFailsToStart(startFailure({ code: 139, signal: "SIGSEGV" }))
    );

    const result = await tool.execute({}, { udid: UDID });

    expect(result.hint).toMatch(/ax-service.*SIGSEGV/i);
    expect(result.hint).toMatch(/not evidence that nothing is on screen/);
    expect(result.should_restart).toBeUndefined();
  });

  it("does not turn a crash on a provider's device into that provider's reboot caveat", async () => {
    const external = { id: `ext:provider:${UDID}`, platform: "ios", kind: "simulator" } as const;
    const crashed = await describeIos(
      registryWhereAxFailsToStart(startFailure({ code: 139, signal: "SIGSEGV" })),
      external,
      {},
      { isTvOs: false }
    );
    // The crash hint says describe continues on the native hierarchy "where
    // that is available", so on a device that does not lend it, it says so.
    expect(crashed.hint).toContain("SIGSEGV");
    expect(crashed.hint).toMatch(/external provider.*fallback is unavailable/is);
    expect(crashed.hint).toContain("screenshot");
    expect(crashed.hint).not.toContain("Restart it from that application");

    // The same device with a daemon that merely failed to start keeps the
    // provider's caveat, with the failure in place of a read that never ran.
    const failed = await describeIos(
      registryWhereAxFailsToStart(startFailure({ code: 1 })),
      external,
      {},
      { isTvOs: false }
    );
    expect(failed.hint).toContain(`AXService:${UDID}`);
    expect(failed.hint).toContain("code 1");
    expect(failed.hint).toMatch(/cannot reboot this device/i);
    expect(failed.hint).toContain("screenshot");
  });
});

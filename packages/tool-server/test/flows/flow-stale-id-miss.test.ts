import { describe, vi, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ServiceState, type Registry } from "@argent/registry";
import type { AXTreeNode, AXTreeResponse } from "../../src/blueprints/ax-service";
import { readIosSimulatorUiTree } from "../../src/tools/flows/flow-ios-tree";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow, type FlowSelector } from "../../src/tools/flows/flow-utils";
import { withConnectedLibrary } from "../helpers/connected-library";

// The reason a selector miss reports, through the REAL runner and the real
// simulator tree read. The only seams are the services, and a pass-through spy
// on the miss path's extra read so a test can fail it or count it: the flow's
// own reads call the reader inside its module, past the spy.
vi.mock("../../src/tools/flows/flow-ios-tree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/flows/flow-ios-tree")>();
  return { ...actual, readIosSimulatorUiTree: vi.fn(actual.readIosSimulatorUiTree) };
});
// Vitest clears every mock before each test, which would wipe the reads of the
// concurrent cases still running; each case counts only its own registry's.
vi.setConfig({ clearMocks: false });

const APP = "com.example.app";
const PLAIN =
  'no visible element matched selector id="house.fill" — if it is off-screen, add a scroll-to step before this one';
const STALE = "no element with this id is in the accessibility tree right now, on screen or off";
// A static screen: nothing moves from the center or from the second start point.
const NO_MOVE =
  "(no swipe from 2 start points moved the content; if it can still scroll, set from: to an element or a point on it)";
const OLDER_FLOW =
  "Or an e2e test recorded on an iOS simulator by an older Argent can carry an id or role from " +
  "the view hierarchy, such as an SF Symbol name on an icon inside a button; re-record the " +
  "step, or target the control `describe` shows there.";
// The remedy of a step that neither waited nor scrolled.
const NOT_THERE_REMEDY = "add an await or scroll-to step before this one";

/** A tab bar whose Home button carries no id, plus whatever `extra` adds. */
function axTree(extra: AXTreeNode[]): AXTreeResponse {
  return {
    alertVisible: false,
    screenFrame: { width: 402, height: 874 },
    nodes: [
      { index: 0, label: APP, bundleId: APP },
      {
        index: 1,
        parentIndex: 0,
        label: "Home",
        traits: ["button", "selected"],
        frame: { x: 0, y: 0.92, width: 0.25, height: 0.06 },
      },
      ...extra,
    ],
    truncated: false,
    foregroundApp: APP,
    interfaceOrientation: "portrait",
    treeVersion: 3,
  };
}

const ANDROID_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" class="android.widget.FrameLayout" package="${APP}" bounds="[0,0][1080,1920]">
    <node index="0" class="android.widget.Button" text="Home" clickable="true" package="${APP}" bounds="[0,1800][270,1920]" />
  </node>
</hierarchy>`;

interface Sim {
  registry: Registry;
  urns: string[];
  /** Tools the run dispatched, `list-devices` and the failure screenshot aside. */
  tools: string[];
}

/**
 * `extra` as a function gets the swipes dispatched so far, to move the screen.
 * `library: false`: the native devtools service does not run, so no read has
 * an answer from the app's library.
 */
function device(
  extra: AXTreeNode[] | ((swipes: number) => AXTreeNode[]) = [],
  { library = true } = {}
): Sim {
  const sim: Sim = { urns: [], tools: [], registry: undefined as unknown as Registry };
  let swipes = 0;
  const ax = {
    degraded: false,
    tree: async () => axTree(typeof extra === "function" ? extra(swipes) : extra),
  };
  const android = {
    getHierarchy: async () => ({ xml: ANDROID_XML }),
    getScreenSize: async () => ({ width: 1080, height: 1920 }),
  };
  const registry = {
    getServiceState: () => ServiceState.IDLE,
    resolveService: async (urn: string) => {
      sim.urns.push(urn);
      return urn.startsWith("AndroidDevtools") ? android : ax;
    },
    invokeTool: async (id: string) => {
      if (id === "list-devices") return { devices: [] };
      if (id === "gesture-swipe") swipes++;
      if (id !== "screenshot") sim.tools.push(id);
      return { ok: true };
    },
    getTool: () => ({ inputSchema: { properties: { udid: {} } } }),
  } as unknown as Registry;
  sim.registry = library ? withConnectedLibrary(registry) : registry;
  return sim;
}

type Step = Parameters<typeof serializeFlow>[0]["steps"][number];

/** Run one flow; returns its result. */
async function run(
  sim: Sim,
  deviceId: string,
  steps: Step[],
  signal?: AbortSignal
): Promise<FlowRunResult> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "flow-stale-id-"));
  try {
    const dir = path.join(root, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    const flow = serializeFlow({ executionPrerequisite: "", steps });
    await fs.writeFile(path.join(dir, "flow.yaml"), flow, "utf8");
    const r = await createRunFlowTool(sim.registry).execute(
      {},
      { name: "flow", project_root: root, device: deviceId },
      { signal } as never
    );
    if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
    return r;
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

/** Run one step that must fail without dispatching anything; returns its reason. */
async function stepFails(sim: Sim, deviceId: string, step: Step): Promise<string> {
  const result = await run(sim, deviceId, [step]);
  if (result.steps[0]?.status !== "fail" || sim.tools.length > 0) {
    throw new Error(
      `expected the step to fail undispatched: ${JSON.stringify([result.steps, sim.tools])}`
    );
  }
  return result.steps[0].reason ?? "";
}

/** The miss path's extra reads made against this registry. */
function extraReads(sim: Sim): number {
  return vi.mocked(readIosSimulatorUiTree).mock.calls.filter(([r]) => r === sim.registry).length;
}

const ID = { identifier: "house.fill" };
const tap = (selector: FlowSelector): Step => ({ kind: "tap", selector });

// Each case waits out the full auto-wait, so they run side by side; each owns
// its registry, device id and project root.
describe.concurrent("a selector miss on an id", () => {
  it("names a stale id when no node in the accessibility tree carries it", async ({ expect }) => {
    const sim = device();
    const reason = await stepFails(sim, "00000000-0000-0000-0000-0000000000a1", tap(ID));

    expect(reason).toContain('no visible element matched selector id="house.fill"');
    expect(reason).toContain(STALE);
    expect(reason).toContain(
      "Either the element is not there at this moment (a banner or sheet that already closed, " +
        `a list row not loaded yet): ${NOT_THERE_REMEDY}. ${OLDER_FLOW}`
    );
    expect(reason).toContain("re-record the step, or target the control `describe` shows there");
    expect(reason).not.toContain("if it is off-screen");
    expect(extraReads(sim)).toBe(1);
  }, 20_000);

  it.for<[string, string, Step]>([
    ["long-press", "b1", { kind: "long-press", selector: ID }],
    ["pinch", "b2", { kind: "pinch", selector: ID, scale: 2 }],
    ["rotate", "b3", { kind: "rotate", selector: ID, by: 90 }],
    ["swipe", "b4", { kind: "swipe", from: { selector: ID }, direction: "up" }],
    ["type", "b5", { kind: "type", into: ID, text: "hello" }],
    ["snapshot cropOn", "b6", { kind: "snapshot", name: "icon", cropOn: ID }],
  ])(
    "names a stale id on a %s step too",
    { timeout: 20_000 },
    async ([, suffix, step], { expect }) => {
      const sim = device();
      const reason = await stepFails(sim, `00000000-0000-0000-0000-0000000000${suffix}`, step);

      expect(reason).toContain(STALE);
      expect(extraReads(sim)).toBe(1);
    }
  );

  it.for<[string, string, Step]>([
    ["await", "c1", { kind: "await", condition: "visible", selector: ID, timeout: 500 }],
    ["assert visible", "c2", { kind: "assert", condition: "visible", selector: ID }],
    ["assert text", "c3", { kind: "assert", condition: "text", selector: ID, expectedText: "x" }],
  ])(
    "names a stale id on an %s step",
    { timeout: 20_000 },
    async ([, suffix, step], { expect }) => {
      const sim = device();
      const reason = await stepFails(sim, `00000000-0000-0000-0000-0000000000${suffix}`, step);

      expect(reason).toContain('no visible element matched selector id="house.fill"');
      expect(reason).toContain(STALE);
      expect(extraReads(sim)).toBe(1);
    }
  );

  it("gives an await step that waited a remedy other than waiting", async ({ expect }) => {
    const sim = device();
    const reason = await stepFails(sim, "00000000-0000-0000-0000-0000000000c8", {
      kind: "await",
      condition: "visible",
      selector: ID,
      timeout: 500,
    });

    expect(reason).toBe(
      `no visible element matched selector id="house.fill", and ${STALE}. Either the element ` +
        "is not there at this moment (a banner or sheet that already closed, a list row further " +
        "down): for a list row, add a scroll-to step before this one; for a slow load, raise " +
        `this step's \`timeout:\`. ${OLDER_FLOW}`
    );
    expect(reason).not.toContain(NOT_THERE_REMEDY);
    expect(extraReads(sim)).toBe(1);
  }, 20_000);

  it("names a stale id when scroll-to reaches the end without it", async ({ expect }) => {
    const sim = device();
    const result = await run(sim, "00000000-0000-0000-0000-0000000000c4", [
      { kind: "scroll-to", target: ID, direction: "down" },
    ]);
    const reason = result.steps[0].reason ?? "";

    expect(result.steps[0].status).toBe("fail");
    expect(reason).toBe(
      `reached the end of the scroll without finding id="house.fill" ${NO_MOVE}, and ${STALE}. Either the ` +
        "element is not there at this moment (the list had not loaded its rows, or the element " +
        "is in the other direction): add an await step before this one for an element of the " +
        `loaded list, or change \`direction:\`. ${OLDER_FLOW}`
    );
    expect(reason).not.toContain(NOT_THERE_REMEDY);
    expect(extraReads(sim)).toBe(1);
  }, 20_000);

  it("names a stale id when scroll-to runs out of attempts without it", async ({ expect }) => {
    // Every swipe brings a new row: the scroll never reaches its end.
    const sim = device((swipes) => [
      {
        index: 2,
        parentIndex: 0,
        label: `Row ${swipes}`,
        traits: ["staticText"],
        frame: { x: 0.1, y: 0.4, width: 0.8, height: 0.05 },
      },
    ]);
    const result = await run(sim, "00000000-0000-0000-0000-0000000000ca", [
      { kind: "scroll-to", target: ID, direction: "down" },
    ]);
    const reason = result.steps[0].reason ?? "";

    expect(result.steps[0].status).toBe("fail");
    expect(sim.tools.filter((t) => t === "gesture-swipe")).toHaveLength(25);
    expect(reason).toBe(
      `id="house.fill" not found after 25 scroll attempts, and ${STALE}. Either the element is ` +
        "not there at this moment (the list had not loaded its rows, the element is in the " +
        "other direction, or it is more than 25 swipes away): add an await step before this " +
        "one for an element of the loaded list, change `direction:`, or add a scroll-to step " +
        `for an element on the way. ${OLDER_FLOW}`
    );
    expect(reason).not.toContain(NOT_THERE_REMEDY);
    expect(extraReads(sim)).toBe(1);
  }, 60_000);

  it("fails a scroll-to on a role no iOS element has without swiping", async ({ expect }) => {
    const sim = device();
    const reason = await stepFails(sim, "00000000-0000-0000-0000-0000000000c5", {
      kind: "scroll-to",
      target: { text: "Home", role: "AXScrollArea" },
      direction: "down",
    });

    expect(reason).toBe(
      'no visible element matched selector text="Home" role="AXScrollArea", and no element on ' +
        'an iOS simulator has the role "AXScrollArea". Its roles are AXHeading, AXSwitch, ' +
        "AXButton, AXTextField, AXLink, AXImage, AXStaticText, AXTabBar, AXAdjustable and " +
        "AXGroup. A role from another tree (the view hierarchy that an older Argent recorded " +
        "on, a physical iPhone, or another platform) never matches here; re-record the step, " +
        "or target the control `describe` shows there."
    );
    expect(reason).not.toContain("by an older Argent can carry");
    expect(extraReads(sim)).toBe(0);
  }, 20_000);

  it("names the role an id's element has when the selector names another", async ({ expect }) => {
    const sim = device([
      {
        index: 2,
        parentIndex: 0,
        identifier: "haptics",
        value: "1",
        traits: ["button", "toggleButton"],
        frame: { x: 0.1, y: 0.2, width: 0.8, height: 0.05 },
      },
    ]);
    const reason = await stepFails(
      sim,
      "00000000-0000-0000-0000-0000000000c6",
      tap({ identifier: "haptics", role: "AXAdjustable" })
    );

    expect(reason).toContain(
      'the element with this id has the role "AXSwitch", not "AXAdjustable"'
    );
    expect(extraReads(sim)).toBe(1);
  }, 20_000);

  it("names the switch role when an AXAdjustable selector misses", async ({ expect }) => {
    const sim = device();
    const reason = await stepFails(
      sim,
      "00000000-0000-0000-0000-0000000000c9",
      tap({ role: "AXAdjustable", within: { identifier: "KeyboardVisceral" } })
    );

    expect(reason).toContain(
      'a switch has the role "AXSwitch" on an iOS simulator, not "AXAdjustable"'
    );
    expect(reason).not.toContain("if it is off-screen");
    expect(extraReads(sim)).toBe(0);
  }, 20_000);

  it("pays no extra read for an unmet when guard", async ({ expect }) => {
    const sim = device();
    const result = await run(sim, "00000000-0000-0000-0000-0000000000c7", [
      {
        kind: "when",
        condition: { kind: "ui", condition: "visible", selector: ID },
        steps: [{ kind: "echo", message: "never" }],
      },
    ]);

    expect(result.steps.map((st) => st.status)).not.toContain("fail");
    expect(extraReads(sim)).toBe(0);
  }, 20_000);

  it("names a cover when the id is only on a node an alert or sheet covers", async ({ expect }) => {
    const sim = device([
      {
        index: 2,
        parentIndex: 0,
        covered: true,
        traits: [],
        frame: { x: 0, y: 0.1, width: 1, height: 0.5 },
      },
      {
        index: 3,
        parentIndex: 2,
        identifier: "house.fill",
        traits: ["image"],
        frame: { x: 0.1, y: 0.2, width: 0.1, height: 0.05 },
      },
    ]);
    const reason = await stepFails(sim, "00000000-0000-0000-0000-0000000000a3", tap(ID));

    expect(reason).toContain("is covered by an alert, sheet or popover");
    expect(reason).not.toContain("if it is off-screen");
    // The step's own read holds the covered leaves: no extra read.
    expect(extraReads(sim)).toBe(0);
  }, 20_000);

  it("keeps the scroll-to hint when the id is on a node off the screen", async ({ expect }) => {
    const sim = device([
      {
        index: 2,
        parentIndex: 0,
        identifier: "house.fill",
        traits: ["image"],
        frame: { x: 0.1, y: 1.5, width: 0.1, height: 0.05 },
      },
    ]);
    const reason = await stepFails(sim, "00000000-0000-0000-0000-0000000000a2", tap(ID));

    expect(reason).toBe(PLAIN);
    expect(extraReads(sim)).toBe(1);
  }, 20_000);

  it("never reads the accessibility tree on Android", async ({ expect }) => {
    const sim = device();
    const reason = await stepFails(sim, "emulator-5554", tap(ID));

    expect(reason).toBe(PLAIN);
    expect(sim.urns.length).toBeGreaterThan(0);
    expect(sim.urns.filter((urn) => urn.startsWith("AXService"))).toEqual([]);
    expect(extraReads(sim)).toBe(0);
  }, 20_000);

  it("keeps the plain hint when the extra read fails", async ({ expect }) => {
    const sim = device();
    vi.mocked(readIosSimulatorUiTree).mockImplementation(async (registry, dev) => {
      if (registry === sim.registry) throw new Error("ax-service went away");
      const actual = await vi.importActual<typeof import("../../src/tools/flows/flow-ios-tree")>(
        "../../src/tools/flows/flow-ios-tree"
      );
      return actual.readIosSimulatorUiTree(registry, dev);
    });
    const reason = await stepFails(sim, "00000000-0000-0000-0000-0000000000a4", tap(ID));

    expect(reason).toBe(PLAIN);
    expect(extraReads(sim)).toBe(1);
  }, 20_000);

  it("keeps the plain hint for a bare string, which also tries its text", async ({ expect }) => {
    const sim = device();
    const reason = await stepFails(
      sim,
      "00000000-0000-0000-0000-0000000000a5",
      tap({ text: "house.fill", loose: true })
    );

    expect(reason).toBe(
      'no visible element matched selector text="house.fill" — if it is off-screen, add a scroll-to step before this one'
    );
    expect(extraReads(sim)).toBe(0);
  }, 20_000);
});

// Each case swaps the miss read's implementation, so they run one at a time.
describe.concurrent("a miss on an id without the app's library", () => {
  // A control only the library adds is never in the accessibility tree, so
  // the stale-id text would send the author to re-record the same id.
  const LIBRARY =
    "The Argent library in com.example.app is not connected, so the runner tree has none of " +
    "the controls that only the library finds. If the target is such a control, start the e2e " +
    "test with `launch: com.example.app`.";

  it("names the library, not a stale id, on an action", async ({ expect }) => {
    const sim = device([], { library: false });
    const reason = await stepFails(sim, "00000000-0000-0000-0000-0000000000d1", tap(ID));

    expect(reason).toBe(`${PLAIN}. ${LIBRARY}`);
  }, 20_000);

  it("names the library, not a stale id, when scroll-to reaches the end", async ({ expect }) => {
    const sim = device([], { library: false });
    const result = await run(sim, "00000000-0000-0000-0000-0000000000d2", [
      { kind: "scroll-to", target: ID, direction: "down" },
    ]);

    expect(result.steps[0].status).toBe("fail");
    expect(result.steps[0].reason).toBe(
      `reached the end of the scroll without finding id="house.fill" ${NO_MOVE}. ${LIBRARY}`
    );
  }, 20_000);
});

describe("the miss read on an id", () => {
  it("keeps the plain hint when the extra read was cut short", async ({ expect }) => {
    // The flow's own reads are whole; only the miss path's read is truncated,
    // so it cannot show the id is nowhere.
    const sim = device();
    vi.mocked(readIosSimulatorUiTree).mockImplementation(async (registry, dev) => {
      const actual = await vi.importActual<typeof import("../../src/tools/flows/flow-ios-tree")>(
        "../../src/tools/flows/flow-ios-tree"
      );
      const tree = await actual.readIosSimulatorUiTree(registry, dev);
      return registry === sim.registry ? { ...tree, truncated: true } : tree;
    });
    const reason = await stepFails(sim, "00000000-0000-0000-0000-0000000000a6", tap(ID));

    expect(reason).toBe(PLAIN);
    expect(extraReads(sim)).toBe(1);
  }, 20_000);

  it("skips the step as aborted when the run is cancelled during the extra read", async ({
    expect,
  }) => {
    const sim = device();
    const controller = new AbortController();
    vi.mocked(readIosSimulatorUiTree).mockImplementation(async (registry, dev) => {
      if (registry === sim.registry) {
        controller.abort();
        return new Promise(() => {});
      }
      const actual = await vi.importActual<typeof import("../../src/tools/flows/flow-ios-tree")>(
        "../../src/tools/flows/flow-ios-tree"
      );
      return actual.readIosSimulatorUiTree(registry, dev);
    });
    const r = await run(sim, "00000000-0000-0000-0000-0000000000a7", [tap(ID)], controller.signal);

    expect(r.steps.map((st) => `${st.kind}:${st.status}`)).toEqual(["tap:skip"]);
    expect(r.steps[0].reason).toBe("run aborted");
    expect(r.aborted).toBe(true);
    expect(extraReads(sim)).toBe(1);
  }, 20_000);
});

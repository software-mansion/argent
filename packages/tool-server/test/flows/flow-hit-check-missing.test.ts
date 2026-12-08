import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { ServiceState, type Registry } from "@argent/registry";
import type {
  DescribeNode,
  DescribeTreeData,
  HitCheckMissing,
} from "../../src/tools/describe/contract";

// The iOS simulator read when the app's library cannot say what covers an
// element: the runner tree is served directly, with or without the record.
let nextRead: () => Pick<DescribeTreeData, "tree" | "hitCheckMissing">;
vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    source: "ax-service",
    ...nextRead(),
  })),
}));

import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { probeWhenCondition } from "../../src/tools/flows/flow-actions";
import type { DeviceInfo } from "@argent/registry";

const DEVICE = "00000000-0000-0000-0000-0000000000ab";
const APP = "com.example.app";
const NOT_CONNECTED: HitCheckMissing = { cause: "not-connected", bundleId: APP };
const NO_SERVICE: HitCheckMissing = { cause: "no-service", bundleId: APP };
const TOO_OLD: HitCheckMissing = {
  cause: "too-old",
  bundleId: APP,
  error: "Unsupported method: ViewHierarchy.hitTestPoints",
};
const NO_ANSWER: HitCheckMissing = { cause: "no-answer", bundleId: APP };
const BUDGET_MS = 15_000;
const ACTION_MS = 7_500;

let tmpDir: string;
let calls: string[];
let measures: number;
/** What `appConnectionState` answers when a wait ends. */
let measuredState: string;
/** The native devtools service's state when a wait ends. */
let serviceState: ServiceState;

function node(partial: Partial<DescribeNode>): DescribeNode {
  return {
    role: "AXButton",
    frame: { x: 0.1, y: 0.4, width: 0.3, height: 0.05 },
    children: [],
    ...partial,
  };
}

const save = (extra: Partial<DescribeNode> = {}) => node({ label: "Save", ...extra });

function screen(...children: DescribeNode[]): DescribeNode {
  return node({
    role: "AXWindow",
    label: undefined,
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children,
  });
}

/** Serve reads with the record until `until` ms of fake time passed, then `after`. */
function serve(
  tree: DescribeNode,
  missing: HitCheckMissing | undefined,
  until = Infinity,
  after: DescribeNode = tree
): void {
  const start = Date.now();
  nextRead = () =>
    Date.now() - start < until
      ? { tree: structuredClone(tree), ...(missing ? { hitCheckMissing: missing } : {}) }
      : { tree: structuredClone(after) };
}

function registry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string) => {
      if (id === "list-devices") return { devices: [] };
      calls.push(id);
      return { ok: true };
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
    getServiceState: () => serviceState,
    resolveService: vi.fn(async () => ({
      isConnected: () => false,
      appConnectionState: async () => {
        measures += 1;
        return measuredState;
      },
    })),
  } as unknown as Registry;
}

async function run(steps: string): Promise<FlowRunResult & { elapsed: number }> {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "t.yaml"), `version: 2\nsteps:\n${steps}`, "utf8");
  const start = Date.now();
  const r = await createRunFlowTool(registry()).execute(
    {},
    { name: "t", project_root: tmpDir, device: DEVICE }
  );
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return Object.assign(r, { elapsed: Date.now() - start });
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-hit-missing-"));
  calls = [];
  measures = 0;
  measuredState = "stale_process";
  serviceState = ServiceState.RUNNING;
  vi.useFakeTimers();
  vi.setTimerTickMode("nextTimerAsync");
});
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("a gesture on an element when the app's library cannot say what covers it", () => {
  it("waits for the library to the connect budget, then errors with the measured state", async () => {
    serve(screen(save()), NOT_CONNECTED);
    const r = await run("  - tap: Save\n");
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toMatch(
      /^the Argent library in com\.example\.app is not connected, so the runner cannot check what covers text="Save", and no tap was sent\. The running com\.example\.app process was started before this tool-server put the library in place \(outside argent, or by another tool-server\)\. Start the e2e test with `launch: com\.example\.app`, then run it again\.$/
    );
    expect(calls).not.toContain("gesture-tap");
    expect(measures).toBe(1);
    expect(r.elapsed).toBeGreaterThanOrEqual(BUDGET_MS);
    expect(r.elapsed).toBeLessThan(BUDGET_MS + 2000);
  });

  it("taps once the library connects", async () => {
    serve(screen(save()), NOT_CONNECTED, 3000);
    const r = await run("  - tap: Save\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(calls).toContain("gesture-tap");
    expect(measures).toBe(0);
  });

  it("refuses the tap when the library connects and finds a cover", async () => {
    serve(screen(save()), NOT_CONNECTED, 3000, screen(save({ coveredBy: 'AXButton "Form"' })));
    const r = await run("  - tap: Save\n");
    expect(r.steps[0]).toMatchObject({ status: "fail" });
    expect(r.steps[0]!.reason).toContain('is covered by AXButton "Form", so no tap was sent');
    expect(calls).not.toContain("gesture-tap");
  });

  it("reads once more when the measurement finds the library connected", async () => {
    measuredState = "connected";
    serve(screen(save()), NOT_CONNECTED);
    // The dial lands while the state is measured.
    const start = Date.now();
    nextRead = () =>
      measures === 0
        ? { tree: screen(save()), hitCheckMissing: NOT_CONNECTED }
        : { tree: screen(save()) };
    const r = await run("  - tap: Save\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(measures).toBe(1);
    expect(Date.now() - start).toBeGreaterThanOrEqual(BUDGET_MS);
  });

  it("errors at once for an old library, which no wait changes", async () => {
    serve(screen(save()), TOO_OLD);
    const r = await run("  - tap: Save\n");
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toContain(
      'the Argent library in com.example.app is too old for e2e tests (Unsupported method: ViewHierarchy.hitTestPoints), so the runner cannot check what covers text="Save", and no tap was sent. Relaunch the app with a `launch: com.example.app` step.'
    );
    expect(calls).not.toContain("gesture-tap");
    expect(measures).toBe(0);
    expect(r.elapsed).toBeLessThan(1000);
  });

  it("waits for a service that is not running, as on a fresh tool-server", async () => {
    serviceState = ServiceState.IDLE;
    serve(screen(save()), NO_SERVICE);
    const r = await run("  - tap: Save\n");
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toContain(
      'the Argent library in com.example.app is not connected: the native devtools service of this tool-server is not running for this simulator, so the runner cannot check what covers text="Save", and no tap was sent. Start the e2e test with `launch: com.example.app`, then run it again.'
    );
    expect(calls).not.toContain("gesture-tap");
    expect(r.elapsed).toBeGreaterThanOrEqual(BUDGET_MS);
  });

  it.each([
    ["a tap", "  - tap: Save\n", 'cannot check what covers text="Save", and no tap was sent.'],
    ["a condition", "  - assert: { visible: Save }\n", 'cannot judge visible on text="Save".'],
  ])(
    "gives %s the measured state when the service starts after the last read",
    async (_name, step, cannot) => {
      measuredState = "unregistered";
      serve(screen(save()), NO_SERVICE);
      const r = await run(step);
      expect(r.steps[0]).toMatchObject({ status: "error" });
      expect(r.steps[0]!.reason).toContain(`is not connected, so the runner ${cannot}`);
      expect(r.steps[0]!.reason).toContain("Another tool-server may hold this simulator.");
      expect(r.steps[0]!.reason).not.toContain("service of this tool-server is not running");
    }
  );

  it("taps once a service that was not running starts and the app connects", async () => {
    serve(screen(save()), NO_SERVICE, 4000);
    const r = await run("  - tap: Save\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(calls).toContain("gesture-tap");
  });

  it.each([
    ["long-press", "  - long-press: { on: Save }\n", "no long-press was sent"],
    ["type", '  - type: { into: Save, text: "hi" }\n', "no text was sent"],
    ["swipe", "  - swipe: { from: Save, direction: left }\n", "no swipe was sent"],
    ["pinch", "  - pinch: { on: Save, scale: 2 }\n", "no pinch was sent"],
    ["rotate", "  - rotate: { on: Save, by: 90 }\n", "no rotate was sent"],
  ])("blocks a %s on an element the same way", async (_name, step, notSent) => {
    serve(screen(save()), TOO_OLD);
    const r = await run(step);
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toContain(`what covers text="Save", and ${notSent}.`);
    expect(calls.filter((id) => id.startsWith("gesture-") || id === "keyboard")).toEqual([]);
  });

  it("sends a tap at a point, which needs no hit check", async () => {
    serve(screen(save()), NOT_CONNECTED);
    const r = await run("  - tap: { x: 0.5, y: 0.5 }\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(calls).toContain("gesture-tap");
  });

  it.each([
    [NOT_CONNECTED, "is not connected", "start the e2e test with `launch: com.example.app`"],
    [TOO_OLD, "is too old", "update argent, then relaunch the app with `launch: com.example.app`"],
    [NO_ANSWER, "did not answer in time", "run the e2e test again"],
  ])(
    "fails a selector with no match after 7.5 s, and names the library (%o)",
    async (missing, state, fix) => {
      serve(screen(save()), missing);
      const r = await run("  - tap: Cancel\n");
      expect(r.steps[0]).toMatchObject({ status: "fail" });
      expect(r.steps[0]!.reason).toBe(
        'no visible element matched selector text="Cancel" — if it is off-screen, add a ' +
          `scroll-to step before this one. The Argent library in com.example.app ${state}, so ` +
          "the runner tree has none of the controls that only the library finds. If the target " +
          `is such a control, ${fix}.`
      );
      expect(r.elapsed).toBeGreaterThanOrEqual(ACTION_MS);
      expect(r.elapsed).toBeLessThan(ACTION_MS + 2000);
    }
  );

  it("taps a key of the keyboard, which the library does not judge, at once", async () => {
    serve(screen(save(), node({ label: "Search", keyboard: true })), NOT_CONNECTED);
    const r = await run("  - tap: Search\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(calls).toContain("gesture-tap");
    expect(r.elapsed).toBeLessThan(1000);
  });

  it("taps on a read whose library call failed: a missed cover only means the next read asks", async () => {
    serve(screen(save()), NO_ANSWER);
    const r = await run("  - tap: Save\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(calls).toContain("gesture-tap");
    expect(r.elapsed).toBeLessThan(1000);
  });

  it("does not name the library in a miss on a read the library answered", async () => {
    serve(screen(save()), undefined);
    const r = await run("  - tap: Cancel\n");
    expect(r.steps[0]).toMatchObject({ status: "fail" });
    expect(r.steps[0]!.reason).not.toContain("Argent library");
  });

  it("keeps the library note on a miss that names the element's state", async () => {
    serve(screen(save({ checkable: true, checked: false })), NO_ANSWER);
    const r = await run("  - tap: { text: Save, checked: true }\n");
    expect(r.steps[0]).toMatchObject({ status: "fail" });
    expect(r.steps[0]!.reason).toContain("shows, but not with checked=true");
    expect(r.steps[0]!.reason).toContain("The Argent library in com.example.app did not answer");
    expect(calls).not.toContain("gesture-tap");
  });

  it("is a skip when the run is cancelled during the wait", async () => {
    serve(screen(save()), NOT_CONNECTED);
    const controller = new AbortController();
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "t.yaml"), "version: 2\nsteps:\n  - tap: Save\n", "utf8");
    setTimeout(() => controller.abort(), 4000);
    const r = await createRunFlowTool(registry()).execute(
      {},
      { name: "t", project_root: tmpDir, device: DEVICE },
      { signal: controller.signal } as never
    );
    if (!("steps" in r)) throw new Error(r.notice);
    expect(r.steps[0]).toMatchObject({ status: "skip" });
    expect(calls).not.toContain("gesture-tap");
  });
});

describe("a condition when the app's library cannot say what covers an element", () => {
  it("judges visible on the first read the library answers, after the assert grace", async () => {
    serve(screen(save()), NOT_CONNECTED, 3000, screen(save({ coveredBy: 'AXButton "Form"' })));
    const r = await run("  - assert: { visible: Save }\n");
    expect(r.steps[0]).toMatchObject({ status: "fail" });
    expect(r.steps[0]!.reason).toContain('it is covered by AXButton "Form"');
    expect(r.elapsed).toBeLessThan(5000);
  });

  it.each([
    [
      "unregistered",
      "Another tool-server may hold this simulator. Stop it, run `argent server stop`",
    ],
    ["indeterminate", "could not be inspected. Start the e2e test with `launch: com.example.app`"],
    ["connecting", "its library is still connecting. Run the e2e test again."],
    ["not_running", "is not running. Start the e2e test with `launch: com.example.app`"],
  ])("gives the %s state an e2e remedy, not a tool or coordinates", async (state, remedy) => {
    measuredState = state;
    serve(screen(save()), NOT_CONNECTED);
    const r = await run("  - assert: { visible: Save }\n");
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toContain(remedy);
    expect(r.steps[0]!.reason).not.toMatch(/restart-app|coordinate|describe/);
  });

  it("errors after the connect budget when a pass could be a cover the library would name", async () => {
    serve(screen(save()), NOT_CONNECTED);
    const r = await run("  - assert: { visible: Save }\n");
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toMatch(
      /^the Argent library in com\.example\.app is not connected, so the runner cannot judge visible on text="Save"\. The running com\.example\.app process/
    );
    expect(r.elapsed).toBeGreaterThanOrEqual(BUDGET_MS);
  });

  it("judges an await with a short timeout on the read once the library connects", async () => {
    serve(screen(save()), NOT_CONNECTED, 3000);
    const r = await run("  - await: { visible: Save, timeout: 1000 }\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(r.elapsed).toBeGreaterThanOrEqual(3000);
  });

  it("keeps waiting for the library through reads that fail, as while the app relaunches", async () => {
    const start = Date.now();
    nextRead = () => {
      const t = Date.now() - start;
      if (t < 2000) return { tree: screen(save()), hitCheckMissing: NOT_CONNECTED };
      if (t < 4000) throw new Error("the accessibility tree is empty");
      return { tree: screen(save()) };
    };
    const r = await run("  - await: { visible: Save, timeout: 1000 }\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(r.elapsed).toBeGreaterThanOrEqual(4000);
  });

  it("polls hidden to its own deadline with an old library, so the element can still go", async () => {
    serve(screen(save()), TOO_OLD, 2000, screen(node({ label: "Other" })));
    const r = await run("  - await: { hidden: Save, timeout: 5000 }\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(r.elapsed).toBeGreaterThanOrEqual(2000);
  });

  it("passes exists, which covers do not change, at once", async () => {
    serve(screen(save()), NOT_CONNECTED);
    const r = await run("  - assert: { exists: Save }\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(r.elapsed).toBeLessThan(1000);
  });

  // With no match, the element may be a control only the library adds.
  it.each(["visible", "hidden", "exists"])(
    "does not judge %s with no match, and errors after the connect budget",
    async (condition) => {
      serve(screen(node({ label: "Other" })), NOT_CONNECTED);
      const r = await run(`  - assert: { ${condition}: Save }\n`);
      expect(r.steps[0]).toMatchObject({ status: "error" });
      expect(r.steps[0]!.reason).toMatch(
        new RegExp(
          `^the Argent library in com\\.example\\.app is not connected, so the runner cannot judge ${condition} on text="Save"\\.`
        )
      );
      expect(r.elapsed).toBeGreaterThanOrEqual(BUDGET_MS);
    }
  );

  it("does not pass hidden on a read whose library call failed, and judges the next answered read", async () => {
    // The control the condition names is one only the library adds: a failed
    // call leaves it out of the read.
    serve(screen(node({ label: "Other" })), NO_ANSWER, 2000, screen(save()));
    const r = await run("  - assert: { hidden: Save }\n");
    expect(r.steps[0]).toMatchObject({ status: "fail" });
    expect(r.elapsed).toBeGreaterThanOrEqual(2000);
  });

  it("errors a condition with no match when the library never answers", async () => {
    measuredState = "connected";
    serve(screen(node({ label: "Other" })), NO_ANSWER);
    const r = await run("  - assert: { hidden: Save }\n");
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toBe(
      'the Argent library in com.example.app did not answer the runner\'s reads in time, so the runner cannot judge hidden on text="Save". The app may be busy. Run the e2e test again.'
    );
    expect(r.elapsed).toBeGreaterThanOrEqual(BUDGET_MS);
  });

  it("waits to its own deadline with an old library and no match, then errors", async () => {
    serve(screen(node({ label: "Other" })), TOO_OLD);
    const r = await run("  - await: { hidden: Save, timeout: 3000 }\n");
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toContain("is too old for e2e tests");
    expect(r.elapsed).toBeGreaterThanOrEqual(3000);
    expect(r.elapsed).toBeLessThan(BUDGET_MS);
    expect(measures).toBe(0);
  });

  it("judges a condition with no match on the first read the library answers", async () => {
    serve(screen(node({ label: "Other" })), NOT_CONNECTED, 3000);
    const hidden = await run("  - assert: { hidden: Save }\n");
    expect(hidden.steps[0]).toMatchObject({ status: "pass" });
    expect(hidden.elapsed).toBeGreaterThanOrEqual(3000);
    serve(screen(node({ label: "Other" })), NOT_CONNECTED, 3000);
    const visible = await run("  - assert: { visible: Save }\n");
    expect(visible.steps[0]).toMatchObject({ status: "fail" });
    expect(visible.steps[0]!.reason).not.toContain("Argent library");
    expect(visible.elapsed).toBeLessThan(BUDGET_MS);
  });

  it("waits on hidden and text while a match shows", async () => {
    serve(screen(save()), NOT_CONNECTED, 3000, screen(save({ coveredBy: 'AXButton "Form"' })));
    const hidden = await run("  - assert: { hidden: Save }\n");
    expect(hidden.steps[0]).toMatchObject({ status: "pass" });
    serve(screen(save()), TOO_OLD);
    const text = await run('  - assert: { text: { in: Save, equals: "Save" } }\n');
    expect(text.steps[0]).toMatchObject({ status: "error" });
    expect(text.steps[0]!.reason).toContain('cannot judge text on text="Save"');
  });

  it("does not wait for the library in the recorder's re-probe, which has its own budget", async () => {
    serve(screen(save()), NOT_CONNECTED);
    const start = Date.now();
    const device = { platform: "ios", kind: "simulator", id: DEVICE } as DeviceInfo;
    const r = await probeWhenCondition(
      { registry: registry(), device },
      { condition: "visible", selector: { text: "Save" } },
      { waitForLibrary: false }
    );
    expect(r).toMatchObject({ ok: false, indeterminate: true, error: true });
    expect(r.reason).toContain("is not connected, so the runner cannot judge visible");
    expect(Date.now() - start).toBeLessThan(2000);
    expect(measures).toBe(0);
  });

  it("errors a when guard rather than skipping its block", async () => {
    serve(screen(save()), NOT_CONNECTED);
    const r = await run(
      "  - when: { visible: Save }\n    steps:\n      - tap: { x: 0.5, y: 0.5 }\n"
    );
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toContain("cannot judge visible on");
    expect(calls).not.toContain("gesture-tap");
  });
});

// A scroll-to that would stop on its target reads again while the read has no
// covers but the keyboard's: a tab bar the library would name may cover it.
describe("scroll-to when the app's library cannot say what covers its target", () => {
  const list = (offset: number, cover?: string): DescribeNode =>
    screen(
      node({
        role: "AXScrollArea",
        scrollable: true,
        frame: { x: 0, y: 0, width: 1, height: 1 },
      }),
      node({
        identifier: "save",
        frame: { x: 0.1, y: 0.86 - offset, width: 0.8, height: 0.08 },
        ...(cover ? { coveredBy: cover } : {}),
      })
    );

  it("sends no swipe while it waits, then scrolls the target out from under the tab bar", async () => {
    let offset = 0;
    const start = Date.now();
    nextRead = () => {
      const free = offset > 0;
      return Date.now() - start < 3000
        ? { tree: list(offset), hitCheckMissing: NOT_CONNECTED }
        : { tree: list(offset, free ? undefined : 'AXButton "Tab Bar"') };
    };
    const reg = registry();
    (reg.invokeTool as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
      if (id === "list-devices") return { devices: [] };
      calls.push(id);
      if (id === "gesture-swipe") {
        expect(Date.now() - start).toBeGreaterThanOrEqual(3000);
        offset = 0.4;
      }
      return { ok: true };
    });
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "t.yaml"),
      "version: 2\nsteps:\n  - scroll-to: { target: { id: save } }\n",
      "utf8"
    );
    const r = await createRunFlowTool(reg).execute(
      {},
      { name: "t", project_root: tmpDir, device: DEVICE }
    );
    if (!("steps" in r)) throw new Error("expected a run result");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(calls.filter((c) => c === "gesture-swipe")).toHaveLength(1);
    expect(measures).toBe(0);
  });

  it("scrolls a cut target out from under the tab bar the library names after a wait", async () => {
    // The card's window cuts it by less than a swipe can move: on a read the
    // library answers, nothing covers it at once, but the read before that
    // waited, and that wait is not a scroll that left the cut in place.
    const card = (scrolled: boolean, cover?: string): DescribeNode =>
      screen(
        node({
          role: "AXScrollArea",
          scrollable: true,
          frame: { x: 0, y: 0, width: 1, height: 1 },
        }),
        node({
          identifier: "card",
          ...(scrolled
            ? { frame: { x: 0.6, y: 0.2, width: 0.3, height: 0.38 } }
            : {
                frame: { x: 0.6, y: 0.42, width: 0.3, height: 0.38 },
                clipBounds: { x: 0, y: 0.4, width: 1, height: 0.4 },
                clipAnchors: { y: { x: 0.75, y: 0.45 } },
              }),
          ...(cover ? { coveredBy: cover } : {}),
        })
      );
    let scrolled = false;
    const start = Date.now();
    nextRead = () =>
      Date.now() - start < 3000
        ? { tree: card(scrolled), hitCheckMissing: NOT_CONNECTED }
        : { tree: card(scrolled, scrolled ? undefined : 'AXButton "Tab Bar"') };
    const reg = registry();
    (reg.invokeTool as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
      if (id === "list-devices") return { devices: [] };
      calls.push(id);
      if (id === "gesture-swipe") scrolled = true;
      return { ok: true };
    });
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "t.yaml"),
      "version: 2\nsteps:\n  - scroll-to: { target: { id: card } }\n",
      "utf8"
    );
    const r = await createRunFlowTool(reg).execute(
      {},
      { name: "t", project_root: tmpDir, device: DEVICE }
    );
    if (!("steps" in r)) throw new Error("expected a run result");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(calls.filter((c) => c === "gesture-swipe")).toHaveLength(1);
  });

  it("errors with the measured state when the library never connects, and sends no swipe", async () => {
    serve(list(0), NOT_CONNECTED);
    const r = await run("  - scroll-to: { target: { id: save } }\n");
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toBe(
      "the Argent library in com.example.app is not connected, so the runner cannot check what " +
        'covers id="save", and scroll-to cannot tell whether it is in view. The running ' +
        "com.example.app process was started before this tool-server put the library in place " +
        "(outside argent, or by another tool-server). Start the e2e test with `launch: " +
        "com.example.app`, then run it again."
    );
    expect(calls).not.toContain("gesture-swipe");
    expect(measures).toBe(1);
    expect(r.elapsed).toBeGreaterThanOrEqual(BUDGET_MS);
    expect(r.elapsed).toBeLessThan(BUDGET_MS + 2000);
  });

  it("errors at once for an old library", async () => {
    serve(list(0), TOO_OLD);
    const r = await run("  - scroll-to: { target: { id: save } }\n");
    expect(r.steps[0]).toMatchObject({ status: "error" });
    expect(r.steps[0]!.reason).toContain("is too old for e2e tests");
    expect(r.elapsed).toBeLessThan(1000);
    expect(measures).toBe(0);
  });

  it("scrolls on while the target has no match: a cover cannot make it show", async () => {
    let swipes = 0;
    const start = Date.now();
    nextRead = () => ({
      tree: swipes === 0 ? screen(node({ label: "Top" })) : list(0.4),
      hitCheckMissing: NOT_CONNECTED,
    });
    const reg = registry();
    (reg.invokeTool as ReturnType<typeof vi.fn>).mockImplementation(async (id: string) => {
      if (id === "list-devices") return { devices: [] };
      calls.push(id);
      if (id === "gesture-swipe") {
        swipes += 1;
        // The first swipe goes out before any wait.
        if (swipes === 1) expect(Date.now() - start).toBeLessThan(3000);
      }
      return { ok: true };
    });
    nextRead = (() => {
      const read = nextRead;
      return () => (Date.now() - start > 5000 ? { tree: list(0.4) } : read());
    })();
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "t.yaml"),
      "version: 2\nsteps:\n  - scroll-to: { target: { id: save } }\n",
      "utf8"
    );
    const r = await createRunFlowTool(reg).execute(
      {},
      { name: "t", project_root: tmpDir, device: DEVICE }
    );
    if (!("steps" in r)) throw new Error("expected a run result");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(swipes).toBe(1);
  });

  it("does not wait on a library that did not answer in time", async () => {
    serve(list(0.4), NO_ANSWER);
    const r = await run("  - scroll-to: { target: { id: save } }\n");
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(r.elapsed).toBeLessThan(2000);
  });

  it("is aborted by a cancel during the wait", async () => {
    serve(list(0), NOT_CONNECTED);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 2000);
    const dir = path.join(tmpDir, ".argent", "flows");
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, "t.yaml"),
      "version: 2\nsteps:\n  - scroll-to: { target: { id: save } }\n",
      "utf8"
    );
    const r = await createRunFlowTool(registry()).execute(
      {},
      { name: "t", project_root: tmpDir, device: DEVICE },
      { signal: controller.signal } as never
    );
    const steps = "steps" in r ? r.steps : [];
    expect(steps[0]?.status).toBe("skip");
    expect(calls).not.toContain("gesture-swipe");
  });
});

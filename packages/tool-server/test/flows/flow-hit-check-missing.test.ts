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
const BUDGET_MS = 15_000;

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

  it("keeps the selector miss, and its 7.5 s, for a selector with no match", async () => {
    serve(screen(save()), NOT_CONNECTED);
    const r = await run("  - tap: Cancel\n");
    expect(r.steps[0]).toMatchObject({ status: "fail" });
    expect(r.steps[0]!.reason).not.toContain("Argent library");
    expect(r.elapsed).toBeLessThan(BUDGET_MS);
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

  it.each([
    ["exists, which covers do not change", "  - assert: { exists: Save }\n", save()],
    ["hidden on a gone element", "  - assert: { hidden: Save }\n", node({ label: "Other" })],
  ])("passes %s at once", async (_name, step, child) => {
    serve(screen(child), NOT_CONNECTED);
    const r = await run(step);
    expect(r.steps[0]).toMatchObject({ status: "pass" });
    expect(r.elapsed).toBeLessThan(1000);
  });

  it("fails visible on an absent element as before: no cover makes it visible", async () => {
    serve(screen(node({ label: "Other" })), NOT_CONNECTED);
    const r = await run("  - assert: { visible: Save }\n");
    expect(r.steps[0]).toMatchObject({ status: "fail" });
    expect(r.steps[0]!.reason).not.toContain("Argent library");
    expect(r.elapsed).toBeLessThan(BUDGET_MS);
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

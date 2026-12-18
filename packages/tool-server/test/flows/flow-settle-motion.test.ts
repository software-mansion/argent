import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeTreeData } from "../../src/tools/describe/contract";

// An app that slides a bar in with an animation that lets no touch through:
// the tree already reports the bar where the animation ends, so it settles at
// once, and a tap there before the end goes to whatever lies behind. The
// settle sends the app the points the step presses, and holds the press while
// the app answers that a touch there would be dropped.
const events: string[] = [];
let reads = 0;
let checks = 0;
let dropped: (check: number) => boolean;

const BUTTON = { x: 0.2, y: 0.4, width: 0.6, height: 0.1 };
const END = { x: 0.2, y: 0.1, width: 0.6, height: 0.1 };

vi.mock("../../src/tools/flows/flow-tree", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-tree")>()),
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => {
    reads += 1;
    return {
      tree: {
        role: "AXWindow",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          { role: "AXButton", identifier: "pick", label: "Pick", frame: BUTTON, children: [] },
          { role: "AXStaticText", label: "End", frame: END, children: [] },
        ],
      },
      source: "ax-service",
      foregroundApp: "com.example.app",
      interfaceOrientation: "portrait",
    };
  }),
}));

vi.mock("../../src/tools/flows/flow-ios-hit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-ios-hit")>()),
  iosTouchesDropped: vi.fn(
    async (
      _registry: unknown,
      _device: unknown,
      _read: unknown,
      points: readonly { x: number; y: number; identifier?: string; label?: string }[] = []
    ) => {
      checks += 1;
      events.push(
        `check after read ${reads} [${points.map((p) => `${p.x},${p.y}${p.identifier ? ` #${p.identifier}` : ""}${p.label ? ` ${p.label}` : ""}`).join(" ")}]`
      );
      return dropped(checks);
    }
  ),
}));

import { SETTLE_TIMEOUT_MS } from "../../src/tools/flows/flow-actions";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow } from "../../src/tools/flows/flow-utils";
import type { FlowStep } from "../../src/tools/flows/flow-utils";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const DEVICE = "00000000-0000-0000-0000-0000000000ab"; // iOS UDID shape
let tmpDir: string;

function mockRegistry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: Record<string, unknown>) => {
      if (id === "list-devices") return { devices: [] };
      if (id === "screenshot") return {};
      events.push(
        `${id} after read ${reads}${args.x !== undefined ? ` at ${args.x},${args.y}` : ""}`
      );
      return { ok: true };
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;
}

async function run(step: FlowStep): Promise<FlowRunResult> {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "step.yaml"),
    serializeFlow({ executionPrerequisite: "", steps: [step] }),
    "utf8"
  );
  const r = await createRunFlowTool(mockRegistry()).execute(
    {},
    { name: "step", project_root: tmpDir, device: DEVICE }
  );
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r;
}

const tapPick: FlowStep = { kind: "tap", selector: { text: "Pick", loose: true } };

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-settle-motion-"));
  events.length = 0;
  reads = 0;
  checks = 0;
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("settleTree holds a press the app would drop", () => {
  it("taps a selector's match once a touch at its centre would reach it", async () => {
    dropped = (check) => check <= 2;

    expect((await run(tapPick)).ok).toBe(true);

    expect(events).toEqual([
      "check after read 2 [0.5,0.45 #pick Pick]",
      "check after read 3 [0.5,0.45 #pick Pick]",
      "check after read 4 [0.5,0.45 #pick Pick]",
      "gesture-tap after read 4 at 0.5,0.45",
    ]);
  });

  it("asks once on a still screen", async () => {
    dropped = () => false;

    expect((await run(tapPick)).ok).toBe(true);

    expect(events).toEqual([
      "check after read 2 [0.5,0.45 #pick Pick]",
      "gesture-tap after read 2 at 0.5,0.45",
    ]);
  });

  it("taps after the settle window when the motion never ends", async () => {
    dropped = () => true;
    const start = Date.now();

    expect((await run(tapPick)).ok).toBe(true);

    expect(events.at(-1)).toBe(`gesture-tap after read ${reads} at 0.5,0.45`);
    const held = Date.now() - start;
    expect(held).toBeGreaterThanOrEqual(SETTLE_TIMEOUT_MS);
    // One settle window, not one per retry of the step's wait.
    expect(held).toBeLessThan(2 * SETTLE_TIMEOUT_MS);
  });

  it("sends a coordinate tap's point", async () => {
    dropped = (check) => check <= 1;

    expect((await run({ kind: "tap", x: 0.5, y: 0.95 })).ok).toBe(true);

    expect(events).toEqual([
      "check after read 2 [0.5,0.95]",
      "check after read 3 [0.5,0.95]",
      "gesture-tap after read 3 at 0.5,0.95",
    ]);
  });

  it("sends where a swipe puts the finger down", async () => {
    dropped = () => false;

    await run({ kind: "swipe", from: { x: 0.5, y: 0.95 }, to: { x: 0.5, y: 0.5 } });
    await run({ kind: "swipe", from: { x: 0.3, y: 0.9 }, to: { selector: { text: "End" } } });
    await run({ kind: "swipe", from: { selector: { text: "Pick" } }, to: { x: 0.5, y: 0.1 } });
    await run({ kind: "swipe", direction: "down" });
    await run({ kind: "swipe", by: { y: -0.3 } });

    // The settle after each swipe presses nothing, and neither does the
    // selector end where the finger lifts.
    expect(events.filter((e) => e.startsWith("check"))).toEqual([
      "check after read 2 [0.5,0.95]",
      "check after read 4 []",
      "check after read 6 [0.3,0.9]",
      "check after read 8 []",
      "check after read 10 [0.5,0.45 #pick Pick]",
      "check after read 12 []",
      "check after read 14 [0.5,0.2]",
      "check after read 16 []",
      "check after read 18 [0.5,0.5]",
      "check after read 20 []",
    ]);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeTreeData } from "../../src/tools/describe/contract";

// While UIKit presents or dismisses a controller it drops every touch, and the
// accessibility tree already reports the final frames, so the tree settles
// mid-transition. The settle asks the app whether a transition is in flight
// once the tree stops changing, and holds the gesture until it is not.
const events: string[] = [];
let reads = 0;
let inFlight: (check: number) => boolean;
let checks = 0;

vi.mock("../../src/tools/flows/flow-tree", () => ({
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => {
    reads += 1;
    return {
      tree: {
        role: "AXWindow",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXButton",
            label: "Pick",
            frame: { x: 0.2, y: 0.4, width: 0.6, height: 0.1 },
            children: [],
          },
        ],
      },
      source: "ax-service",
      foregroundApp: "com.example.app",
    };
  }),
}));

vi.mock("../../src/tools/flows/flow-ios-hit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-ios-hit")>()),
  iosTransitionInFlight: vi.fn(async (_registry: unknown, _device: unknown, app: unknown) => {
    checks += 1;
    const answer = inFlight(checks);
    events.push(`check ${String(app)} ${answer}`);
    return answer;
  }),
}));

import { SETTLE_TIMEOUT_MS } from "../../src/tools/flows/flow-actions";
import { createRunFlowTool } from "../../src/tools/flows/flow-run";
import { serializeFlow } from "../../src/tools/flows/flow-utils";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const DEVICE = "00000000-0000-0000-0000-0000000000ab"; // iOS UDID shape
let tmpDir: string;

function mockRegistry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string) => {
      if (id === "list-devices") return { devices: [] };
      if (id === "screenshot") return {};
      events.push(id);
      return { ok: true };
    }),
    getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  } as unknown as Registry;
}

async function runTap(): Promise<boolean> {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "tap.yaml"),
    serializeFlow({
      executionPrerequisite: "",
      steps: [{ kind: "tap", selector: { text: "Pick", loose: true } }],
    }),
    "utf8"
  );
  const r = await createRunFlowTool(mockRegistry()).execute(
    {},
    { name: "tap", project_root: tmpDir, device: DEVICE },
    undefined
  );
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r.ok;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-settle-transition-"));
  events.length = 0;
  reads = 0;
  checks = 0;
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe("settleTree waits out a view controller transition", () => {
  it("holds the tap until the app reports no transition in flight", async () => {
    inFlight = (check) => check <= 3;

    expect(await runTap()).toBe(true);

    expect(events).toEqual([
      "check com.example.app true",
      "check com.example.app true",
      "check com.example.app true",
      "check com.example.app false",
      "gesture-tap",
    ]);
  });

  it("asks once on a screen with no transition", async () => {
    inFlight = () => false;

    expect(await runTap()).toBe(true);

    expect(events).toEqual(["check com.example.app false", "gesture-tap"]);
    expect(reads).toBe(2);
  });

  it("taps after the settle window when the transition never ends", async () => {
    inFlight = () => true;
    const start = Date.now();

    expect(await runTap()).toBe(true);

    expect(events.at(-1)).toBe("gesture-tap");
    expect(Date.now() - start).toBeGreaterThanOrEqual(SETTLE_TIMEOUT_MS);
  });
});

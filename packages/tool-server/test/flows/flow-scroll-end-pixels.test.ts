import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

let currentTree: () => DescribeNode;
vi.mock("../../src/tools/flows/flow-tree", () => ({
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: currentTree(),
    source: "native-devtools",
  })),
}));

// The real comparePixels. Each capture is a 40x100 RGBA frame: rows 10-29
// (a header, y 0.1-0.3, outside the list) hold a banner that advances on each
// capture; rows 30-99 (the list) show the list's offset, which stops changing
// after LIST_END swipes.
const W = 40;
const H = 100;
const LIST_END = 3;
let captureCount = 0;
const captures: number[] = [];
vi.mock("../../src/tools/flows/flow-pixels", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/flows/flow-pixels")>();
  return {
    ...actual,
    capturePixelsWithin: vi.fn(async () => {
      captureCount++;
      captures.push(swipeCount);
      const data = Buffer.alloc(W * H * 4);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          const i = (y * W + x) * 4;
          const v =
            y >= 10 && y < 30
              ? (captureCount * 97) % 256 // the banner
              : y >= 30
                ? Math.min(listSwipes, LIST_END) * 60 // the list
                : 0;
          data[i] = v;
          data[i + 1] = v;
          data[i + 2] = v;
          data[i + 3] = 255;
        }
      }
      return { width: W, height: H, data };
    }),
    statusBarMaskFraction: vi.fn(async () => 0.06),
  };
});

import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow, type FlowStep } from "../../src/tools/flows/flow-utils";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const IOS = "00000000-0000-0000-0000-0000000000ab";
const FULL = { x: 0, y: 0, width: 1, height: 1 };
let tmpDir: string;
let swipeCount = 0;
// The swipes that moved the list: by default all of them.
let listSwipes = 0;
let movesList: (swipe: { fromX?: number; fromY?: number }) => boolean = () => true;

function n(partial: Partial<DescribeNode> & { frame: DescribeNode["frame"] }): DescribeNode {
  return { role: "AXOther", children: [], ...partial };
}

function registry(): Registry {
  return {
    invokeTool: vi.fn(async (id: string, args: { fromX?: number; fromY?: number }) => {
      if (id === "gesture-swipe" || id === "gesture-scroll") {
        swipeCount++;
        if (movesList(args)) listSwipes++;
      }
      return { ok: true };
    }),
    getTool: vi.fn((id: string) =>
      id === "gesture-swipe" || id === "gesture-scroll"
        ? { inputSchema: { properties: { udid: {} } } }
        : undefined
    ),
  } as unknown as Registry;
}

async function run(device: string, step: FlowStep): Promise<FlowRunResult["steps"][number]> {
  const dir = path.join(tmpDir, ".argent", "flows");
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(
    path.join(dir, "end.yaml"),
    serializeFlow({ executionPrerequisite: "", steps: [step] }),
    "utf8"
  );
  const r = await createRunFlowTool(registry()).execute(
    {},
    { name: "end", project_root: tmpDir, device }
  );
  if (!("steps" in r)) throw new Error(`expected a run result, got notice: ${r.notice}`);
  return r.steps[0]!;
}

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "flow-scroll-end-pixels-"));
  swipeCount = 0;
  listSwipes = 0;
  movesList = () => true;
  captureCount = 0;
  captures.length = 0;
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// An iOS list with labeled rows and no scroll bar value, so the screen judges
// its end, under a header with a banner that advances by itself.
const LIST = { x: 0, y: 0.3, width: 1, height: 0.6 };
function screen(lastRow?: string): () => DescribeNode {
  return () => {
    const off = Math.min(listSwipes, LIST_END);
    const rows: DescribeNode[] = [];
    for (let r = 0; r < 6; r++) {
      const y = 0.3 + r * 0.1;
      rows.push(
        n({
          role: "AXStaticText",
          label: `Row ${off * 6 + r}`,
          frame: { x: 0, y, width: 1, height: 0.1 },
        })
      );
    }
    if (lastRow && off === LIST_END) {
      // The last row at the list's end hangs past the list's bottom edge.
      rows.push(
        n({ role: "AXButton", label: lastRow, frame: { x: 0, y: 0.85, width: 1, height: 0.1 } })
      );
    }
    return n({
      role: "Screen",
      frame: FULL,
      children: [
        n({
          role: "AXImage",
          identifier: "banner",
          frame: { x: 0, y: 0.1, width: 1, height: 0.2 },
        }),
        n({ role: "AXScrollArea", scrollable: true, identifier: "list", frame: LIST }),
        ...rows,
      ],
    });
  };
}

describe("scroll-to's screen check, with a banner that advances outside the list", () => {
  const step = (text: string): FlowStep => ({
    kind: "scroll-to",
    target: { text },
    direction: "down",
    within: { identifier: "list" },
  });

  it("ends at the end of the list", async () => {
    currentTree = screen();
    const result = await run(IOS, step("Never There"));
    expect(result.reason).toContain("reached the end of the scroll without finding");
    expect(swipeCount).toBeLessThan(10);
  });

  it("accepts a last row that the end leaves past the list's edge", async () => {
    currentTree = screen("Footer");
    const result = await run(IOS, step("Footer"));
    expect(result.status).toBe("pass");
  });
});

describe("scroll-to's second start point, on content the screen judges", () => {
  it("keeps a start point the screen has not seen stop", async () => {
    // The list shows no text and no scroll offset, and moves only for swipes
    // that start at its center: the screen is all that says it moves.
    movesList = (s) => s.fromX === 0.5 && s.fromY === 0.5;
    currentTree = () =>
      n({
        role: "Screen",
        frame: FULL,
        children: [
          n({ role: "AXScrollArea", scrollable: true, frame: LIST }),
          ...(listSwipes >= 3
            ? [
                n({
                  role: "AXButton",
                  label: "Target",
                  frame: { x: 0, y: 0.5, width: 1, height: 0.1 },
                }),
              ]
            : []),
        ],
      });
    const result = await run(IOS, {
      kind: "scroll-to",
      target: { text: "Target" },
      direction: "down",
    });
    expect(result.status).toBe("pass");
    expect(swipeCount).toBe(3);
  });
});

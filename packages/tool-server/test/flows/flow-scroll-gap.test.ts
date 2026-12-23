import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Registry } from "@argent/registry";
import type { DescribeNode, DescribeTreeData } from "../../src/tools/describe/contract";

const ROW = 0.1;
const LIST = { x: 0, y: 0.1, width: 1, height: 0.9 };

// The list the fake device shows, and where it is scrolled to, in rows.
let rows: string[] = [];
let top = 0;
let rowHeight = ROW;
let onSwipe: (rowsMoved: number) => void;

function listTree(): DescribeNode {
  const shown = rows.flatMap((label, index): DescribeNode[] => {
    const y = LIST.y + (index - top) * rowHeight;
    if (!label || y >= 1 || y + rowHeight <= LIST.y) return [];
    return [
      { role: "AXButton", label, frame: { x: 0, y, width: 1, height: rowHeight }, children: [] },
    ];
  });
  return {
    role: "AXWindow",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: [{ role: "AXScrollArea", scrollable: true, frame: LIST, children: shown }],
  };
}

vi.mock("../../src/tools/flows/flow-tree", () => ({
  fetchFlowTree: vi.fn(async (): Promise<DescribeTreeData> => ({
    tree: listTree(),
    source: "ax-service",
  })),
}));

vi.mock("../../src/tools/flows/flow-pixels", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../src/tools/flows/flow-pixels")>()),
  capturePixelsWithin: vi.fn(async () => undefined),
}));

import { runDirective, type ActionEnv } from "../../src/tools/flows/flow-actions";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

useAutoAdvancingClock();

const swipes: number[] = [];
const seen = new Set<string>();

function scrollBy(rowsMoved: number): void {
  const last = Math.max(0, rows.length - LIST.height / rowHeight);
  top = Math.min(last, Math.max(0, top + rowsMoved));
}

const registry = {
  getTool: vi.fn(() => ({ inputSchema: { properties: { udid: {} } } })),
  invokeTool: vi.fn(async (id: string, args: Record<string, number>) => {
    if (id !== "gesture-swipe") return {};
    const moved = (args.fromY! - args.toY!) / rowHeight;
    swipes.push(moved);
    onSwipe(moved);
    return { swiped: true };
  }),
} as unknown as Registry;

function scrollTo(text: string) {
  const env: ActionEnv = {
    registry,
    device: {
      id: "00000000-0000-0000-0000-0000000000ab",
      platform: "ios",
      kind: "simulator",
    } as ActionEnv["device"],
    onResolve: ({ data }) => {
      for (const row of data.tree.children[0]!.children) seen.add(row.label!);
    },
  };
  return runDirective(env, { kind: "scroll-to", target: { text }, direction: "down" });
}

const back = () => swipes.filter((moved) => moved < 0);
const numbered = (count: number) => Array.from({ length: count }, (_, i) => `Row ${i + 1}.`);

describe("scroll-to when a swipe jumps past rows", () => {
  beforeEach(() => {
    rows = numbered(60);
    top = 0;
    rowHeight = ROW;
    swipes.length = 0;
    seen.clear();
    onSwipe = scrollBy;
  });

  /** The swipe with this number carries the list `extra` rows too far. */
  function flingOn(number: number, extra: number): void {
    onSwipe = (moved) => scrollBy(swipes.length === number ? moved + extra : moved);
  }

  it("goes back and finds a row the swipe jumped past", async () => {
    flingOn(3, 12);
    expect(await scrollTo("Row 20.")).toMatchObject({ ok: true });
    expect(back().length).toBeGreaterThan(0);
  });

  it("reads every row before it says that one is missing", async () => {
    flingOn(4, 30);
    const outcome = await scrollTo("Row 99.");
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toMatch(
      /^reached the end of the scroll without finding text="Row 99\."/
    );
    expect(outcome.reason).not.toContain("could not read");
    expect([...seen].sort()).toEqual([...rows].sort());
  });

  it("does not take a text that repeats in each row for the same place", async () => {
    rows = numbered(60).flatMap((row) => [row, "Add to cart"]);
    flingOn(3, 25);
    expect(await scrollTo("Row 20.")).toMatchObject({ ok: true });
  });

  it("sends no swipe back while consecutive reads overlap", async () => {
    await scrollTo("Row 99.");
    expect(back()).toEqual([]);
    expect(seen.size).toBe(rows.length);
  });

  it("goes back once on a list that turns whole pages", async () => {
    rows = numbered(90);
    onSwipe = (moved) => scrollBy(Math.sign(moved) * 9);
    expect(await scrollTo("Row 88.")).toMatchObject({ ok: true });
    expect(back()).toHaveLength(1);
  });

  it("does not go back when rows are taller than the screen", async () => {
    rows = numbered(12);
    rowHeight = 1.4;
    await scrollTo("Row 99.");
    expect(back()).toEqual([]);
  });

  it("does not go back through rows with no labels", async () => {
    rows = numbered(60).map((row, i) => (i > 5 && i < 40 ? "" : row));
    await scrollTo("Row 99.");
    expect(back()).toEqual([]);
  });

  it("does not go back when all rows say the same", async () => {
    rows = numbered(40).map(() => "Loading");
    await scrollTo("Row 99.");
    expect(back()).toEqual([]);
  });

  it("stops going back after 10 swipes and says that it skipped content", async () => {
    let page = 0;
    onSwipe = () => {
      page += 1;
      rows = numbered(9).map((row) => `${row} on page ${page}`);
    };
    const outcome = await scrollTo("Row 99.");
    expect(back()).toHaveLength(10);
    expect(outcome.ok).toBe(false);
    expect(outcome.reason).toContain(
      "a swipe carried the list past content that scroll-to could not read"
    );
  });
});

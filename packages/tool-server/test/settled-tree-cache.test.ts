import { describe, it, expect, beforeEach } from "vitest";
import type { DescribeTreeData } from "../src/tools/describe/contract";
import {
  SETTLED_TREE_TTL_MS,
  consumeSettledTree,
  currentMutationToken,
  invalidateSettledTree,
  recordSettledTree,
  resetSettledTreeCache,
  shouldInvalidateSettledTree,
} from "../src/utils/settled-tree-cache";

function sampleTree(overrides: Partial<DescribeTreeData> = {}): DescribeTreeData {
  return {
    source: "ax-service",
    tree: {
      role: "AXGroup",
      frame: { x: 0, y: 0, width: 1, height: 1 },
      children: [
        {
          role: "AXButton",
          label: "Done",
          frame: { x: 0.1, y: 0.2, width: 0.3, height: 0.1 },
          children: [],
        },
      ],
    },
    ...overrides,
  };
}

describe("settled-tree-cache", () => {
  beforeEach(() => {
    resetSettledTreeCache();
  });

  it("hands off a freshly settled tree once and clears it on read", () => {
    const data = sampleTree();
    const token = currentMutationToken("sim-1");
    recordSettledTree("sim-1", data, token, 1000);

    expect(consumeSettledTree("sim-1", 1200)).toBe(data);
    expect(consumeSettledTree("sim-1", 1201)).toBeUndefined();
  });

  it("expires entries older than SETTLED_TREE_TTL_MS", () => {
    const token = currentMutationToken("sim-1");
    recordSettledTree("sim-1", sampleTree(), token, 1000);

    expect(consumeSettledTree("sim-1", 1000 + SETTLED_TREE_TTL_MS + 1)).toBeUndefined();
  });

  it("never caches empty, stale, or partial trees", () => {
    const token = currentMutationToken("sim-1");

    recordSettledTree(
      "sim-1",
      sampleTree({
        tree: { role: "AXGroup", frame: { x: 0, y: 0, width: 1, height: 1 }, children: [] },
      }),
      token,
      1000
    );
    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();

    recordSettledTree("sim-1", sampleTree({ stale: true }), token, 1000);
    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();

    recordSettledTree("sim-1", sampleTree({ partial: true }), token, 1000);
    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();
  });

  it("drops cached entries on mutation and rejects an in-flight read from before the mutation", () => {
    const tokenBeforeTap = currentMutationToken("sim-1");
    // A mutation starts on sim-1 while an earlier await-screen-idle read is still in flight.
    invalidateSettledTree("sim-1");
    recordSettledTree("sim-1", sampleTree(), tokenBeforeTap, 1000);

    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();

    // A fresh read after the mutation succeeds, and another device's mutation does not disturb it.
    const tokenAfterTap = currentMutationToken("sim-1");
    const fresh = sampleTree();
    recordSettledTree("sim-1", fresh, tokenAfterTap, 1000);
    invalidateSettledTree("sim-2");

    expect(consumeSettledTree("sim-1", 1100)).toBe(fresh);
  });

  it("invalidates every device when a global mutation occurs", () => {
    const token = currentMutationToken("sim-1");
    recordSettledTree("sim-1", sampleTree(), token, 1000);
    invalidateSettledTree();

    expect(consumeSettledTree("sim-1", 1000)).toBeUndefined();
  });

  it("only exempts explicitly non-mutating screen tools from invalidation", () => {
    expect(shouldInvalidateSettledTree("describe")).toBe(false);
    expect(shouldInvalidateSettledTree("await-screen-idle")).toBe(false);
    expect(shouldInvalidateSettledTree("screenshot")).toBe(false);
    expect(shouldInvalidateSettledTree("screenshot-diff")).toBe(false);
    expect(shouldInvalidateSettledTree("list-devices")).toBe(false);
    expect(shouldInvalidateSettledTree("debugger-evaluate")).toBe(true);
    expect(shouldInvalidateSettledTree("await-ui-element")).toBe(true);
    expect(shouldInvalidateSettledTree("gesture-tap")).toBe(true);
    expect(shouldInvalidateSettledTree("keyboard")).toBe(true);
  });
});

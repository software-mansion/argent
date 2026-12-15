import { beforeEach, describe, expect, it } from "vitest";
import type { DescribeNode, DescribeTreeData } from "../src/tools/describe/contract";
import { layoutDescribeTree, layoutNodes } from "../src/tools/describe/format-tree";
import { toDescribeJson } from "../src/tools/describe/json-tree";
import { assignElementRefs, resetElementRefs } from "../src/utils/element-refs";

function json(data: DescribeTreeData) {
  const items = layoutDescribeTree(data.tree, { source: data.source });
  const refs = assignElementRefs("sim", layoutNodes(items));
  return toDescribeJson(data, items, refs);
}

function screen(...children: DescribeNode[]): DescribeNode {
  return { role: "AXGroup", frame: { x: 0, y: 0, width: 1, height: 1 }, children };
}

beforeEach(() => resetElementRefs());

describe("describe format json", () => {
  it("gives rects in screen units, refs, and hittable only to enabled on-screen controls", () => {
    const result = json({
      source: "ax-service",
      screen: { width: 400, height: 800 },
      tree: screen(
        {
          role: "AXStaticText",
          label: "Title",
          frame: { x: 0, y: 0.1, width: 0.5, height: 0.05 },
          children: [],
        },
        {
          role: "AXButton",
          label: "Save",
          frame: { x: 0.25, y: 0.5, width: 0.5, height: 0.1 },
          children: [],
        },
        {
          role: "AXButton",
          label: "Send",
          disabled: true,
          frame: { x: 0.25, y: 0.7, width: 0.5, height: 0.1 },
          children: [],
        }
      ),
    });
    expect(result.screen).toEqual({ width: 400, height: 800 });
    expect(result.normalized).toBeUndefined();
    expect(result.nodes).toEqual([
      {
        type: "AXStaticText",
        label: "Title",
        rect: { x: 0, y: 80, width: 200, height: 40 },
        hittable: false,
      },
      {
        ref: "e1",
        type: "AXButton",
        label: "Save",
        rect: { x: 100, y: 400, width: 200, height: 80 },
        hittable: true,
      },
      {
        ref: "e2",
        type: "AXButton",
        label: "Send",
        rect: { x: 100, y: 560, width: 200, height: 80 },
        hittable: false,
      },
    ]);
  });

  it("keeps [0,1] rects and says so when the source has no screen size", () => {
    const result = json({
      source: "macos-devtools",
      tree: {
        role: "AXWindow",
        frame: { x: 0, y: 0, width: 1, height: 1 },
        children: [
          {
            role: "AXButton",
            label: "OK",
            frame: { x: 0.5, y: 0.5, width: 0.1, height: 0.1 },
            children: [],
          },
        ],
      },
    });
    expect(result.normalized).toBe(true);
    expect(result.nodes[0]!.rect).toEqual({ x: 0.5, y: 0.5, width: 0.1, height: 0.1 });
  });
});

import { beforeEach, describe, expect, it } from "vitest";
import { FAILURE_CODES, getFailureSignal } from "@argent/registry";
import type { DescribeFrame, DescribeNode } from "../src/tools/describe/contract";
import {
  formatDescribeTree,
  layoutDescribeTree,
  layoutNodes,
} from "../src/tools/describe/format-tree";
import { assignElementRefs, locateElementRef, resetElementRefs } from "../src/utils/element-refs";

const DEVICE = "sim-1";

function frame(y: number, x = 0.1): DescribeFrame {
  return { x, y, width: 0.3, height: 0.05 };
}

function node(role: string, label: string, f: DescribeFrame): DescribeNode {
  return { role, label, frame: f, children: [] };
}

function screen(...children: DescribeNode[]): DescribeNode {
  return { role: "AXGroup", frame: { x: 0, y: 0, width: 1, height: 1 }, children };
}

function describeText(root: DescribeNode): string {
  const opts = { source: "ax-service" as const };
  const items = layoutDescribeTree(root, opts);
  const refs = assignElementRefs(DEVICE, layoutNodes(items));
  return formatDescribeTree(root, { ...opts, refs }, items);
}

function failureCode(fn: () => unknown): string | undefined {
  try {
    fn();
  } catch (err) {
    return getFailureSignal(err)?.error_code;
  }
  return undefined;
}

describe("element refs", () => {
  beforeEach(() => resetElementRefs());

  it("prefixes only the actionable lines, in reading order", () => {
    const text = describeText(
      screen(
        node("AXButton", "Done", frame(0.5)),
        node("AXStaticText", "Title", frame(0.1)),
        node("AXTextField", "Search", frame(0.2))
      )
    );
    expect(text).toContain('[e1] AXTextField "Search"');
    expect(text).toContain('[e2] AXButton "Done"');
    expect(text).toMatch(/^ {2}AXStaticText "Title"/m);
  });

  it("keeps the ref of an element a new describe finds again and never reuses a ref", () => {
    describeText(screen(node("AXButton", "A", frame(0.1)), node("AXButton", "B", frame(0.2))));
    const text = describeText(
      screen(node("AXButton", "B", frame(0.3)), node("AXButton", "C", frame(0.4)))
    );
    expect(text).toContain('[e2] AXButton "B"');
    expect(text).toContain('[e3] AXButton "C"');
    expect(failureCode(() => locateElementRef(DEVICE, "e1", []))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  it("finds a moved element at its new frame", () => {
    describeText(screen(node("AXButton", "General", frame(0.4))));
    const moved = node("AXButton", "General", frame(0.2));
    expect(locateElementRef(DEVICE, "e1", [moved])).toBe(moved);
  });

  it("reports an element that is gone as stale", () => {
    describeText(screen(node("AXButton", "General", frame(0.4))));
    const other = node("AXButton", "Privacy", frame(0.4));
    expect(failureCode(() => locateElementRef(DEVICE, "e1", [other]))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });

  it("tells look-alike elements apart by place, and refuses when they all moved", () => {
    describeText(
      screen(node("AXButton", "Delete", frame(0.2)), node("AXButton", "Delete", frame(0.4)))
    );
    const first = node("AXButton", "Delete", frame(0.2));
    const second = node("AXButton", "Delete", frame(0.4));
    expect(locateElementRef(DEVICE, "e2", [first, second])).toBe(second);

    const scrolled = [
      node("AXButton", "Delete", frame(0.6)),
      node("AXButton", "Delete", frame(0.8)),
    ];
    expect(failureCode(() => locateElementRef(DEVICE, "e2", scrolled))).toBe(
      FAILURE_CODES.ELEMENT_REF_AMBIGUOUS
    );
  });

  it("keeps each device's refs apart", () => {
    describeText(screen(node("AXButton", "A", frame(0.1))));
    expect(failureCode(() => locateElementRef("sim-2", "e1", []))).toBe(
      FAILURE_CODES.ELEMENT_REF_STALE
    );
  });
});

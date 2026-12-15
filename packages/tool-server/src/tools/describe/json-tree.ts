import type { DescribeFrame, DescribeNode, DescribeSource, DescribeTreeData } from "./contract";
import type { LayoutItem } from "./format-tree";

interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface DescribeJsonNode {
  ref?: string;
  type: string;
  label?: string;
  identifier?: string;
  value?: string;
  rect: Rect;
  hittable: boolean;
}

/**
 * `describe` with `format: "json"`: the elements the text prints, in its
 * order. Rects are in `screen` units (iOS points, Android pixels, Chromium CSS
 * pixels, HarmonyOS pixels) when the source knows the screen size; else they
 * are [0,1] fractions and `normalized` is set.
 */
export interface DescribeJsonResult {
  source: DescribeSource;
  screen?: { width: number; height: number };
  normalized?: true;
  nodes: DescribeJsonNode[];
  keyboard?: Rect;
  hint?: string;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

function toRect(f: DescribeFrame, screen: { width: number; height: number }): Rect {
  return {
    x: round(f.x * screen.width),
    y: round(f.y * screen.height),
    width: round(f.width * screen.width),
    height: round(f.height * screen.height),
  };
}

function centerOnScreen(f: DescribeFrame): boolean {
  const cx = f.x + f.width / 2;
  const cy = f.y + f.height / 2;
  return f.width > 0 && f.height > 0 && cx >= 0 && cx <= 1 && cy >= 0 && cy <= 1;
}

const UNIT = { width: 1, height: 1 };

export function toDescribeJson(
  data: DescribeTreeData,
  items: readonly LayoutItem[],
  refs: ReadonlyMap<DescribeNode, string> | undefined
): DescribeJsonResult {
  const scale = data.screen ?? UNIT;
  const nodes: DescribeJsonNode[] = [];
  let keyboard: Rect | undefined;
  for (const item of items) {
    if ("keyboard" in item) {
      keyboard = toRect(item.keyboard, scale);
      continue;
    }
    const n = item.node;
    const ref = refs?.get(n);
    nodes.push({
      ...(ref ? { ref } : {}),
      type: n.role,
      ...(n.label ? { label: n.label } : {}),
      ...(n.identifier ? { identifier: n.identifier } : {}),
      ...(n.value ? { value: n.value } : {}),
      rect: toRect(n.frame, scale),
      hittable: ref !== undefined && !n.disabled && centerOnScreen(n.frame),
    });
  }
  return {
    source: data.source,
    ...(data.screen ? { screen: data.screen } : { normalized: true as const }),
    nodes,
    ...(keyboard ? { keyboard } : {}),
    ...(data.hint ? { hint: data.hint } : {}),
  };
}

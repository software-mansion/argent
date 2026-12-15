import type { DescribeFrame, DescribeNode, DescribeSource } from "../tools/describe/contract";

type Point = { x: number; y: number };
import { frameContains } from "./ui-tree-match";

// Within one Android window, a view later in the tree draws over the earlier
// ones. Across windows the order says nothing, so only touch-taking views
// after the target's subtree count as covers.
const DRAW_ORDER_SOURCES: ReadonlySet<DescribeSource> = new Set([
  "uiautomator",
  "android-devtools",
]);

// A strip thinner than this is an edge that a finger can miss.
const MIN_STRIP = 0.01;

function preorder(root: DescribeNode): DescribeNode[] {
  return [root, ...root.children.flatMap(preorder)];
}

function takesTouches(n: DescribeNode): boolean {
  return Boolean(n.clickable || n.longClickable || n.checkable);
}

function overlaps(a: DescribeFrame, b: DescribeFrame): boolean {
  return a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
}

function center(f: DescribeFrame): Point {
  return { x: f.x + f.width / 2, y: f.y + f.height / 2 };
}

function onScreen(f: DescribeFrame): DescribeFrame {
  const x = Math.max(0, f.x);
  const y = Math.max(0, f.y);
  return {
    x,
    y,
    width: Math.min(1, f.x + f.width) - x,
    height: Math.min(1, f.y + f.height) - y,
  };
}

/** The parts of `target` left, right, above, and below `cover`. */
function stripsAround(target: DescribeFrame, cover: DescribeFrame): DescribeFrame[] {
  const right = target.x + target.width;
  const bottom = target.y + target.height;
  const strips = [
    { x: target.x, y: target.y, width: cover.x - target.x, height: target.height },
    {
      x: cover.x + cover.width,
      y: target.y,
      width: right - cover.x - cover.width,
      height: target.height,
    },
    { x: target.x, y: target.y, width: target.width, height: cover.y - target.y },
    {
      x: target.x,
      y: cover.y + cover.height,
      width: target.width,
      height: bottom - cover.y - cover.height,
    },
  ];
  return strips.filter((s) => s.width >= MIN_STRIP && s.height >= MIN_STRIP);
}

/** The views drawn over `node` on an Android screen. */
export function coversOf(
  root: DescribeNode,
  node: DescribeNode,
  source: DescribeSource
): DescribeNode[] {
  if (!DRAW_ORDER_SOURCES.has(source)) return [];
  const all = preorder(root);
  const at = all.indexOf(node);
  if (at < 0) return [];
  const after = all.slice(at + preorder(node).length);
  return after.filter((n) => takesTouches(n) && overlaps(n.frame, node.frame));
}

/**
 * A point of `frame` that no cover holds: its middle when free, else the
 * middle of the largest strip beside a cover. Undefined when covers hide it.
 */
export function uncoveredPoint(
  frame: DescribeFrame,
  covers: readonly DescribeNode[]
): Point | undefined {
  const visible = onScreen(frame);
  const free = (p: Point) => !covers.some((c) => frameContains(c.frame, p.x, p.y));
  const strips = covers
    .flatMap((c) => stripsAround(visible, c.frame))
    .sort((a, b) => b.width * b.height - a.width * a.height);
  return [visible, ...strips].map(center).find(free);
}

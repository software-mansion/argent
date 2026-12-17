import type { DeviceInfo, Registry } from "@argent/registry";
import { androidDevtoolsRef, type AndroidDevtoolsApi } from "../blueprints/android-devtools";
import type { DescribeFrame, DescribeNode } from "../tools/describe/contract";
import {
  labelOf,
  parseUiAutomatorBounds,
  parseUiAutomatorXml,
  type ParsedXmlNode,
} from "../tools/describe/platforms/android/uiautomator-parser";
import {
  buildStacking,
  tapCoverAt,
  type PixelRect,
  type Stacking,
  type TapCover,
} from "../tools/flows/flow-android-hit";
import { TYPE_INPUT_METHOD } from "../tools/ui-tree/android";
import { frameContains } from "./ui-tree-match";

type Point = { x: number; y: number };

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

const MOSTLY_FILLS = 0.8;

/**
 * The controls inside `node` that take a tap meant for it: a child is drawn
 * over its parent, so a card's "Cancel" button takes a tap at the card's
 * middle. A control that fills most of `node`, such as a button inside a
 * link, is what `node` shows, so it takes the tap as `node`.
 */
export function ownCovers(node: DescribeNode): DescribeNode[] {
  const area = node.frame.width * node.frame.height;
  return preorder(node)
    .slice(1)
    .filter(
      (n) =>
        takesTouches(n) &&
        overlaps(n.frame, node.frame) &&
        n.frame.width * n.frame.height < MOSTLY_FILLS * area
    );
}

/**
 * A point of `frame` that no cover holds: its middle when free, else the
 * middle of the largest strip beside a cover. Undefined when covers hide it.
 */
export function uncoveredPoint(
  frame: DescribeFrame,
  covers: readonly DescribeFrame[]
): Point | undefined {
  const visible = onScreen(frame);
  const free = (p: Point) => !covers.some((c) => frameContains(c, p.x, p.y));
  const strips = covers
    .flatMap((c) => stripsAround(visible, c))
    .sort((a, b) => b.width * b.height - a.width * a.height);
  return [visible, ...strips].map(center).find(free);
}

/** An Android screen's windows and views in the order they are drawn, as e2e steps read them. */
export interface AndroidStacking {
  stack: Stacking;
  views: ParsedXmlNode[];
  width: number;
  height: number;
}

/** The stacking of the screen now, or undefined when the devtools helper does not answer. */
export async function readAndroidStacking(
  registry: Registry,
  device: DeviceInfo
): Promise<AndroidStacking | undefined> {
  try {
    const ref = androidDevtoolsRef(device);
    const devtools = await registry.resolveService<AndroidDevtoolsApi>(ref.urn, ref.options);
    const [{ xml }, size] = await Promise.all([
      devtools.getHierarchy({ clearCache: true, hitData: true }),
      devtools.getScreenSize(),
    ]);
    return androidStackingOf(xml, size.width, size.height);
  } catch {
    return undefined;
  }
}

/** The stacking of a devtools helper dump read with `hitData`. */
function androidStackingOf(
  xml: string,
  width: number,
  height: number
): AndroidStacking | undefined {
  const root = parseUiAutomatorXml(xml);
  if (!root || width <= 0 || height <= 0) return undefined;
  const stack = buildStacking(root.children.filter((c) => c.tag === "node"));
  return { stack, views: stack.order, width, height };
}

function toFrame(r: PixelRect, width: number, height: number): DescribeFrame {
  return { x: r.x / width, y: r.y / height, width: r.w / width, height: r.h / height };
}

function nearlySame(a: DescribeFrame, b: DescribeFrame, width: number, height: number): boolean {
  const px = 1.5 / width;
  const py = 1.5 / height;
  return (
    Math.abs(a.x - b.x) <= px &&
    Math.abs(a.width - b.width) <= px &&
    Math.abs(a.y - b.y) <= py &&
    Math.abs(a.height - b.height) <= py
  );
}

/**
 * The view of the dump that `node` came from: the innermost one with its
 * bounds, and with its label when views of several windows share them.
 */
function viewOf(hit: AndroidStacking, node: DescribeNode): ParsedXmlNode | undefined {
  const same = hit.views.filter((view) => {
    const rect = parseUiAutomatorBounds(view.attrs.bounds ?? "");
    return (
      rect && nearlySame(toFrame(rect, hit.width, hit.height), node.frame, hit.width, hit.height)
    );
  });
  const windows = new Set(same.map((view) => hit.stack.places.get(view)?.win));
  if (windows.size <= 1) return same.at(-1);
  const named = same.filter((view) => labelOf(view.attrs) === node.label);
  return named.length === 1 ? named[0] : undefined;
}

function isKeyboardView(hit: AndroidStacking, view: ParsedXmlNode): boolean {
  const win = hit.stack.places.get(view)?.win;
  return Number(win?.root.attrs["window-type"]) === TYPE_INPUT_METHOD;
}

/**
 * A point of `node` that a tap reaches on an Android screen, as e2e steps
 * judge it: `point` when nothing else takes it, else the middle of the largest
 * strip beside the view that does and outside `own`, the controls inside
 * `node`. The cover when no such point is free.
 */
export function androidTapPoint(
  hit: AndroidStacking,
  node: DescribeNode,
  point: Point,
  own: readonly DescribeFrame[]
): { point: Point } | { cover: TapCover } {
  const view = viewOf(hit, node);
  if (!view) return { point };
  const coverAt = (p: Point) =>
    tapCoverAt(hit.stack, view, p.x * hit.width, p.y * hit.height, hit.width, hit.height);
  const cover = coverAt(point);
  if (!cover || ("keyboard" in cover && isKeyboardView(hit, view))) return { point };
  if ("keyboard" in cover || !cover.rect) return { cover };
  const strips = stripsAround(onScreen(node.frame), toFrame(cover.rect, hit.width, hit.height));
  const free = strips
    .sort((a, b) => b.width * b.height - a.width * a.height)
    .map(center)
    .find((p) => !own.some((c) => frameContains(c, p.x, p.y)) && !coverAt(p));
  return free ? { point: free } : { cover };
}

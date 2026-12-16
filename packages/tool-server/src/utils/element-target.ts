import { z } from "zod";
import { FAILURE_CODES } from "@argent/registry";
import type { DeviceInfo, Registry } from "@argent/registry";
import type { ChromiumCdpApi } from "../blueprints/chromium-cdp";
import {
  type DescribeFrame,
  type DescribeNode,
  type DescribeTreeData,
} from "../tools/describe/contract";
import {
  isKeyboardActionKey,
  isWideSwitchWithoutTapPoint,
  layoutDescribeTree,
  layoutNodes,
  type LayoutItem,
} from "../tools/describe/format-tree";
import { describeIos } from "../tools/describe/platforms/ios";
import { describeIosDevice } from "../tools/describe/platforms/ios-device";
import { describeAndroid } from "../tools/describe/platforms/android";
import { describeChromium } from "../tools/describe/platforms/chromium";
import { describeHarmony } from "../tools/describe/platforms/harmony";
import { describeMacos } from "../tools/describe/platforms/macos";
import { InvalidToolInputError } from "./capability";
import { harmonyConnectKey } from "./device-info";
import { isActionable, locateElementRef } from "./element-refs";
import { coversOf, uncoveredPoint } from "./uncovered-point";
import {
  allNodes,
  countedMatches,
  coverName,
  findAll,
  frameArea,
  frameContains,
  isVisible,
  selectorSchema,
  selectorToNode,
  type Selector,
} from "./ui-tree-match";

export const elementTargetFields = {
  ref: z
    .string()
    .regex(/^e\d+$/, "a ref is `e` and a number, as `describe` prints it")
    .optional()
    .describe("Element ref `eN` from the device's last `describe`."),
  selector: selectorSchema
    .optional()
    .describe("Element to act on: the only visible match (all given fields must match)."),
};

export interface ElementTarget {
  x?: number;
  y?: number;
  ref?: string;
  selector?: Selector;
}

export function targetLabel(target: ElementTarget): string {
  if (target.ref) return target.ref;
  if (target.selector) return JSON.stringify(target.selector);
  return `(${Math.round((target.x ?? 0) * 100)}%, ${Math.round((target.y ?? 0) * 100)}%)`;
}

function hasPoint(target: ElementTarget): boolean {
  return target.x !== undefined || target.y !== undefined;
}

export function hasElementTarget(target: ElementTarget): boolean {
  return target.ref !== undefined || target.selector !== undefined;
}

/** Refuses anything but exactly one of: x with y, `ref`, `selector`. */
export function assertOneTarget(toolId: string, target: ElementTarget): void {
  const given = [hasPoint(target), target.ref !== undefined, target.selector !== undefined];
  if (given.filter(Boolean).length !== 1) {
    throw new InvalidToolInputError(`${toolId} takes exactly one of: x and y, ref, or selector.`);
  }
  if (hasPoint(target) && (target.x === undefined || target.y === undefined)) {
    throw new InvalidToolInputError(`${toolId} needs both x and y.`);
  }
}

export function readDescribeTree(
  registry: Registry,
  device: DeviceInfo,
  services: Record<string, unknown>
): Promise<DescribeTreeData> {
  if (device.platform === "ios" || device.platform === "ios-remote") {
    return device.kind === "device"
      ? describeIosDevice(registry, device)
      : describeIos(registry, device, {});
  }
  if (device.platform === "android") return describeAndroid(registry, device.id);
  if (device.platform === "chromium") {
    return describeChromium(services.chromium as ChromiumCdpApi);
  }
  if (device.platform === "harmony") return describeHarmony(harmonyConnectKey(device.id));
  if (device.platform === "macos") return describeMacos(registry, device);
  throw new InvalidToolInputError(`${device.platform} takes no ref or selector.`);
}

function targetError(
  code:
    | "ELEMENT_SELECTOR_NO_MATCH"
    | "ELEMENT_SELECTOR_AMBIGUOUS"
    | "ELEMENT_SWITCH_NO_POINT"
    | "ELEMENT_UNDER_KEYBOARD"
    | "ELEMENT_COVERED",
  message: string
): InvalidToolInputError {
  return new InvalidToolInputError(message, {
    error_code: FAILURE_CODES[code],
    failure_stage: "element_target",
  });
}

// Focus alone makes an element actionable, and a web view root that holds
// focus carries the page's title.
function takesTap(n: DescribeNode): boolean {
  return isActionable({ ...n, focused: false });
}

function centerOf(n: DescribeNode): { x: number; y: number } {
  return { x: n.frame.x + n.frame.width / 2, y: n.frame.y + n.frame.height / 2 };
}

function centerIn(outer: DescribeNode, inner: DescribeNode): boolean {
  const { x, y } = centerOf(inner);
  return outer !== inner && frameContains(outer.frame, x, y);
}

// A card that holds buttons of its own is not the control its text names.
function holdsOtherControl(root: DescribeNode, holder: DescribeNode): boolean {
  return allNodes(root).some((n) => centerIn(holder, n) && takesTap(n) && isVisible(n));
}

// A physical iPhone reads a SwiftUI Toggle as a row holding its label and an
// unlabeled switch with the row's value; only the switch toggles.
function switchInside(row: DescribeNode): DescribeNode | undefined {
  if (row.value !== "0" && row.value !== "1") return undefined;
  return row.children.find((c) => !c.label && c.value === row.value && takesTap(c));
}

// A control the text names: one with the same label, a switch row, whose label
// toggles nothing, or one with no other control inside it.
function namesHolder(root: DescribeNode, holder: DescribeNode, inner: DescribeNode): boolean {
  return (
    holder.label === inner.label ||
    isWideSwitchWithoutTapPoint(holder) ||
    switchInside(holder) !== undefined ||
    !holdsOtherControl(root, holder)
  );
}

// A match that takes no action can be text inside a control the selector also
// matches, such as a switch row's label or a button's icon; the control is the
// one meant.
function actionableHolder(
  root: DescribeNode,
  selector: Selector,
  inner: DescribeNode
): DescribeNode | undefined {
  return findAll(root, selector)
    .filter((n) => centerIn(n, inner) && takesTap(n) && isVisible(n))
    .filter((n) => namesHolder(root, n, inner))
    .sort((a, b) => frameArea(a.frame) - frameArea(b.frame))[0];
}

function controlOf(root: DescribeNode, selector: Selector, n: DescribeNode): DescribeNode {
  return isActionable(n) ? n : (actionableHolder(root, selector, n) ?? n);
}

// A control's text often shows again in a title or a label beside it; the
// control is the one meant.
function findBySelector(root: DescribeNode, selector: Selector): DescribeNode {
  const named = JSON.stringify(selector);
  const pick = selectorToNode(root, selector);
  if (!pick) {
    throw targetError(
      "ELEMENT_SELECTOR_NO_MATCH",
      `No visible element matches the selector ${named}.`
    );
  }
  const matches = [
    ...new Set(countedMatches(root, selector, pick).map((n) => controlOf(root, selector, n))),
  ];
  const actionable = matches.filter(isActionable);
  const candidates = actionable.length > 0 ? actionable : matches;
  if (candidates.length > 1) {
    throw targetError(
      "ELEMENT_SELECTOR_AMBIGUOUS",
      `${candidates.length} visible elements match the selector ${named}. Narrow it, or call describe and use a ref.`
    );
  }
  return candidates[0]!;
}

function keyboardFrame(items: readonly LayoutItem[]): DescribeFrame | undefined {
  for (const item of items) if ("keyboard" in item) return item.keyboard;
  return undefined;
}

function assertAboveKeyboard(
  node: DescribeNode,
  point: TapPoint,
  items: readonly LayoutItem[],
  target: ElementTarget
): void {
  const keyboard = keyboardFrame(items);
  if (!keyboard || isKeyboardActionKey(node) || !frameContains(keyboard, point.x, point.y)) return;
  throw targetError(
    "ELEMENT_UNDER_KEYBOARD",
    `The software keyboard covers ${targetLabel(target)}. Dismiss the keyboard or scroll the element into view first.`
  );
}

type TapPoint = { x: number; y: number };

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

function tapPointOf(node: DescribeNode, data: DescribeTreeData, target: ElementTarget): TapPoint {
  if (node.tapPoint) return { x: clamp01(node.tapPoint.x), y: clamp01(node.tapPoint.y) };
  const covers = coversOf(data.tree, node, data.source);
  const point = uncoveredPoint(node.frame, covers);
  if (!point) {
    throw targetError(
      "ELEMENT_COVERED",
      `${coverName(covers[0]!)} covers ${targetLabel(target)}. Scroll it into view or close what covers it first.`
    );
  }
  return { x: clamp01(point.x), y: clamp01(point.y) };
}

function findTarget(
  deviceId: string,
  data: DescribeTreeData,
  target: ElementTarget
): { node: DescribeNode; point: TapPoint } {
  const items = layoutDescribeTree(data.tree, { source: data.source });
  const found = target.ref
    ? locateElementRef(deviceId, target.ref, layoutNodes(items), data.source)
    : findBySelector(data.tree, target.selector!);
  const node = switchInside(found) ?? found;
  const point = tapPointOf(node, data, target);
  assertAboveKeyboard(node, point, items, target);
  return { node, point };
}

// The middle of a wide switch row can be its label, which toggles nothing. An
// Android row that takes the click itself toggles wherever it is tapped.
function assertTapPointToggles(node: DescribeNode, target: ElementTarget): void {
  if (node.clickable || !isWideSwitchWithoutTapPoint(node)) return;
  throw targetError(
    "ELEMENT_SWITCH_NO_POINT",
    `${targetLabel(target)} is a switch row with no known point on its switch. Tap the switch with x and y inside the row's bounds from describe.`
  );
}

export async function readTarget(
  registry: Registry,
  device: DeviceInfo,
  services: Record<string, unknown>,
  target: ElementTarget
): Promise<{ node: DescribeNode; point: TapPoint; data: DescribeTreeData }> {
  const data = await readDescribeTree(registry, device, services);
  return { ...findTarget(device.id, data, target), data };
}

/**
 * The normalized point to act on: x and y as given, or where a fresh read
 * shows the element of `ref` or `selector`: its tap point, else a point of it
 * nothing drawn over it holds.
 */
export async function resolveTargetPoint(
  registry: Registry,
  device: DeviceInfo,
  services: Record<string, unknown>,
  target: ElementTarget
): Promise<TapPoint> {
  if (!hasElementTarget(target)) return { x: target.x!, y: target.y! };
  const { node, point } = await readTarget(registry, device, services, target);
  assertTapPointToggles(node, target);
  return point;
}

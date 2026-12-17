import { z } from "zod";
import { FAILURE_CODES } from "@argent/registry";
import type { DeviceInfo, Registry } from "@argent/registry";
import type { ChromiumCdpApi } from "../blueprints/chromium-cdp";
import {
  type DescribeFrame,
  type DescribeNode,
  type DescribeSource,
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
import { isActionable, isTextInput, locateElementRef } from "./element-refs";
import {
  androidTapPoint,
  ownCovers,
  readAndroidStacking,
  uncoveredPoint,
  type AndroidStacking,
} from "./uncovered-point";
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
    .describe(
      "Element to act on: the only visible match (all given fields must match). `text` matches part of the label or value, ignoring case ('submit' matches 'Not submitted'); for an exact match pass a ref or `identifier`."
    ),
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
      ? describeIosDevice(registry, device, { markKeyboard: true })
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

// A web page names a field by its tag.
function holdsText(n: DescribeNode): boolean {
  return isTextInput(n) || (/^(input|textarea)$/i.test(n.role) && !n.checkable && !n.adjustable);
}

function markTypedValues(root: DescribeNode, isTyped: (n: DescribeNode) => boolean): void {
  for (const n of allNodes(root)) {
    if (holdsText(n) && n.value !== undefined && !n.password) n.typedValue = isTyped(n);
  }
}

function showsWhole(n: DescribeNode, text: string): boolean {
  const wanted = text.trim().toLowerCase();
  return [n.label, n.value].some((shown) => shown?.trim().toLowerCase() === wanted);
}

interface PickOptions {
  source: DescribeSource;
  /** Whether a field's text names it first, as for `fill`. */
  byFieldValue: boolean;
}

// An iOS field with no text shows its placeholder as its value.
const PLACEHOLDER_AS_VALUE: ReadonlySet<DescribeSource> = new Set([
  "ax-service",
  "xcuitest-runner",
]);

// An iOS field without focus whose shown text, maybe its placeholder, is the
// selector's text.
function placeholderNamed(
  root: DescribeNode,
  selector: Selector,
  text: string
): DescribeNode | undefined {
  return findAll(root, selector, true).find(
    (n) =>
      n.typedValue && !n.focused && isVisible(n) && showsWhole({ ...n, label: undefined }, text)
  );
}

// After typing "Paris", `{ text: Paris }` means a result that shows it, so the
// text a field holds names it only when nothing else matches. On iOS a field
// without focus can show its placeholder, so it keeps that name when it
// matches the selector whole and the other match does not.
function pickBySelector(
  root: DescribeNode,
  selector: Selector,
  { source, byFieldValue }: PickOptions
): DescribeNode | undefined {
  if (byFieldValue) return pickWithFieldValues(root, selector);
  markTypedValues(root, () => true);
  const pick = selectorToNode(root, selector);
  if (!pick) return pickWithFieldValues(root, selector);
  const text = selector.text;
  if (text === undefined || !PLACEHOLDER_AS_VALUE.has(source) || showsWhole(pick, text)) {
    return pick;
  }
  const placeholder = placeholderNamed(root, selector, text);
  if (!placeholder) return pick;
  markTypedValues(root, (n) => n.focused === true);
  return placeholder;
}

function pickWithFieldValues(root: DescribeNode, selector: Selector): DescribeNode | undefined {
  markTypedValues(root, () => false);
  return selectorToNode(root, selector);
}

function controlsOf(root: DescribeNode, selector: Selector, nodes: DescribeNode[]) {
  return [...new Set(nodes.map((n) => controlOf(root, selector, n)))].filter(isActionable);
}

// A control's label can say more after its name, such as a tab button
// "Search, tab, 2 of 3".
function isNamedFirst(n: DescribeNode, text: string | undefined): boolean {
  return text !== undefined && (n.label ?? "").toLowerCase().startsWith(`${text.toLowerCase()},`);
}

// A control's text often shows again in a title or a label beside it; the
// control is the one meant, also when its label says more, such as a tab
// button "Search, tab, 2 of 3" beside the heading "Search".
function findBySelector(
  root: DescribeNode,
  selector: Selector,
  options: PickOptions
): DescribeNode {
  const named = JSON.stringify(selector);
  const pick = pickBySelector(root, selector, options);
  if (!pick) {
    throw targetError(
      "ELEMENT_SELECTOR_NO_MATCH",
      `No visible element matches the selector ${named}.`
    );
  }
  const counted = countedMatches(root, selector, pick);
  const exactControls = controlsOf(root, selector, counted);
  const others = findAll(root, selector).filter((n) => isVisible(n) && !centerIn(n, pick));
  const namedFirst = controlsOf(root, selector, others).filter((n) =>
    isNamedFirst(n, selector.text)
  );
  const controls = exactControls.length > 0 ? exactControls : namedFirst;
  const candidates = controls.length > 0 ? controls : [...new Set(counted)];
  if (candidates.length > 1) {
    throw targetError(
      "ELEMENT_SELECTOR_AMBIGUOUS",
      `${candidates.length} visible elements match the selector ${named}. Narrow it, or call describe and use a ref.`
    );
  }
  return candidates[0]!;
}

const DIGITS = "0123456789";

function isKeyRole(n: DescribeNode): boolean {
  return ["AXButton", "AXGroup", "AXKey", "Key"].includes(n.role);
}

function unionOf(frames: readonly DescribeFrame[]): DescribeFrame {
  const x = Math.min(...frames.map((f) => f.x));
  const y = Math.min(...frames.map((f) => f.y));
  const right = Math.max(...frames.map((f) => f.x + f.width));
  const bottom = Math.max(...frames.map((f) => f.y + f.height));
  return { x, y, width: right - x, height: bottom - y };
}

// An app's own PIN pad draws buttons, while the system pad's delete key is a
// key group when it carries no identifier.
function isDeleteKey(n: DescribeNode): boolean {
  if (n.identifier) return n.identifier.toLowerCase() === "delete";
  return n.role !== "AXButton" && n.label?.toLowerCase() === "delete";
}

/**
 * The keys of an iOS number or phone pad, which draws no letter rows, so
 * describe keeps its keys: one per digit, each with the digit first in its
 * label, and the system's delete key, across most of the screen's width.
 */
function numberPadKeys(nodes: readonly DescribeNode[]): DescribeNode[] {
  const lower = nodes.filter((n) => isKeyRole(n) && n.frame.y >= 0.5);
  const digits = new Map<string, DescribeNode>();
  for (const n of lower) {
    const digit = n.label?.trim()[0];
    if (digit && DIGITS.includes(digit) && !n.identifier && !digits.has(digit)) {
      digits.set(digit, n);
    }
  }
  const remove = lower.find((n) => isDeleteKey(n));
  if (digits.size < DIGITS.length || !remove) return [];
  const keys = [...digits.values(), remove];
  return unionOf(keys.map((k) => k.frame)).width >= 0.6 ? keys : [];
}

interface Keyboard {
  /** Where the keyboard takes touches. */
  area: DescribeFrame;
  /** The keys a tap by ref or selector may press. */
  keys: DescribeNode[];
}

function isLetterKey(n: DescribeNode, keyboard: DescribeFrame): boolean {
  const { x, y } = centerOf(n);
  return isKeyRole(n) && !n.identifier && n.label?.length === 1 && frameContains(keyboard, x, y);
}

// An app button can carry a key's identifier, such as `continue`; a key is as
// tall as the keyboard's letter keys.
function isKeyLike(n: DescribeNode, letter: DescribeNode): boolean {
  return Math.abs(n.frame.height - letter.frame.height) <= 0.15 * letter.frame.height;
}

const KEYBOARD_MARGIN = 0.015;

function bandFrom(top: number): DescribeFrame {
  return { x: 0, y: top, width: 1, height: 1 - top };
}

// A physical iPhone read marks every element of the keyboard's window. Its
// full-width parts, such as the prediction bar, give the top: a key's popup
// can rise far above the keys.
function markedKeyboard(keys: readonly DescribeNode[]): Keyboard | undefined {
  if (keys.length === 0) return undefined;
  const wide = keys.filter((k) => k.frame.width >= 0.9);
  const tops = (wide.length > 0 ? wide : keys).map((k) => k.frame.y);
  return { area: bandFrom(Math.min(...tops)), keys: [...keys] };
}

// Selectors rank an app element before a marked key, as e2e steps do, so
// targets are found in a copy of the tree without the marks.
function withoutKeyboardMarks(root: DescribeNode): { tree: DescribeNode; keys: DescribeNode[] } {
  const keys: DescribeNode[] = [];
  const copy = (node: DescribeNode): DescribeNode => {
    const { keyboard, ...rest } = node;
    const unmarked = { ...rest, children: node.children.map(copy) };
    if (keyboard) keys.push(unmarked);
    return unmarked;
  };
  return { tree: copy(root), keys };
}

function isSlotOf(bar: DescribeNode, n: DescribeNode): boolean {
  return (
    n !== bar &&
    n.role === "AXButton" &&
    Math.abs(n.frame.y - bar.frame.y) < 0.005 &&
    Math.abs(n.frame.height - bar.frame.height) < 0.005
  );
}

// The bar of typing predictions right above the keys, split across its width
// into slots that each insert a word.
function predictionBar(nodes: readonly DescribeNode[], keys: DescribeFrame): DescribeNode[] {
  for (const bar of nodes) {
    const gap = keys.y - (bar.frame.y + bar.frame.height);
    if (bar.frame.width < 0.95 || gap < 0 || gap > KEYBOARD_MARGIN) continue;
    const slots = nodes.filter((n) => isSlotOf(bar, n));
    const slotsWidth = slots.reduce((sum, n) => sum + n.frame.width, 0);
    if (slots.length >= 2 && Math.abs(slotsWidth - bar.frame.width) <= 0.02) {
      return [bar, ...slots];
    }
  }
  return [];
}

// The keyboard takes touches across the screen's width, from a margin above
// its keys, or its prediction bar, down to the bottom, where it shows the
// globe and dictation keys.
function summaryKeyboard(nodes: readonly DescribeNode[], frame: DescribeFrame): Keyboard {
  const letter = nodes.find((n) => isLetterKey(n, frame));
  const actionKeys = letter
    ? nodes.filter((n) => isKeyboardActionKey(n) && n.frame.width <= 0.6 && isKeyLike(n, letter))
    : [];
  const bar = predictionBar(nodes, frame);
  const top = Math.min(frame.y - KEYBOARD_MARGIN, ...bar.map((n) => n.frame.y));
  return { area: bandFrom(top), keys: [...actionKeys, ...bar] };
}

function keyboardOf(
  root: DescribeNode,
  items: readonly LayoutItem[],
  markedKeys: readonly DescribeNode[]
): Keyboard | undefined {
  const nodes = allNodes(root);
  const summary = items.find((item) => "keyboard" in item);
  if (summary && "keyboard" in summary) return summaryKeyboard(nodes, summary.keyboard);
  const marked = markedKeyboard(markedKeys);
  if (marked) return marked;
  const pad = numberPadKeys(layoutNodes(items));
  return pad.length > 0 ? { area: unionOf(pad.map((k) => k.frame)), keys: pad } : undefined;
}

function keyboardCover(
  root: DescribeNode,
  node: DescribeNode,
  items: readonly LayoutItem[],
  markedKeys: readonly DescribeNode[]
): DescribeFrame | undefined {
  const keyboard = keyboardOf(root, items, markedKeys);
  if (!keyboard || keyboard.keys.includes(node)) return undefined;
  return keyboard.area;
}

type TapPoint = { x: number; y: number };

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

function keyboardError(target: ElementTarget): InvalidToolInputError {
  return targetError(
    "ELEMENT_UNDER_KEYBOARD",
    `The software keyboard covers ${targetLabel(target)}. Dismiss the keyboard or scroll the element into view first.`
  );
}

function coveredError(cover: string, target: ElementTarget): InvalidToolInputError {
  return targetError(
    "ELEMENT_COVERED",
    `${cover} covers ${targetLabel(target)}. Scroll it into view or close what covers it first.`
  );
}

const IOS_READS: ReadonlySet<DescribeSource> = new Set(["ax-service", "xcuitest-runner"]);

// Rows of a list touch, and rounding can make them overlap by a hair.
const MIN_OVERLAP = 0.01;

function overlapsClearly(a: DescribeFrame, b: DescribeFrame): boolean {
  const width = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const height = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return width > MIN_OVERLAP && height > MIN_OVERLAP;
}

// The floating search bar of iOS 26 and 27 takes taps around its field: in
// iOS 27 Settings, up to about 1.2 times the field's height above it.
function touchArea(f: DescribeFrame): DescribeFrame {
  const m = 1.3 * Math.min(f.width, f.height);
  return { x: f.x - m, y: f.y - m, width: f.width + 2 * m, height: f.height + 2 * m };
}

// From half its field's height above the field down, the bar takes every tap.
function barBelow(f: DescribeFrame): DescribeFrame {
  const top = f.y - f.height / 2;
  return { x: 0, y: top, width: 1, height: 1 - top };
}

function parentsOf(root: DescribeNode): Map<DescribeNode, DescribeNode> {
  const parents = new Map<DescribeNode, DescribeNode>();
  for (const n of [root, ...allNodes(root)]) {
    for (const child of n.children) parents.set(child, n);
  }
  return parents;
}

function inScrollView(parents: Map<DescribeNode, DescribeNode>, n: DescribeNode): boolean {
  for (let p = parents.get(n); p; p = parents.get(p)) {
    if (p.scrollable) return true;
  }
  return false;
}

// An iOS read has no drawing order. A text field in the lower half of the
// screen, outside any scroll view and listed after content it overlaps, floats
// over that content, as the search bar of iOS 27 Settings does.
function iosFloatingFieldsOver(root: DescribeNode, node: DescribeNode): DescribeNode[] {
  const nodes = allNodes(root);
  const at = nodes.indexOf(node);
  const parents = parentsOf(root);
  const isContent = (m: DescribeNode) => m.scrollable === true || takesTap(m);
  const floats = (n: DescribeNode, before: number) =>
    !inScrollView(parents, n) &&
    nodes.some((m, i) => i < before && isContent(m) && overlapsClearly(m.frame, n.frame));
  return nodes.filter(
    (n, i) =>
      i > at &&
      isTextInput(n) &&
      centerOf(n).y > 0.5 &&
      overlapsClearly(touchArea(n.frame), node.frame) &&
      floats(n, i)
  );
}

function tapPointOf(
  node: DescribeNode,
  target: ElementTarget,
  fields: readonly DescribeNode[],
  keyboard: DescribeFrame | undefined
): TapPoint {
  const keyboardCovers = keyboard ? [keyboard] : [];
  if (node.tapPoint) {
    const { x, y } = node.tapPoint;
    const field = fields.find((f) => frameContains(touchArea(f.frame), x, y));
    if (field) throw coveredError(coverName(field), target);
    if (keyboard && frameContains(keyboard, x, y)) throw keyboardError(target);
    return { x: clamp01(x), y: clamp01(y) };
  }
  const own = ownCovers(node);
  const fixed = [...own.map((c) => c.frame), ...keyboardCovers];
  const point =
    uncoveredPoint(node.frame, [...fields.map((f) => touchArea(f.frame)), ...fixed]) ??
    uncoveredPoint(node.frame, [...fields.map((f) => barBelow(f.frame)), ...fixed]);
  if (point) return { x: clamp01(point.x), y: clamp01(point.y) };
  if (keyboard && !uncoveredPoint(node.frame, keyboardCovers)) throw keyboardError(target);
  throw coveredError(coverName([...fields, ...own][0]!), target);
}

function findTarget(
  deviceId: string,
  data: DescribeTreeData,
  target: ElementTarget,
  byFieldValue = false
): { node: DescribeNode; point: TapPoint; data: DescribeTreeData } {
  const { tree, keys: markedKeys } = withoutKeyboardMarks(data.tree);
  const items = layoutDescribeTree(tree, { source: data.source });
  const found = target.ref
    ? locateElementRef(deviceId, target.ref, layoutNodes(items), data.source)
    : findBySelector(tree, target.selector!, {
        source: data.source,
        byFieldValue,
      });
  const node = switchInside(found) ?? found;
  const fields = IOS_READS.has(data.source) ? iosFloatingFieldsOver(tree, node) : [];
  const point = tapPointOf(node, target, fields, keyboardCover(tree, node, items, markedKeys));
  return { node, point, data: { ...data, tree } };
}

const ANDROID_VIEW_SOURCES: ReadonlySet<DescribeSource> = new Set([
  "uiautomator",
  "android-devtools",
]);

// What takes the tap on Android, as e2e steps judge it: windows, the order
// views are drawn in, and the keyboard.
function androidPoint(
  hit: AndroidStacking,
  node: DescribeNode,
  point: TapPoint,
  target: ElementTarget
): TapPoint {
  if (node.tapPoint) return point;
  const own = ownCovers(node).map((c) => c.frame);
  const reached = androidTapPoint(hit, node, point, own);
  if ("point" in reached) return { x: clamp01(reached.point.x), y: clamp01(reached.point.y) };
  if ("keyboard" in reached.cover) throw keyboardError(target);
  throw coveredError(reached.cover.name, target);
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
  target: ElementTarget,
  byFieldValue = false
): Promise<{ node: DescribeNode; point: TapPoint; data: DescribeTreeData }> {
  const { node, point, data } = findTarget(
    device.id,
    await readDescribeTree(registry, device, services),
    target,
    byFieldValue
  );
  if (!ANDROID_VIEW_SOURCES.has(data.source)) return { node, point, data };
  const hit = await readAndroidStacking(registry, device);
  return { node, point: hit ? androidPoint(hit, node, point, target) : point, data };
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

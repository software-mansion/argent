import { z } from "zod";
import { FAILURE_CODES, FailureError, type DeviceInfo, type Registry } from "@argent/registry";
import { chromiumCdpRef, type ChromiumCdpApi } from "../blueprints/chromium-cdp";
import { InvalidToolInputError } from "./capability";
import { ensureDeps } from "./check-deps";
import { harmonyConnectKey } from "./device-info";
import { isTvOsSimulator } from "./ios-devices";
import { isRemoteTvOsSimulator } from "./sim-remote";
import { isAndroidTv } from "./adb";
import { sleepOrAbort } from "./timing";
import { redactTypedSecrets } from "./typed-secrets";
import {
  equalsCI,
  findAll,
  frameWithin,
  frontmost,
  identifierMatches,
  includesCI,
  isVisible,
  selectorFieldsSchema,
  type Selector,
} from "./ui-tree-match";
import type {
  DescribeFrame,
  DescribeNode,
  DescribeSource,
  DescribeTreeData,
} from "../tools/describe/contract";
import {
  ADJUSTABLE_ROLE_RE,
  STRUCTURAL_CONTAINER_ROLES,
  SWITCH_ROLE_RE,
  findCollapsedSoftwareKeyboardNodes,
  isKeyboardActionNode,
} from "../tools/describe/format-tree";
import { describeIos, iosRequires } from "../tools/describe/platforms/ios";
import { describeIosDevice } from "../tools/describe/platforms/ios-device";
import { describeAndroid, androidRequires } from "../tools/describe/platforms/android";
import { describeChromium } from "../tools/describe/platforms/chromium";
import { describeHarmony, harmonyRequires } from "../tools/describe/platforms/harmony";
import { describeMacosForJudging } from "../tools/flows/flow-macos-tree";

/**
 * Semantic element target for `gesture-tap` and `keyboard`. Reuses the same
 * matching fields as `await-ui-element` plus an optional 0-based `index` to
 * disambiguate multiple distinct controls.
 */
export const targetSchema = selectorFieldsSchema
  .extend({
    index: z
      .number()
      .int()
      .min(0)
      .optional()
      .describe(
        "0-based index from the ambiguity candidate list when multiple distinct elements match (omit to stop on ambiguity)."
      ),
  })
  .strict()
  .refine((s) => Boolean(s.text || s.identifier || s.role), {
    message: "target needs at least one of text, identifier, or role",
  });

export type TargetSelector = z.infer<typeof targetSchema>;

export interface ResolvedTarget {
  x: number;
  y: number;
  role: string;
  label?: string;
  identifier?: string;
}

type TargetResolutionMode = "tap" | "editable";

export interface ResolveTargetTreeOptions {
  /** `"editable"` restricts candidates to editable input fields (used by `keyboard`). */
  mode?: TargetResolutionMode;
  /** Device id used to redact any previously typed secrets from candidate quotes. */
  deviceId?: string;
  /** Tree source (used to interpret multi-window Z-order on Android). */
  source?: DescribeSource;
}

const DEFAULT_RESOLVE_TIMEOUT_MS = 1200;
const RESOLVE_POLL_MS = 150;
const POST_APPEAR_SETTLE_MS = 150;
const MAX_CANDIDATES_SHOWN = 6;

const EDITABLE_ROLES = new Set([
  "axtextfield",
  "axsecuretextfield",
  "axsearchfield",
  "axtextarea",
  "axcombobox",
  "edittext",
  "textbox",
  "searchbox",
  "combobox",
  "input",
  "textarea",
  "textinput",
  "textfield",
]);

const INTERACTIVE_ROLES = new Set([
  ...EDITABLE_ROLES,
  "axbutton",
  "axlink",
  "axswitch",
  "axadjustable",
  "axslider",
  "axcheckbox",
  "axradiobutton",
  "axmenuitem",
  "button",
  "a",
  "link",
  "select",
  "switch",
  "toggle",
  "checkbox",
  "radio",
  "radiobutton",
  "tab",
  "menuitem",
  "option",
  "imagebutton",
]);

const DISABLED_PROPAGATING_ROLES = new Set([...INTERACTIVE_ROLES, "treeitem", "row"]);

const MODAL_OVERLAY_ROLES = new Set(["dialog", "alertdialog", "axsheet", "axpopover"]);

const BACKDROP_MARKER_RE = /\b(?:backdrop|overlay|scrim|modal|dimmer|mask)\b/i;

const ANDROID_SOURCES = new Set<DescribeSource>([
  "uiautomator",
  "android-devtools",
  "uiautomator+cdp",
  "android-devtools+cdp",
]);

const ANDROID_IME_ID_RE =
  /^(?:com\.google\.android\.inputmethod\.|com\.android\.inputmethod\.|com\.samsung\.android\.honeyboard|com\.sec\.android\.inputmethod|com\.touchtype\.swiftkey|com\.microsoft\.swiftkey|[^:]*\.(?:inputmethod|keyboard)(?:\.[^:]*)?):id\//i;

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function frameArea(f: DescribeFrame): number {
  return Math.max(0, f.width) * Math.max(0, f.height);
}

function isSwitchStateNode(node: DescribeNode): boolean {
  return (
    (node.value === "0" || node.value === "1") &&
    (node.role === "AXButton" ||
      node.role === "AXAdjustable" ||
      SWITCH_ROLE_RE.test(node.role) ||
      Boolean(node.checkable || node.checked))
  );
}

function exactFieldCount(
  node: DescribeNode,
  selector: Selector,
  mode: TargetResolutionMode
): number {
  let count = 0;
  if (selector.text !== undefined) {
    // In tap mode, an editable field's typed value (e.g., "Alpha" typed into a
    // labeled search box) should not outrank a button's label, and a switch's
    // boolean state ("0"/"1") is never display text. When an editable field has
    // no label of its own (e.g., an empty iOS UITextField whose placeholder is
    // reported only in `value`, even when auto-focused), `value` still counts.
    const countValue =
      !isSwitchStateNode(node) && !(mode === "tap" && isEditableNode(node) && Boolean(node.label));
    if (
      equalsCI(node.label, selector.text) ||
      (countValue && equalsCI(node.value, selector.text))
    ) {
      count++;
    }
  }
  if (
    selector.identifier !== undefined &&
    identifierMatches(node.identifier, selector.identifier)
  ) {
    count++;
  }
  if (selector.role !== undefined && equalsCI(node.role, selector.role)) {
    count++;
  }
  return count;
}

function nodeTapPoint(node: DescribeNode): { x: number; y: number } {
  if (node.tapPoint) {
    return { x: round3(clamp01(node.tapPoint.x)), y: round3(clamp01(node.tapPoint.y)) };
  }
  const x1 = clamp01(node.frame.x);
  const y1 = clamp01(node.frame.y);
  const x2 = clamp01(node.frame.x + node.frame.width);
  const y2 = clamp01(node.frame.y + node.frame.height);
  return { x: round3((x1 + x2) / 2), y: round3((y1 + y2) / 2) };
}

function isEditableNode(node: DescribeNode): boolean {
  if (node.editable === false) return false;
  if (node.editable === true || node.password) return true;
  if (node.adjustable) return false;
  const role = node.role.toLowerCase();
  if (!EDITABLE_ROLES.has(role)) return false;
  // Exclude HTML checkbox/radio `<input>` nodes that carry checkable/checked state.
  if (role === "input" && (node.checkable || node.checked !== undefined)) return false;
  return true;
}

function isInteractiveNode(node: DescribeNode): boolean {
  return Boolean(node.clickable) || INTERACTIVE_ROLES.has(node.role.toLowerCase());
}

/** Returns the reason tapping the center of `node` is unreliable without explicit coordinates. */
function explicitBoundsReasonForTap(
  node: DescribeNode
): "wide-switch" | "bounds-control" | undefined {
  if (node.tapPoint) return undefined;
  // Physical-iPhone XCTest maps Switch/Toggle to `AXAdjustable` with value "0"/"1":
  // compact switch-sized controls (~51-63pt wide, up to ~0.20 on 320pt narrow
  // screens and ~0.083 height in landscape) toggle on center tap; wider rows
  // need trailing-edge coordinates, while steppers/pickers keep explicit bounds.
  if (node.role === "AXAdjustable" && (node.value === "0" || node.value === "1")) {
    if (node.frame.width >= 0.35) return "wide-switch";
    if (node.frame.width <= 0.21 && node.frame.height <= 0.1) return undefined;
    return "bounds-control";
  }
  if (
    node.scrollable ||
    node.adjustable ||
    ADJUSTABLE_ROLE_RE.test(node.role) ||
    node.role === "AXAdjustable" ||
    STRUCTURAL_CONTAINER_ROLES.has(node.role)
  ) {
    return "bounds-control";
  }
  // Wide switch/toggle rows without a resolved `tapPoint` (center misses the switch).
  // Deliberately excludes generic `checkable` rows (e.g. Android AlertDialog
  // `CheckedTextView` / radio rows and Chromium checkboxes) whose center selects them.
  if (
    node.frame.width >= 0.35 &&
    (SWITCH_ROLE_RE.test(node.role) ||
      (node.role === "AXButton" && (node.value === "0" || node.value === "1")))
  ) {
    return "wide-switch";
  }
  return undefined;
}

/** Prefer tapPoint (iOS stock switch), then interactive control, then smaller frame. */
function compareClusterRep(a: DescribeNode, b: DescribeNode): number {
  if (Boolean(a.tapPoint) !== Boolean(b.tapPoint)) return a.tapPoint ? -1 : 1;
  if (isInteractiveNode(a) !== isInteractiveNode(b)) return isInteractiveNode(a) ? -1 : 1;
  return frameArea(a.frame) - frameArea(b.frame);
}

function formatTargetSummary(target: TargetSelector): string {
  const parts: string[] = [];
  if (target.text !== undefined) parts.push(`text=${JSON.stringify(target.text)}`);
  if (target.identifier !== undefined)
    parts.push(`identifier=${JSON.stringify(target.identifier)}`);
  if (target.role !== undefined) parts.push(`role=${JSON.stringify(target.role)}`);
  if (target.index !== undefined) parts.push(`index=${target.index}`);
  return `{ ${parts.join(", ")} }`;
}

function safeQuote(value: string | undefined, deviceId: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  return deviceId ? redactTypedSecrets(deviceId, value) : value;
}

function formatCandidate(index: number, node: DescribeNode, deviceId: string | undefined): string {
  const pt = nodeTapPoint(node);
  const bits = [node.role];
  const label = safeQuote(node.label, deviceId);
  const value = node.password ? undefined : safeQuote(node.value, deviceId);
  const id = safeQuote(node.identifier, deviceId);
  if (label) bits.push(JSON.stringify(label));
  if (value && value !== label) bits.push(`value=${JSON.stringify(value)}`);
  if (id) bits.push(`id=${JSON.stringify(id)}`);
  return `  [${index}] ${bits.join(" ")} @(${pt.x},${pt.y})`;
}

function formatNodeBrief(node: DescribeNode, deviceId: string | undefined): string {
  const bits = [node.role];
  const label = safeQuote(node.label, deviceId);
  const id = safeQuote(node.identifier, deviceId);
  if (label) bits.push(JSON.stringify(label));
  if (id) bits.push(`id=${JSON.stringify(id)}`);
  return bits.join(" ");
}

function toResolvedTarget(node: DescribeNode, deviceId: string | undefined): ResolvedTarget {
  const pt = nodeTapPoint(node);
  const label = safeQuote(node.label, deviceId);
  const identifier = safeQuote(node.identifier, deviceId);
  return {
    x: pt.x,
    y: pt.y,
    role: node.role,
    ...(label !== undefined ? { label } : {}),
    ...(identifier !== undefined ? { identifier } : {}),
  };
}

function formatBounds(f: DescribeFrame): string {
  return `(${round3(f.x)},${round3(f.y)},${round3(f.width)},${round3(f.height)})`;
}

function pointInFrame(pt: { x: number; y: number }, f: DescribeFrame): boolean {
  return pt.x >= f.x && pt.x <= f.x + f.width && pt.y >= f.y && pt.y <= f.y + f.height;
}

function addSubtree(node: DescribeNode, out: Set<DescribeNode>): void {
  const stack: DescribeNode[] = [node];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    out.add(cur);
    for (const child of cur.children) stack.push(child);
  }
}

interface KeyboardOverlayInfo {
  excluded: Set<DescribeNode>;
  /** Real UIKit software keyboard action keys (Search/Return/Done) inside the keyboard window. */
  actionKeys: Set<DescribeNode>;
  bandTop: number | undefined;
}

/**
 * Identifies system keyboard / IME / iOS "Typing Predictions" nodes to exclude
 * from target matching, along with the top `y` edge of the visible software
 * keyboard band so controls hidden underneath it are refused.
 */
function collectKeyboardOverlayInfo(root: DescribeNode): KeyboardOverlayInfo {
  const excluded = new Set<DescribeNode>();
  const actionKeys = new Set<DescribeNode>();
  let bandTop: number | undefined;

  const iosKeyboard = findCollapsedSoftwareKeyboardNodes(root.children);
  if (iosKeyboard) {
    let firstIosKeyIdx = Infinity;
    for (let i = 0; i < root.children.length; i++) {
      const node = root.children[i]!;
      if (iosKeyboard.collapsed.has(node)) {
        excluded.add(node);
        if (i < firstIosKeyIdx) firstIosKeyIdx = i;
      }
    }
    bandTop = iosKeyboard.minY - 0.015;
    for (let i = 0; i < root.children.length; i++) {
      const child = root.children[i]!;
      if (i < firstIosKeyIdx || child.frame.y < bandTop) continue;
      if (child.identifier?.trim().toLowerCase() === "delete") {
        // Exclude UIKit's backspace key so `{ text: "Delete" }` never collides with it.
        excluded.add(child);
      } else if (
        isKeyboardActionNode(child) &&
        child.frame.height <= 0.14 &&
        child.frame.width <= 0.6
      ) {
        actionKeys.add(child);
      }
    }
  }

  let imeBandMinY = Infinity;
  let imeMinX = Infinity;
  let imeMaxX = -Infinity;
  let imeVisibleCount = 0;
  let hasWideImePanel = false;

  const walk = (node: DescribeNode): void => {
    if (node.identifier && ANDROID_IME_ID_RE.test(node.identifier)) {
      addSubtree(node, excluded);
      const stack: DescribeNode[] = [node];
      while (stack.length > 0) {
        const cur = stack.pop()!;
        const f = cur.frame;
        if (isVisible(cur) && f.y >= 0.35 && f.height <= 0.65 && f.y + f.height <= 1.05) {
          imeVisibleCount++;
          if (f.y < imeBandMinY) imeBandMinY = f.y;
          if (f.x < imeMinX) imeMinX = f.x;
          if (f.x + f.width > imeMaxX) imeMaxX = f.x + f.width;
          if (f.width >= 0.6 && f.height >= 0.15) hasWideImePanel = true;
        }
        for (const child of cur.children) stack.push(child);
      }
      return;
    }

    if (node.label?.trim().toLowerCase() === "typing predictions") {
      addSubtree(node, excluded);
      if (node.frame.y >= 0.35 && node.frame.height <= 0.15) {
        const predTop = node.frame.y - 0.005;
        bandTop = bandTop === undefined ? predTop : Math.min(bandTop, predTop);
      }
      // On flat iOS trees, suggestion chips are siblings sitting in the predictions bar.
      if (node.children.length === 0 && isVisible(node)) {
        for (const sib of root.children) {
          if (sib === node || !isVisible(sib) || isEditableNode(sib)) continue;
          const insidePred = frameWithin(sib.frame, node.frame);
          const inPredBand =
            node.frame.height <= 0.12 &&
            sib.frame.y >= node.frame.y - 0.01 &&
            sib.frame.y + sib.frame.height <= node.frame.y + node.frame.height + 0.015 &&
            sib.frame.width <= 0.55;
          if (
            (sib.frame.width <= 0.55 || sib.role === "AXStaticText") &&
            (insidePred || inPredBand)
          ) {
            excluded.add(sib);
          }
        }
      }
      return;
    }

    for (const child of node.children) walk(child);
  };

  for (const child of root.children) walk(child);

  if (
    imeBandMinY < Infinity &&
    imeMaxX - imeMinX >= 0.5 &&
    (imeVisibleCount >= 2 || hasWideImePanel)
  ) {
    const androidBandTop = imeBandMinY - 0.005;
    bandTop = bandTop === undefined ? androidBandTop : Math.min(bandTop, androidBandTop);
  }

  return { excluded, actionKeys, bandTop };
}

interface TreeOrderIndex {
  nodes: DescribeNode[];
  order: Map<DescribeNode, number>;
  parent: Map<DescribeNode, DescribeNode>;
  topWindowIndex: Map<DescribeNode, number>;
  isFlat: boolean;
}

function buildTreeOrderIndex(root: DescribeNode): TreeOrderIndex {
  const nodes: DescribeNode[] = [];
  const order = new Map<DescribeNode, number>();
  const parent = new Map<DescribeNode, DescribeNode>();
  const topWindowIndex = new Map<DescribeNode, number>();

  const walk = (node: DescribeNode, p: DescribeNode, winIdx: number): void => {
    order.set(node, nodes.length);
    nodes.push(node);
    parent.set(node, p);
    topWindowIndex.set(node, winIdx);
    for (const child of node.children) {
      walk(child, node, winIdx);
    }
  };

  for (let i = 0; i < root.children.length; i++) {
    walk(root.children[i]!, root, i);
  }
  const isFlat = root.children.every((child) => child.children.length === 0);
  return { nodes, order, parent, topWindowIndex, isFlat };
}

function isDirectModalBackdrop(node: DescribeNode): boolean {
  if (node.children.length !== 1) return false;
  const child = node.children[0]!;
  if (!isVisible(child) || !MODAL_OVERLAY_ROLES.has(child.role.toLowerCase())) return false;
  // Require a large backdrop container wrapping a non-toast dialog (avoid
  // flagging a full-screen portal wrapper around a small bottom cookie banner).
  return frameArea(node.frame) > 0.5 && (child.frame.y < 0.7 || child.frame.height >= 0.25);
}

/**
 * Returns the first visible foreground node that covers `chosen`'s tap point
 * `pt`, excluding ancestors, descendants, exact duplicates, keyboard/IME nodes,
 * and passive inner labels.
 *
 * On Android (`uiautomator` / `android-devtools`), separate top-level windows
 * are emitted topmost-first (lower `topWindowIndex` is in front), while views
 * inside the same window follow normal draw order (later pre-order is in front).
 */
function findCoveringNode(
  tree: TreeOrderIndex,
  chosen: DescribeNode,
  pt: { x: number; y: number },
  excludedNodes: ReadonlySet<DescribeNode>,
  source: DescribeSource | undefined
): DescribeNode | undefined {
  const ancestors = new Set<DescribeNode>();
  let cur = tree.parent.get(chosen);
  while (cur) {
    ancestors.add(cur);
    cur = tree.parent.get(cur);
  }
  const descendants = new Set<DescribeNode>();
  addSubtree(chosen, descendants);

  const chosenOrder = tree.order.get(chosen) ?? -1;
  const chosenLayer = chosen.layer ?? 0;
  const chosenWin = tree.topWindowIndex.get(chosen) ?? 0;
  const androidTopmostFirst = source !== undefined && ANDROID_SOURCES.has(source);

  for (const other of tree.nodes) {
    if (
      other === chosen ||
      !isVisible(other) ||
      excludedNodes.has(other) ||
      ancestors.has(other) ||
      descendants.has(other) ||
      sameControlDuplicates(chosen, other)
    ) {
      continue;
    }

    const layerDelta = (other.layer ?? 0) - chosenLayer;
    if (layerDelta < 0) continue;
    if (layerDelta === 0) {
      const otherWin = tree.topWindowIndex.get(other) ?? 0;
      if (androidTopmostFirst && otherWin !== chosenWin) {
        if (otherWin > chosenWin) continue;
      } else if ((tree.order.get(other) ?? -1) <= chosenOrder) {
        continue;
      }
    }

    if (!pointInFrame(pt, other.frame)) continue;

    if (MODAL_OVERLAY_ROLES.has(other.role.toLowerCase()) || isDirectModalBackdrop(other)) {
      return other;
    }

    // A passive label/icon strictly inside `chosen` is part of the control itself.
    if (frameWithin(other.frame, chosen.frame) && !isInteractiveNode(other)) continue;
    if (other.scrollable) continue;

    // In flat trees, a wrapper containing `chosen` with `chosen`'s own label (or
    // an unlabeled non-interactive group) is `chosen`'s own parent row.
    if (tree.isFlat && frameWithin(chosen.frame, other.frame)) {
      if (!isInteractiveNode(other) && !other.label && !other.identifier) continue;
      if (
        !isInteractiveNode(chosen) &&
        chosen.label &&
        other.label?.toLowerCase().includes(chosen.label.toLowerCase())
      ) {
        continue;
      }
    }

    if (isInteractiveNode(other)) return other;
    if (tree.isFlat) {
      if (other.label || other.identifier) return other;
    } else if (
      (other.identifier && BACKDROP_MARKER_RE.test(other.identifier)) ||
      (other.label && BACKDROP_MARKER_RE.test(other.label))
    ) {
      return other;
    }
  }

  return undefined;
}

function isActivatingInsideLabel(node: DescribeNode): boolean {
  const role = node.role.toLowerCase();
  // An `<a>` without `href` is not clickable on Chromium and still forwards
  // clicks to its enclosing `<label>`.
  if (role === "a") return Boolean(node.clickable);
  return Boolean(node.clickable) || INTERACTIVE_ROLES.has(role);
}

function isEffectivelyDisabled(
  node: DescribeNode,
  parentMap: ReadonlyMap<DescribeNode, DescribeNode>
): boolean {
  if (node.disabled) return true;
  let passedInteractive = isActivatingInsideLabel(node);
  let cur = parentMap.get(node);
  while (cur) {
    // Only inherit `disabled` from enclosing interactive controls (such as
    // `<button disabled><span>Continue</span></button>`, `<div role="link" aria-disabled="true">`,
    // or a disabled clickable custom element `<my-button disabled><span>Save</span></my-button>`),
    // never from structural/window/layout containers (`AXWindow` on a locked Mac,
    // Android `ViewGroup`/`RadioGroup`/`RecyclerView`, or `<fieldset disabled>` around links).
    // For `<label [disabled]>`, inherit only onto non-interactive text descendants;
    // interactive controls (`<a href>`, `<button>`, `<input>`) inside the label
    // activate themselves directly and stay enabled.
    if (cur.disabled) {
      const curRole = cur.role.toLowerCase();
      if (curRole === "label") {
        if (!passedInteractive) return true;
      } else if (
        DISABLED_PROPAGATING_ROLES.has(curRole) ||
        (curRole.includes("-") && Boolean(cur.clickable))
      ) {
        return true;
      }
    }
    if (isActivatingInsideLabel(cur)) passedInteractive = true;
    cur = parentMap.get(cur);
  }
  return false;
}

/** Shared tree-level effective-disabled check used by both live resolution and e2e recording. */
export function isNodeEffectivelyDisabled(root: DescribeNode, node: DescribeNode): boolean {
  const parentMap = new Map<DescribeNode, DescribeNode>();
  const stack: DescribeNode[] = [root];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    for (const child of cur.children) {
      parentMap.set(child, cur);
      stack.push(child);
    }
  }
  return isEffectivelyDisabled(node, parentMap);
}

function sameControlDuplicates(a: DescribeNode, b: DescribeNode): boolean {
  return (
    a.role === b.role &&
    (a.label ?? "") === (b.label ?? "") &&
    (a.identifier ?? "") === (b.identifier ?? "") &&
    (frameWithin(a.frame, b.frame) || frameWithin(b.frame, a.frame))
  );
}

export class TargetNotFoundError extends FailureError {
  constructor(message: string) {
    super(message, {
      error_code: FAILURE_CODES.TARGET_ELEMENT_NOT_FOUND,
      failure_stage: "target_resolution",
      failure_area: "tool_server",
      error_kind: "not_found",
    });
    this.name = "TargetNotFoundError";
  }
}

export class TargetAmbiguousError extends FailureError {
  constructor(message: string) {
    super(message, {
      error_code: FAILURE_CODES.TARGET_ELEMENT_AMBIGUOUS,
      failure_stage: "target_resolution",
      failure_area: "tool_server",
      error_kind: "validation",
    });
    this.name = "TargetAmbiguousError";
  }
}

/**
 * Resolves a semantic `target` against a single `DescribeNode` tree.
 *
 * - Excludes system software keyboard, Android IME, and iOS "Typing Predictions"
 *   nodes so keyboard UI never collides with app controls.
 * - In `"editable"` mode (`keyboard`), restricts matches to editable input
 *   fields so a static label never steals focus from a text field.
 * - Ranks exact field matches ahead of substring hits (then interactive controls
 *   within the exact tier), drops outer containers enclosing a more specific
 *   match, and refuses matches covered by the software keyboard or a later
 *   foreground element.
 * - Fails fast with a redacted candidate list on ambiguity unless `target.index`
 *   selects one explicitly.
 */
export function resolveTargetInTree(
  root: DescribeNode,
  target: TargetSelector,
  options: ResolveTargetTreeOptions = {}
): ResolvedTarget {
  const mode = options.mode ?? "tap";
  const deviceId = options.deviceId;
  const selector: Selector = {
    ...(target.text !== undefined ? { text: target.text } : {}),
    ...(target.identifier !== undefined ? { identifier: target.identifier } : {}),
    ...(target.role !== undefined ? { role: target.role } : {}),
  };

  const keyboardInfo = collectKeyboardOverlayInfo(root);
  const treeOrder = buildTreeOrderIndex(root);
  const rawVisible = frontmost(findAll(root, selector).filter(isVisible)).filter((node) => {
    if (keyboardInfo.excluded.has(node)) return false;
    // Never match a switch's boolean state value ("0"/"1") as visible text
    // (e.g., `target: { text: "0" }` must not toggle an unrelated UISwitch).
    if (
      selector.text !== undefined &&
      isSwitchStateNode(node) &&
      !includesCI(node.label, selector.text)
    ) {
      return false;
    }
    return true;
  });

  const modeFiltered = mode === "editable" ? rawVisible.filter(isEditableNode) : rawVisible;
  if (modeFiltered.length === 0) {
    if (mode === "editable" && rawVisible.length > 0) {
      throw new TargetNotFoundError(
        `No editable input field matched target ${formatTargetSummary(target)} (only non-editable element(s) matched). Pass a selector for the input field itself, or tap it with \`gesture-tap\` first.`
      );
    }
    throw new TargetNotFoundError(
      `No visible element matched target ${formatTargetSummary(target)}. Call \`describe\` to inspect the current screen.`
    );
  }

  // Prefer enabled elements (propagating `disabled` from enclosing controls such
  // as `<button disabled><span>Continue</span></button>`); refuse if all are disabled.
  const enabled = modeFiltered.filter((n) => !isEffectivelyDisabled(n, treeOrder.parent));
  if (enabled.length === 0) {
    throw new TargetNotFoundError(
      `Target ${formatTargetSummary(target)} matched only disabled element(s). Call \`describe\` to inspect the current screen.`
    );
  }

  // In tap mode, when a text selector matches BOTH a non-editable control (e.g.
  // a search result row "Alpha Settings") AND a labeled or already-focused
  // editable input purely via its `value` ("Alpha"), prefer the non-editable
  // control(s). Only apply when a non-editable match exists so an auto-focused
  // empty iOS `AXTextField` (`value="Email" [focused]`) still beats another
  // field (`"Confirm email"`).
  let rankBase = enabled;
  if (mode === "tap" && selector.text !== undefined && enabled.some((n) => !isEditableNode(n))) {
    const nonValueOnlyEditable = enabled.filter(
      (n) =>
        !(
          isEditableNode(n) &&
          (Boolean(n.label) || Boolean(n.focused)) &&
          !includesCI(n.label, selector.text!)
        )
    );
    if (nonValueOnlyEditable.length > 0) {
      rankBase = nonValueOnlyEditable;
    }
  }

  // Rank exact field matches FIRST so an exact static-text tappable (e.g., an RN
  // Pressable without a role) beats a substring-matching button ("Delete" over
  // "Delete account"). Within the exact tier, prefer interactive controls.
  let maxExact = -1;
  const scored = rankBase.map((node) => {
    const exact = exactFieldCount(node, selector, mode);
    if (exact > maxExact) maxExact = exact;
    return { node, exact };
  });
  const topTier = scored.filter((s) => s.exact === maxExact).map((s) => s.node);
  const interactiveTop = topTier.filter(isInteractiveNode);
  const pool = interactiveTop.length > 0 ? interactiveTop : topTier;

  // Drop outer containers that strictly contain another distinct match.
  const specific = pool.filter(
    (candidate) =>
      !pool.some(
        (other) =>
          other !== candidate &&
          !sameControlDuplicates(candidate, other) &&
          frameWithin(other.frame, candidate.frame) &&
          !frameWithin(candidate.frame, other.frame)
      )
  );

  // Collapse only exact same-control duplicates (preferring tapPoint / smaller frame).
  const ordered = specific.slice().sort((a, b) => frameArea(a.frame) - frameArea(b.frame));

  interface Cluster {
    members: DescribeNode[];
    rep: DescribeNode;
  }
  const clusters: Cluster[] = [];
  for (const node of ordered) {
    const existing = clusters.find((c) => c.members.every((m) => sameControlDuplicates(node, m)));
    if (existing) {
      existing.members.push(node);
      if (compareClusterRep(node, existing.rep) < 0) existing.rep = node;
    } else {
      clusters.push({ members: [node], rep: node });
    }
  }

  // Strict, transitive reading-order sort by top-left frame (matching `describe`).
  clusters.sort((a, b) => a.rep.frame.y - b.rep.frame.y || a.rep.frame.x - b.rep.frame.x);

  const unoccluded: Cluster[] = [];
  let keyboardOccluded: { rep: DescribeNode; pt: { x: number; y: number } } | undefined;
  let nodeOccluded:
    { rep: DescribeNode; pt: { x: number; y: number }; cover: DescribeNode } | undefined;

  for (const cluster of clusters) {
    const pt = nodeTapPoint(cluster.rep);
    if (
      keyboardInfo.bandTop !== undefined &&
      pt.y >= keyboardInfo.bandTop &&
      (mode === "editable" || !keyboardInfo.actionKeys.has(cluster.rep))
    ) {
      keyboardOccluded ??= { rep: cluster.rep, pt };
      continue;
    }
    const cover = findCoveringNode(
      treeOrder,
      cluster.rep,
      pt,
      keyboardInfo.excluded,
      options.source
    );
    if (cover) {
      nodeOccluded ??= { rep: cluster.rep, pt, cover };
      continue;
    }
    unoccluded.push(cluster);
  }

  if (unoccluded.length === 0) {
    if (keyboardOccluded && keyboardInfo.bandTop !== undefined) {
      throw new InvalidToolInputError(
        `Target ${formatTargetSummary(target)} at @(${keyboardOccluded.pt.x},${keyboardOccluded.pt.y}) is covered by the on-screen software keyboard (y>=${round3(keyboardInfo.bandTop)}). Dismiss the keyboard or scroll the target into view first.`,
        { failure_stage: "target_occluded_by_keyboard" }
      );
    }
    if (nodeOccluded) {
      throw new InvalidToolInputError(
        `Target ${formatTargetSummary(target)} at @(${nodeOccluded.pt.x},${nodeOccluded.pt.y}) is covered by ${formatNodeBrief(nodeOccluded.cover, deviceId)}. Dismiss the covering overlay or scroll before targeting it.`,
        { failure_stage: "target_occluded" }
      );
    }
  }

  let chosen: DescribeNode;
  if (target.index !== undefined) {
    const entry = unoccluded[target.index];
    if (!entry) {
      const shown = unoccluded
        .slice(0, MAX_CANDIDATES_SHOWN)
        .map((c, i) => formatCandidate(i, c.rep, deviceId));
      const more =
        unoccluded.length > MAX_CANDIDATES_SHOWN
          ? `\n  ... (+${unoccluded.length - MAX_CANDIDATES_SHOWN} more)`
          : "";
      throw new InvalidToolInputError(
        `Target ${formatTargetSummary(target)} matched ${unoccluded.length} element(s), so index ${target.index} is out of range (valid: 0..${unoccluded.length - 1}):\n${shown.join("\n")}${more}`,
        { failure_stage: "target_index_out_of_range" }
      );
    }
    chosen = entry.rep;
  } else if (unoccluded.length > 1) {
    const shown = unoccluded
      .slice(0, MAX_CANDIDATES_SHOWN)
      .map((c, i) => formatCandidate(i, c.rep, deviceId));
    const more =
      unoccluded.length > MAX_CANDIDATES_SHOWN
        ? `\n  ... (+${unoccluded.length - MAX_CANDIDATES_SHOWN} more)`
        : "";
    throw new TargetAmbiguousError(
      `Ambiguous target ${formatTargetSummary(target)} matched ${unoccluded.length} distinct elements — refine with identifier, role, target.index (0-based), or explicit x/y:\n${shown.join("\n")}${more}`
    );
  } else {
    chosen = unoccluded[0]!.rep;
  }

  const boundsReason = mode === "tap" ? explicitBoundsReasonForTap(chosen) : undefined;
  if (boundsReason === "wide-switch") {
    throw new InvalidToolInputError(
      `Target ${formatTargetSummary(target)} matched wide switch ${chosen.role} with bounds ${formatBounds(chosen.frame)} whose center often misses the toggle control. Pass explicit \`x\` and \`y\` near the trailing edge of the row.`,
      { failure_stage: "target_requires_explicit_bounds" }
    );
  }
  if (boundsReason === "bounds-control") {
    throw new InvalidToolInputError(
      `Target ${formatTargetSummary(target)} matched ${chosen.role} with bounds ${formatBounds(chosen.frame)} whose center is unreliable to tap (slider, scrollable, or container). Pass explicit \`x\` and \`y\` coordinates instead.`,
      { failure_stage: "target_requires_explicit_bounds" }
    );
  }

  return toResolvedTarget(chosen, deviceId);
}

function abortError(): Error {
  const err = new Error("Target resolution was cancelled.");
  err.name = "AbortError";
  return err;
}

function isTransientTreeError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    err.message.includes("in the middle of an update") ||
    err.message.includes("could not read the web content of ")
  );
}

/**
 * Checks if a visible focused editable element in `root` matches the targeted
 * field — checking identity first so a nearby field with a conflicting id/label
 * is never accepted, then allowing exact identity match (for scroll-into-view)
 * or tight geometric overlap when identity is absent.
 */
function hasFocusedTarget(
  root: DescribeNode,
  resolved: ResolvedTarget,
  target: TargetSelector | undefined
): boolean {
  const stack: DescribeNode[] = [...root.children];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.focused && isVisible(node) && (isEditableNode(node) || node.role === resolved.role)) {
      const idConflict = Boolean(
        resolved.identifier &&
        node.identifier &&
        !identifierMatches(node.identifier, resolved.identifier)
      );
      const labelConflict = Boolean(
        resolved.label &&
        node.label &&
        !includesCI(node.label, resolved.label) &&
        !includesCI(resolved.label, node.label)
      );
      if (!idConflict && !labelConflict) {
        if (
          resolved.identifier &&
          node.identifier &&
          identifierMatches(node.identifier, resolved.identifier)
        ) {
          return true;
        }
        if (resolved.label && node.label && equalsCI(node.label, resolved.label)) {
          return true;
        }
        const f = node.frame;
        const slack = 0.015;
        if (
          resolved.x >= f.x - slack &&
          resolved.x <= f.x + f.width + slack &&
          resolved.y >= f.y - slack &&
          resolved.y <= f.y + f.height + slack
        ) {
          return true;
        }
        if (
          !resolved.identifier &&
          !resolved.label &&
          target &&
          target.index === undefined &&
          ((target.identifier !== undefined &&
            identifierMatches(node.identifier, target.identifier)) ||
            (target.text !== undefined &&
              (equalsCI(node.label, target.text) || equalsCI(node.value, target.text))))
        ) {
          return true;
        }
      }
    }
    for (const child of node.children) stack.push(child);
  }
  return false;
}

async function prepareDeviceTreeReader(
  registry: Registry,
  device: DeviceInfo,
  services: Record<string, unknown> | undefined
): Promise<() => Promise<DescribeTreeData>> {
  if (device.platform === "ios" || device.platform === "ios-remote") {
    if (device.kind === "device") {
      await ensureDeps(iosRequires);
      return () => describeIosDevice(registry, device);
    }
    if (device.platform === "ios") {
      await ensureDeps(iosRequires);
      if (await isTvOsSimulator(device.id)) {
        throw new FailureError(
          "Semantic `target` resolution is not supported on Apple TV (use `tv-remote`).",
          {
            error_code: FAILURE_CODES.TOOL_CAPABILITY_UNSUPPORTED_OPERATION,
            failure_stage: "target_resolution",
            failure_area: "tool_server",
            error_kind: "unsupported",
          }
        );
      }
    } else {
      await ensureDeps(["sim-remote"]);
      if (await isRemoteTvOsSimulator(device.id)) {
        throw new FailureError(
          "Semantic `target` resolution is not supported on Apple TV (use `tv-remote`).",
          {
            error_code: FAILURE_CODES.TOOL_CAPABILITY_UNSUPPORTED_OPERATION,
            failure_stage: "target_resolution",
            failure_area: "tool_server",
            error_kind: "unsupported",
          }
        );
      }
    }
    return () => describeIos(registry, device, {}, { isTvOs: false });
  }
  if (device.platform === "android") {
    await ensureDeps(androidRequires);
    if (await isAndroidTv(device.id)) {
      throw new FailureError(
        "Semantic `target` resolution is not supported on Android TV (use `tv-remote`).",
        {
          error_code: FAILURE_CODES.TOOL_CAPABILITY_UNSUPPORTED_OPERATION,
          failure_stage: "target_resolution",
          failure_area: "tool_server",
          error_kind: "unsupported",
        }
      );
    }
    return () => describeAndroid(registry, device.id, undefined, false);
  }
  if (device.platform === "chromium") {
    const cdp =
      (services?.chromium as ChromiumCdpApi | undefined) ??
      ((await registry.resolveService(
        chromiumCdpRef(device).urn,
        chromiumCdpRef(device).options
      )) as ChromiumCdpApi);
    return () => describeChromium(cdp);
  }
  if (device.platform === "harmony") {
    await ensureDeps(harmonyRequires);
    const key = harmonyConnectKey(device.id);
    return () => describeHarmony(key);
  }
  if (device.platform === "macos") {
    return () => describeMacosForJudging(registry, device, "gesture-tap");
  }
  throw new FailureError(
    `Semantic \`target\` resolution is not supported on platform "${device.platform}".`,
    {
      error_code: FAILURE_CODES.TOOL_CAPABILITY_UNSUPPORTED_OPERATION,
      failure_stage: "target_resolution",
      failure_area: "tool_server",
      error_kind: "unsupported",
    }
  );
}

export interface ResolveTargetOnDeviceOptions {
  services?: Record<string, unknown>;
  signal?: AbortSignal;
  /** Retry window (ms) when target is not yet visible (e.g., mid-transition in `run-sequence`). */
  timeoutMs?: number;
  mode?: TargetResolutionMode;
}

/**
 * Reads the live accessibility / DOM tree for `device` and resolves `target`.
 * Retries briefly on `TargetNotFoundError` or transient view-update errors,
 * fails fast on ambiguity or stale displays, and honours `signal` aborts.
 */
export async function resolveTargetOnDevice(
  registry: Registry,
  device: DeviceInfo,
  target: TargetSelector,
  options: ResolveTargetOnDeviceOptions = {}
): Promise<ResolvedTarget> {
  if (options.signal?.aborted) throw abortError();
  const readTree = await prepareDeviceTreeReader(registry, device, options.services);
  const timeoutMs = options.timeoutMs ?? DEFAULT_RESOLVE_TIMEOUT_MS;
  // Anchor the retry deadline after the first read completes so one slow initial
  // snapshot (e.g. a physical iPhone root-only retry) never consumes the whole
  // retry budget without giving a second attempt.
  let deadline: number | undefined;
  const treeOpts: ResolveTargetTreeOptions = { mode: options.mode, deviceId: device.id };
  let lastData: DescribeTreeData | undefined;
  let attempt = 0;

  while (true) {
    if (options.signal?.aborted) throw abortError();
    attempt++;
    let data: DescribeTreeData;
    const readStartedAt = Date.now();
    try {
      data = await readTree();
    } catch (err) {
      const readDurationMs = Date.now() - readStartedAt;
      deadline ??= Date.now() + timeoutMs;
      // Avoid retrying a slow web-view timeout (e.g., 12 s hung Mac WKWebView)
      // a second time when the single read already exceeded the retry budget.
      const retryable =
        isTransientTreeError(err) &&
        !(
          err instanceof Error &&
          err.message.includes("could not read the web content of ") &&
          readDurationMs >= timeoutMs
        );
      if (retryable && Date.now() < deadline && !options.signal?.aborted) {
        if (
          !(await sleepOrAbort(Math.min(RESOLVE_POLL_MS, deadline - Date.now()), options.signal))
        ) {
          throw abortError();
        }
        continue;
      }
      throw err;
    }
    deadline ??= Date.now() + timeoutMs;
    if (options.signal?.aborted) throw abortError();
    if (data.stale) {
      throw new FailureError(
        `Cannot resolve target ${formatTargetSummary(target)}: the display is not live (${data.hint ?? "stale screen"}).`,
        {
          error_code: FAILURE_CODES.TARGET_ELEMENT_NOT_FOUND,
          failure_stage: "target_resolution_stale",
          failure_area: "tool_server",
          error_kind: "not_found",
        }
      );
    }
    lastData = data;

    try {
      const resolved = resolveTargetInTree(data.tree, target, {
        ...treeOpts,
        source: data.source,
      });
      // If the element wasn't present on attempt 1 (just appeared during a push
      // animation), pause briefly and re-read once so coordinates reflect its
      // settled position rather than mid-slide.
      if (attempt > 1) {
        if (!(await sleepOrAbort(POST_APPEAR_SETTLE_MS, options.signal))) {
          throw abortError();
        }
        try {
          const settledData = await readTree();
          if (options.signal?.aborted) throw abortError();
          return resolveTargetInTree(settledData.tree, target, {
            ...treeOpts,
            source: settledData.source,
          });
        } catch (err) {
          if (err instanceof TargetNotFoundError || isTransientTreeError(err)) return resolved;
          throw err;
        }
      }
      return resolved;
    } catch (err) {
      if (!(err instanceof TargetNotFoundError)) throw err;
      if (Date.now() >= deadline || options.signal?.aborted) {
        if (options.signal?.aborted) throw abortError();
        const diagnostics: string[] = [];
        if (lastData?.should_restart) {
          diagnostics.push("the foreground app may need a restart (`restart-app`)");
        }
        if (lastData?.hint) diagnostics.push(lastData.hint);
        if (diagnostics.length > 0) {
          throw new TargetNotFoundError(`${err.message} (${diagnostics.join("; ")})`);
        }
        throw err;
      }
      if (!(await sleepOrAbort(Math.min(RESOLVE_POLL_MS, deadline - Date.now()), options.signal))) {
        throw abortError();
      }
    }
  }
}

/**
 * Verifies that focus landed on the targeted field on platforms that report
 * input focus (`ios` simulator, `android`, `chromium`). Used before clearing or
 * typing after a `keyboard` `target` tap so input never lands in the wrong field.
 */
export async function verifyTargetFocused(
  registry: Registry,
  device: DeviceInfo,
  resolved: ResolvedTarget,
  target?: TargetSelector,
  signal?: AbortSignal
): Promise<boolean> {
  if (
    device.platform !== "chromium" &&
    device.platform !== "android" &&
    !(device.platform === "ios" && device.kind === "simulator")
  ) {
    return true;
  }
  if (signal?.aborted) throw abortError();
  const readTree = await prepareDeviceTreeReader(registry, device, undefined);
  const data = await readTree();
  return hasFocusedTarget(data.tree, resolved, target);
}

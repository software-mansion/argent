import { z } from "zod";
import { FAILURE_CODES, FailureError, type DeviceInfo, type Registry } from "@argent/registry";
import { chromiumCdpRef, type ChromiumCdpApi } from "../blueprints/chromium-cdp";
import { InvalidToolInputError } from "./capability";
import { ensureDeps } from "./check-deps";
import { harmonyConnectKey } from "./device-info";
import { isTvOsSimulator } from "./ios-devices";
import { isAndroidTv } from "./adb";
import { sleepOrAbort } from "./timing";
import { redactTypedSecrets } from "./typed-secrets";
import {
  findAll,
  frameWithin,
  frontmost,
  identifierMatches,
  isVisible,
  selectorFieldsSchema,
  type Selector,
} from "./ui-tree-match";
import type { DescribeFrame, DescribeNode, DescribeTreeData } from "../tools/describe/contract";
import {
  ADJUSTABLE_ROLE_RE,
  STRUCTURAL_CONTAINER_ROLES,
  SWITCH_ROLE_RE,
  findCollapsedSoftwareKeyboardNodes,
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

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function frameArea(f: DescribeFrame): number {
  return Math.max(0, f.width) * Math.max(0, f.height);
}

function equalsCI(a: string | undefined, b: string): boolean {
  return (a ?? "").toLowerCase() === b.toLowerCase();
}

function exactFieldCount(node: DescribeNode, selector: Selector): number {
  let count = 0;
  if (
    selector.text !== undefined &&
    (equalsCI(node.label, selector.text) || equalsCI(node.value, selector.text))
  ) {
    count++;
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
  if (node.password) return true;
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
  if (
    node.frame.width >= 0.35 &&
    (Boolean(node.checkable || node.checked) ||
      SWITCH_ROLE_RE.test(node.role) ||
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
  const id = safeQuote(node.identifier, deviceId);
  if (label) bits.push(JSON.stringify(label));
  if (id) bits.push(`id=${JSON.stringify(id)}`);
  return `  [${index}] ${bits.join(" ")} @(${pt.x},${pt.y})`;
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

function sameControlDuplicates(a: DescribeNode, b: DescribeNode): boolean {
  return (
    a.role === b.role &&
    (a.label ?? "") === (b.label ?? "") &&
    (a.identifier ?? "") === (b.identifier ?? "") &&
    (frameWithin(a.frame, b.frame) || frameWithin(b.frame, a.frame))
  );
}

function shouldMergeIntoCluster(a: DescribeNode, b: DescribeNode): boolean {
  if (!(frameWithin(a.frame, b.frame) || frameWithin(b.frame, a.frame))) return false;
  // Never merge two distinct interactive controls (e.g., two buttons inside a
  // matched container, or adjacent toolbar buttons), except exact duplicate rows.
  if (isInteractiveNode(a) && isInteractiveNode(b)) {
    return sameControlDuplicates(a, b);
  }
  return true;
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
 * - Excludes collapsed iOS system software keyboard letter/utility keys so
 *   hidden keys never collide with app controls.
 * - In `"editable"` mode (`keyboard`), restricts matches to editable input
 *   fields so a static label never steals focus from a text field.
 * - Prefers enabled controls over disabled controls, interactive controls over
 *   passive labels, and exact field matches over substring hits.
 * - Merges only a control and its contained passive label (or exact duplicate
 *   inner/outer rows), never two distinct interactive controls.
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

  // Exclude collapsed iOS system keyboard keys from flat roots.
  const keyboard = findCollapsedSoftwareKeyboardNodes(root.children);
  const rawVisible = frontmost(findAll(root, selector).filter(isVisible)).filter(
    (node) => !keyboard?.collapsed.has(node)
  );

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

  // Prefer enabled elements; refuse if every matching control is disabled.
  const enabled = modeFiltered.filter((n) => !n.disabled);
  if (enabled.length === 0) {
    throw new TargetNotFoundError(
      `Target ${formatTargetSummary(target)} matched only disabled element(s). Call \`describe\` to inspect the current screen.`
    );
  }

  // Prefer interactive controls ahead of passive static labels/groups when both match.
  const interactive = enabled.filter(isInteractiveNode);
  const pool = interactive.length > 0 ? interactive : enabled;

  let maxExact = -1;
  const scored = pool.map((node) => {
    const exact = exactFieldCount(node, selector);
    if (exact > maxExact) maxExact = exact;
    return { node, exact };
  });
  const topTier = scored.filter((s) => s.exact === maxExact).map((s) => s.node);

  // Drop outer containers that strictly enclose 2+ disjoint matched nodes so a
  // matched wrapper never collapses distinct child controls into one cluster.
  const dedupedContainers = topTier.filter((candidate) => {
    const enclosed = topTier.filter(
      (other) =>
        other !== candidate &&
        frameWithin(other.frame, candidate.frame) &&
        !frameWithin(candidate.frame, other.frame)
    );
    if (enclosed.length < 2) return true;
    // Check if at least two enclosed matches are disjoint from each other.
    for (let i = 0; i < enclosed.length; i++) {
      for (let j = i + 1; j < enclosed.length; j++) {
        const a = enclosed[i]!;
        const b = enclosed[j]!;
        if (!frameWithin(a.frame, b.frame) && !frameWithin(b.frame, a.frame)) {
          return false;
        }
      }
    }
    return true;
  });

  // Sort smallest-first before clustering so specific leaves anchor clusters.
  const ordered = dedupedContainers.slice().sort((a, b) => frameArea(a.frame) - frameArea(b.frame));

  interface Cluster {
    members: DescribeNode[];
    rep: DescribeNode;
  }
  const clusters: Cluster[] = [];
  for (const node of ordered) {
    const existing = clusters.find((c) => c.members.every((m) => shouldMergeIntoCluster(node, m)));
    if (existing) {
      existing.members.push(node);
      if (compareClusterRep(node, existing.rep) < 0) existing.rep = node;
    } else {
      clusters.push({ members: [node], rep: node });
    }
  }

  // Strict, transitive reading-order sort by top-left frame (matching `describe`).
  clusters.sort((a, b) => a.rep.frame.y - b.rep.frame.y || a.rep.frame.x - b.rep.frame.x);

  let chosen: DescribeNode;
  if (target.index !== undefined) {
    const entry = clusters[target.index];
    if (!entry) {
      const shown = clusters
        .slice(0, MAX_CANDIDATES_SHOWN)
        .map((c, i) => formatCandidate(i, c.rep, deviceId));
      const more =
        clusters.length > MAX_CANDIDATES_SHOWN
          ? `\n  ... (+${clusters.length - MAX_CANDIDATES_SHOWN} more)`
          : "";
      throw new InvalidToolInputError(
        `Target ${formatTargetSummary(target)} matched ${clusters.length} element(s), so index ${target.index} is out of range (valid: 0..${clusters.length - 1}):\n${shown.join("\n")}${more}`,
        { failure_stage: "target_index_out_of_range" }
      );
    }
    chosen = entry.rep;
  } else if (clusters.length > 1) {
    const shown = clusters
      .slice(0, MAX_CANDIDATES_SHOWN)
      .map((c, i) => formatCandidate(i, c.rep, deviceId));
    const more =
      clusters.length > MAX_CANDIDATES_SHOWN
        ? `\n  ... (+${clusters.length - MAX_CANDIDATES_SHOWN} more)`
        : "";
    throw new TargetAmbiguousError(
      `Ambiguous target ${formatTargetSummary(target)} matched ${clusters.length} distinct elements — refine with identifier, role, target.index (0-based), or explicit x/y:\n${shown.join("\n")}${more}`
    );
  } else {
    chosen = clusters[0]!.rep;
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
  return err.message.includes("in the middle of an update");
}

/** Checks if a focused node in `root` overlaps the previously resolved target frame. */
function hasFocusedElementNear(root: DescribeNode, x: number, y: number): boolean {
  const stack: DescribeNode[] = [...root.children];
  while (stack.length > 0) {
    const node = stack.pop()!;
    if (node.focused && isVisible(node)) {
      const f = node.frame;
      const slack = 0.05;
      if (
        x >= f.x - slack &&
        x <= f.x + f.width + slack &&
        y >= f.y - slack &&
        y <= f.y + f.height + slack
      ) {
        return true;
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
  const deadline = Date.now() + timeoutMs;
  const treeOpts: ResolveTargetTreeOptions = { mode: options.mode, deviceId: device.id };
  let lastData: DescribeTreeData | undefined;
  let attempt = 0;

  while (true) {
    if (options.signal?.aborted) throw abortError();
    attempt++;
    let data: DescribeTreeData;
    try {
      data = await readTree();
    } catch (err) {
      if (isTransientTreeError(err) && Date.now() < deadline && !options.signal?.aborted) {
        if (
          !(await sleepOrAbort(Math.min(RESOLVE_POLL_MS, deadline - Date.now()), options.signal))
        ) {
          throw abortError();
        }
        continue;
      }
      throw err;
    }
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
      const resolved = resolveTargetInTree(data.tree, target, treeOpts);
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
          return resolveTargetInTree(settledData.tree, target, treeOpts);
        } catch (err) {
          if (err instanceof TargetNotFoundError) return resolved;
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
 * Verifies that focus landed on an element overlapping `(x, y)` on platforms
 * that expose input focus (`ios` simulator, `chromium`). Used before typing a
 * `{{secret:...}}` after a `keyboard` `target` tap.
 */
export async function verifyFocusForSecret(
  registry: Registry,
  device: DeviceInfo,
  x: number,
  y: number,
  signal?: AbortSignal
): Promise<boolean> {
  if (
    device.platform !== "chromium" &&
    !(device.platform === "ios" && device.kind === "simulator")
  ) {
    return true;
  }
  if (signal?.aborted) throw abortError();
  const readTree = await prepareDeviceTreeReader(registry, device, undefined);
  const data = await readTree();
  return hasFocusedElementNear(data.tree, x, y);
}

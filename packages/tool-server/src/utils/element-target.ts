import { z } from "zod";
import { FAILURE_CODES } from "@argent/registry";
import type { DeviceInfo, Registry } from "@argent/registry";
import type { ChromiumCdpApi } from "../blueprints/chromium-cdp";
import {
  getDescribeTapPoint,
  type DescribeNode,
  type DescribeTreeData,
} from "../tools/describe/contract";
import { layoutDescribeTree, layoutNodes } from "../tools/describe/format-tree";
import { describeIos } from "../tools/describe/platforms/ios";
import { describeIosDevice } from "../tools/describe/platforms/ios-device";
import { describeAndroid } from "../tools/describe/platforms/android";
import { describeChromium } from "../tools/describe/platforms/chromium";
import { describeHarmony } from "../tools/describe/platforms/harmony";
import { describeMacos } from "../tools/describe/platforms/macos";
import { InvalidToolInputError } from "./capability";
import { harmonyConnectKey } from "./device-info";
import { locateElementRef } from "./element-refs";
import { selectorSchema, selectorToNode, type Selector } from "./ui-tree-match";

export const elementTargetFields = {
  ref: z
    .string()
    .regex(/^e\d+$/, "a ref is `e` and a number, as `describe` prints it")
    .optional()
    .describe("Element ref `eN` from the device's last `describe`."),
  selector: selectorSchema
    .optional()
    .describe("Element to act on: the best visible match (all given fields must match)."),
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

/** A fresh read of the tree `describe` prints for the device. */
function readDescribeTree(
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

function findTarget(deviceId: string, data: DescribeTreeData, target: ElementTarget): DescribeNode {
  if (target.ref) {
    const nodes = layoutNodes(layoutDescribeTree(data.tree, { source: data.source }));
    return locateElementRef(deviceId, target.ref, nodes);
  }
  const node = selectorToNode(data.tree, target.selector!);
  if (!node) {
    throw new InvalidToolInputError(
      `No visible element matches the selector ${JSON.stringify(target.selector)}.`,
      { error_code: FAILURE_CODES.ELEMENT_SELECTOR_NO_MATCH, failure_stage: "element_target" }
    );
  }
  return node;
}

function clamp01(n: number): number {
  return Math.min(1, Math.max(0, n));
}

/**
 * The normalized point to act on: x and y as given, or where a fresh read
 * shows the element of `ref` or `selector` (its tap point, else its center).
 */
export async function resolveTargetPoint(
  registry: Registry,
  device: DeviceInfo,
  services: Record<string, unknown>,
  target: ElementTarget
): Promise<{ x: number; y: number }> {
  if (!hasElementTarget(target)) return { x: target.x!, y: target.y! };
  const data = await readDescribeTree(registry, device, services);
  const node = findTarget(device.id, data, target);
  const point = node.tapPoint ?? getDescribeTapPoint(node.frame);
  return { x: clamp01(point.x), y: clamp01(point.y) };
}

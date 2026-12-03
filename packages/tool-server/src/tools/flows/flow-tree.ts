import type { DeviceInfo, Platform, Registry } from "@argent/registry";
import type { FlowTreeTarget } from "./flow-actions";
import {
  queryFullHierarchyTree,
  queryIosAxFlowTree,
  queryIosDeviceFlowTree,
} from "./flow-ios-tree";
import { queryAndroidFullHierarchy } from "./flow-android-tree";
import { queryChromiumTree } from "./flow-chromium-tree";
import { queryVegaTree } from "./flow-vega-tree";
import { queryMacosTree } from "./flow-macos-tree";
import type { DescribeTreeData } from "../describe/contract";

/**
 * Which tree a flow selector resolves against:
 * - `"default"` — the platform's primary flow tree (injected UIView hierarchy
 *   on iOS simulators).
 * - `"ax"` — opted in via `{ ax: <selector> }`; on iOS simulators reads
 *   `ax-service` so selectors can reach SwiftUI views, `WKWebView` content,
 *   and SpringBoard UI. On other platforms the default flow tree is already
 *   their accessibility or `describe` tree.
 */
export type FlowTreeSourceKind = "default" | "ax";

/**
 * Fetch the tree a flow resolves selectors against: on iOS/Android the full
 * view hierarchy rather than the trimmed tree `describe` walks, on
 * Chromium/Vega/macOS that same describe tree re-shaped into the flow contract
 * (flat leaves, hoisted `subtreeText`).
 *
 * There is deliberately NO fallback to the trimmed AX/uiautomator tree: it
 * lacks the testID nodes and hoisted `subtreeText` flows resolve against, so a
 * degraded read doesn't fail loudly — it changes what selectors match and what
 * `text` / `hidden` checks see (a `hidden` assert can even falsely pass against
 * a tree that simply omits the node). The helpers throw instead: transient
 * failures are absorbed by the callers' retry loops (`settleTree`, the
 * await/assert poll), and a persistent outage fails the step - except where the
 * caller needs no frame out of the tree and swallows the throw:
 * `settleForGesture` (the gesture passes carrying a warning),
 * `fetchScreenAspect` (degrades to a legacy orbit), `runSnapshot` (captures
 * pixels anyway).
 */
export async function fetchFlowTree(
  registry: Registry,
  device: DeviceInfo,
  target?: FlowTreeTarget,
  sourceKind: FlowTreeSourceKind = "default"
): Promise<DescribeTreeData> {
  const source = FLOW_TREE_SOURCES[device.platform];
  if (!source) {
    throw new Error(`ui-tree matching is not supported on platform "${device.platform}"`);
  }
  return source(registry, device, target, sourceKind);
}

type FlowTreeSource = (
  registry: Registry,
  device: DeviceInfo,
  target: FlowTreeTarget | undefined,
  sourceKind: FlowTreeSourceKind
) => Promise<DescribeTreeData>;

/** Per-platform source; `null` where flows have none. */
const FLOW_TREE_SOURCES: Record<Platform, FlowTreeSource | null> = {
  // Simulator iOS uses the injected hierarchy by default, or `ax-service` when
  // opted in via `{ ax: <selector> }`. Physical devices always use the
  // XCUITest runner accessibility snapshot.
  "ios": (registry, device, target, sourceKind) =>
    device.kind === "device"
      ? queryIosDeviceFlowTree(registry, device)
      : sourceKind === "ax"
        ? queryIosAxFlowTree(registry, device)
        : queryFullHierarchyTree(registry, device, target),
  // A remote sim is an iOS simulator reached over the sim-remote tunnel, and
  // both native-devtools and ax-service route over TCP for one.
  "ios-remote": (registry, device, target, sourceKind) =>
    sourceKind === "ax"
      ? queryIosAxFlowTree(registry, device)
      : queryFullHierarchyTree(registry, device, target),
  "android": (registry, device) => queryAndroidFullHierarchy(registry, device),
  "chromium": (registry, device) => queryChromiumTree(registry, device),
  "vega": (_registry, device) => queryVegaTree(device),
  // Coordinate steps and `snapshot` run; selector steps error.
  "harmony": null,
  // The in-app library's tree; refuses when the macos-apps flag is off.
  "macos": (registry, device) => queryMacosTree(registry, device),
};

/** Absent, not down: every read fails by construction. */
export function supportsFlowTree(platform: Platform): boolean {
  return FLOW_TREE_SOURCES[platform] !== null;
}

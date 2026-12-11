import type { DeviceInfo, Registry } from "@argent/registry";
import {
  MACOS_JUDGING_LIMITS,
  macosTreeData,
  projectMacosDescribeTree,
  readMacosTree,
  type MacosNode,
  type MacosReadOptions,
  type MacosTreeRead,
} from "../describe/platforms/macos";
import { flattenHoisting, type FlatNode, scrollCut } from "./flow-tree-flatten";
import { resolveMacosApp } from "../../utils/macos-input";
import { isToggleValue } from "../../utils/ui-tree-match";
import {
  parseDescribeResult,
  type DescribeNode,
  type DescribeTreeData,
} from "../describe/contract";

/**
 * Flow-owned adaptation of a native Mac app's tree, the counterpart to
 * `flow-chromium-tree.ts`: what `describe` reads, re-shaped into a flat list of
 * leaves under one root, with `subtreeText` hoisted onto containers.
 */

/**
 * A leaf when the element shows and has something a selector can address
 * (identifier, label, value, a clickable role) or input focus, which the type
 * directive's focus wait reads: the Chromium rule. `visible` is already clipped
 * by every scroll area, so the flatten's own scroll prune gets no rects. A
 * leaf the window of its scroll areas cuts gets `clipBounds` and `clipAnchors`
 * from its unclipped `rect` (see `scrollCut`). A scroll area's leaf carries the
 * values of its own scroll bars as `scrollPosition` (see `ownScrollBarValues`).
 */
function projectMacosNode(node: MacosNode): FlatNode<MacosNode> {
  const { d } = node;
  const shows = node.visible !== null && node.leafEligible;
  // Off-screen text must not hoist, or a text check on a container would pass
  // on content the screen does not show. Neither does a password's text, a
  // scroll bar's position, nor the text of an element that something covers:
  // its own leaf keeps it, so a selector still finds it and names the cover.
  // A toggle's 0/1 (or a mixed checkbox's 2) is its state, not text it shows.
  const value = isToggleValue(d) || node.mixed ? undefined : d.value;
  const text = [d.label, value].filter(Boolean).join(" ");
  const ownText = shows && !d.password && !d.coveredBy ? text : "";
  let leaf: DescribeNode | null = null;
  if (getsLeaf(node)) {
    leaf = { ...d, frame: node.visible!, children: [] };
    // A mixed checkbox is neither on nor off, as on iOS and the web.
    if (node.mixed) delete leaf.checkable;
    const position = d.scrollable ? ownScrollBarValues(node.children).join(";") : "";
    if (position) leaf.scrollPosition = position;
    const { rect, scrollers } = node;
    if (rect && scrollers) {
      Object.assign(
        leaf,
        scrollCut({ x: rect.x, y: rect.y, w: rect.width, h: rect.height }, scrollers)
      );
    }
    // A failing text check echoes a leaf's text; `[password]` mirrors the
    // Chromium and Android adapters. The value never arrives.
    if (d.password) leaf.label = "[password]";
    // Text the library collected below a web container or an identified view:
    // its descendants are not nodes here, so the flatten cannot hoist it.
    else if (node.subtreeText && node.subtreeText !== text) {
      leaf.subtreeText = node.subtreeText;
    }
  }
  return {
    skip: false,
    children: node.children,
    ownText,
    leaf,
    shield: Boolean(d.identifier || d.password),
  };
}

/**
 * Flatten the app's elements into leaves. With `stamp`, each element also
 * keeps the text hoisted onto its leaf, for the await tools' tree.
 */
function flattenMacosNodes(nodes: MacosNode[], stamp = false): DescribeNode[] {
  const leaves: DescribeNode[] = [];
  const stamped: Array<[MacosNode, DescribeNode]> = [];
  const project = (node: MacosNode): FlatNode<MacosNode> => {
    const view = projectMacosNode(node);
    if (stamp && view.leaf) stamped.push([node, view.leaf]);
    return view;
  };
  for (const root of nodes) flattenHoisting(root, project, leaves);
  for (const [node, leaf] of stamped) node.hoistedText = leaf.subtreeText;
  return leaves;
}

/** Whether an element shows and has something a selector can address, or focus. */
function getsLeaf({ d, visible, leafEligible }: MacosNode): boolean {
  return (
    visible !== null &&
    leafEligible &&
    Boolean(d.identifier || d.label || d.value || d.clickable || d.focused)
  );
}

/**
 * The values of the scroll bars that show among a scroll area's `children`,
 * in read order: where its content is (a vertical and a horizontal bar give
 * two). A bar inside a nested scroll area with a leaf belongs to that one; one
 * inside a nested scroll area with none counts for the area around it. The end check
 * of `scroll-to` takes an equal `scrollPosition` in its scope as content that
 * did not move, so a bar's value is on its own scroll area's leaf only: on a
 * leaf that spans more, a sidebar's still bar would end the scroll of a grid
 * next to it that shows none. The bars of a scroll area with no leaf and
 * none around it, and a bar outside every scroll area, count nowhere: the end
 * check compares the screen instead.
 */
function ownScrollBarValues(children: MacosNode[], out: string[] = []): string[] {
  for (const node of children) {
    if (node.d.role === "AXScrollBar") {
      if (node.visible && node.d.value) out.push(node.d.value);
    } else if (!node.d.scrollable || !getsLeaf(node)) {
      ownScrollBarValues(node.children, out);
    }
  }
  return out;
}

/** A library read as the flat-leaves-under-one-root shape the other flow adapters emit. */
export function adaptMacosTreeForFlows(read: MacosTreeRead): DescribeNode {
  return parseDescribeResult({
    role: "Screen",
    frame: { x: 0, y: 0, width: 1, height: 1 },
    children: flattenMacosNodes(read.nodes),
  });
}

/**
 * A read that judges the screen. Refuses when the macos-apps flag is off, and
 * when the read is known to miss content (a web view that could not be read,
 * elements that still did not answer after the re-read): a `hidden` check would
 * pass on content that is still on screen. The callers retry. A cut at the
 * library's limit is not refused: a flow read marks it `truncated`.
 */
async function readForJudging(
  registry: Registry,
  device: DeviceInfo,
  toolId: string,
  options: MacosReadOptions = {}
): Promise<MacosTreeRead> {
  const api = await resolveMacosApp(registry, device, toolId);
  const read = await readMacosTree(api, MACOS_JUDGING_LIMITS, options);
  if (read.webErrors.length > 0) {
    throw new Error(
      `could not read the web content of ${read.bundleId}: ${read.webErrors.join("; ")}`
    );
  }
  if (read.unreachableCount > 0) {
    throw new Error(
      `the tree of ${read.bundleId} is incomplete: ${read.unreachableCount} element(s) did not ` +
        "answer (a view in the middle of an update)"
    );
  }
  return read;
}

/**
 * The tree the await tools judge on a Mac app: the `describe` tree, read as a
 * flow reads, with the flow tree's hoisted text on the same elements, so a
 * `text` check on a container passes or fails as it does in a flow.
 */
export async function describeMacosForJudging(
  registry: Registry,
  device: DeviceInfo,
  toolId: string
): Promise<DescribeTreeData> {
  const read = await readForJudging(registry, device, toolId);
  flattenMacosNodes(read.nodes, true);
  return projectMacosDescribeTree(read);
}

/** Read a Mac app's tree for a flow, with what covers each element (`coveredBy`). */
export async function queryMacosTree(
  registry: Registry,
  device: DeviceInfo
): Promise<DescribeTreeData> {
  const read = await readForJudging(registry, device, "flow-execute", { covers: true });
  const data = macosTreeData(read, adaptMacosTreeForFlows(read));
  // The library cut the tree or a web view's items at its limit; the hints say which.
  if (read.truncated || read.webTruncated) data.truncated = true;
  return data;
}

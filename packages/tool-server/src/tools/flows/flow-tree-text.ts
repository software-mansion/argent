import type { DescribeNode, DescribeTreeData } from "../describe/contract";
import { escapeForLine, fmtFrame, frameLegend } from "../describe/format-tree";
import { quotedText, textQuoter } from "../../utils/typed-secrets";
import { isCheckable, isToggleValue, readingRows } from "../../utils/ui-tree-match";
import { TREE_CUT } from "./flow-actions";

/**
 * The text of a flow tree, the tree the e2e runner resolves selectors
 * against: what `e2e-tree` returns. One line per element of the flat root, in
 * reading order ({@link readingRows}), each with its frame in the space of a
 * `tap: { x, y }` step (the flow trees give their frames in the UI's upright
 * space, as `gesture-tap` takes them). Nothing is cut and no text is hoisted:
 * a line shows the element as the runner holds it.
 *
 * `deviceId` is the device the tree was read from: screen text is quoted
 * through {@link quotedText}, so a secret typed on it never shows.
 */
export function renderFlowTree(data: DescribeTreeData, deviceId: string): string {
  const nodes = readingRows(data.tree.children).flat();
  const lines = [
    `${nodes.length} ${nodes.length === 1 ? "element" : "elements"} in reading order (${data.source})`,
  ];
  if (nodes.length > 0) lines.push(frameNote(data));
  if (data.truncated) lines.push(`${TREE_CUT}. An element past the cut is not in this list.`);
  if (data.hint) lines.push(data.hint);
  const quote = textQuoter(data, deviceId);
  for (const node of nodes) lines.push(lineOf(node, quote));
  return lines.join("\n");
}

/**
 * One element of `data.tree` as a line of {@link renderFlowTree}:
 * `<role>[ "<label>"][ value="<value>"][ id=<id>][ <mark>...]  (x,y,w,h)`. A mark is a
 * state a selector can require (`disabled`, `selected`, `checked`, `unchecked`)
 * or one it cannot (`hidden`, `focused`, `password`, `scrollable`).
 */
export function elementLine(data: DescribeTreeData, deviceId: string, node: DescribeNode): string {
  return lineOf(node, (n, read) => quotedText(data, deviceId, n, read));
}

function lineOf(node: DescribeNode, quote: ReturnType<typeof textQuoter>): string {
  const label = quote(node, (n) => n.label ?? "");
  // A toggle's "0"/"1" is its state, which the marks show.
  const value = isToggleValue(node) ? "" : quote(node, (n) => n.value ?? "");
  const parts = [node.role];
  if (label) parts.push(`"${escapeForLine(label)}"`);
  if (value && value !== label) parts.push(`value="${escapeForLine(value)}"`);
  if (node.identifier) parts.push(`id=${formatId(node.identifier)}`);
  for (const [mark, has] of MARKS) if (has(node)) parts.push(mark);
  return `${parts.join(" ")}  ${fmtFrame(node.frame)}`;
}

/** The marks a line can end with, in the order they print. */
const MARKS: ReadonlyArray<readonly [string, (node: DescribeNode) => boolean]> = [
  ["hidden", (n) => n.hidden === true],
  ["disabled", (n) => n.disabled === true],
  ["selected", (n) => n.selected === true],
  ["checked", (n) => n.checked === true],
  ["unchecked", (n) => isCheckable(n) && n.checked !== true],
  ["focused", (n) => n.focused === true],
  ["password", (n) => n.password === true],
  ["scrollable", (n) => n.scrollable === true],
];

// Bare, so it copies into a selector as is; quoted only where the line would
// not show where it ends.
function formatId(id: string): string {
  return /[\s"=]/.test(id) ? `"${escapeForLine(id)}"` : id;
}

function frameNote(data: DescribeTreeData): string {
  // Vega is remote-driven: the runner takes no tap there.
  if (data.source === "vega-automation") return `${frameLegend(data.source)}.`;
  return `${frameLegend(data.source)}. The center of a frame is the point for tap: { x, y }.`;
}

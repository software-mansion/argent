import type { DescribeNode, DescribeTreeData } from "../describe/contract";
import { escapeForLine, fmtFrame, frameLegend } from "../describe/format-tree";
import { quotedText, textQuoter } from "../../utils/typed-secrets";
import { isCheckable, isToggleValue, readingRows } from "../../utils/ui-tree-match";
import { quotedCover, TREE_CUT } from "./flow-actions";

/**
 * The text of a flow tree, the tree the e2e runner resolves selectors
 * against: what `e2e-tree` returns. One line per element of the flat root, in
 * reading order ({@link readingRows}), each with its frame in the space of a
 * `tap: { x, y }` step (the flow trees give their frames in the UI's upright
 * space, as `gesture-tap` takes them). Nothing is cut and no text is hoisted:
 * a line shows the element as the runner holds it.
 *
 * An element whose center a tap would not reach (`coveredBy`) keeps its line,
 * with the mark `covered`; the lines after the notes name each cover once
 * ({@link coverLines}).
 *
 * `deviceId` is the device the tree was read from: screen text is quoted
 * through {@link quotedText}, so a secret typed on it never shows.
 */
export function renderFlowTree(data: DescribeTreeData, deviceId: string): string {
  const nodes = readingRows(data.tree.children).flat();
  const lines = [`${elements(nodes.length)} in reading order (${data.source})`];
  if (nodes.length > 0) lines.push(frameNote(data));
  if (data.truncated) lines.push(`${TREE_CUT}. An element past the cut is not in this list.`);
  if (data.hint) lines.push(data.hint);
  const quote = textQuoter(data, deviceId);
  lines.push(...coverLines(data, deviceId, nodes, quote));
  for (const node of nodes) lines.push(lineOf(node, quote));
  return lines.join("\n");
}

/**
 * One element of `data.tree` as a line of {@link renderFlowTree}:
 * `<role>[ "<label>"][ value="<value>"][ id=<id>][ <mark>...]  (x,y,w,h)`. A mark is a
 * state a selector can require (`disabled`, `selected`, `checked`, `unchecked`)
 * or one it cannot (`covered`, `hidden`, `focused`, `password`, `scrollable`).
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

/** The most covers {@link coverLines} names before it counts the rest as one line. */
const COVER_LINES_MAX = 4;

/**
 * One line for each cover of `nodes`, `covered by <name>: <n> elements`, the
 * most elements first, then by name. A name is quoted as a failed tap's reason
 * quotes it ({@link quotedCover}), and covers that quote the same are one. Past
 * {@link COVER_LINES_MAX} names, the three largest show and one line counts the
 * rest: one dialog on Chromium can give several names, the element at each
 * covered point.
 */
function coverLines(
  data: DescribeTreeData,
  deviceId: string,
  nodes: DescribeNode[],
  quote: ReturnType<typeof textQuoter>
): string[] {
  const counts = new Map<string, number>();
  for (const node of nodes) {
    if (node.coveredBy === undefined) continue;
    const name = quotedCover(data, deviceId, node, quote);
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  const covers = [...counts].sort(([a, m], [b, n]) => n - m || (a < b ? -1 : a > b ? 1 : 0));
  const shown = covers.length > COVER_LINES_MAX ? covers.slice(0, COVER_LINES_MAX - 1) : covers;
  const lines = shown.map(([name, n]) => `covered by ${escapeForLine(name)}: ${elements(n)}`);
  const rest = covers.slice(shown.length);
  if (rest.length > 0) {
    const n = rest.reduce((sum, [, count]) => sum + count, 0);
    lines.push(`covered by ${rest.length} others: ${elements(n)}`);
  }
  return lines;
}

function elements(n: number): string {
  return `${n} ${n === 1 ? "element" : "elements"}`;
}

/**
 * The marks a line can end with, in the order they print. A covered element
 * does not also print `hidden`: the cover is the reason.
 */
const MARKS: ReadonlyArray<readonly [string, (node: DescribeNode) => boolean]> = [
  ["covered", (n) => n.coveredBy !== undefined],
  ["hidden", (n) => n.hidden === true && n.coveredBy === undefined],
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

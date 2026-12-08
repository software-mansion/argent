import type { DescribeNode, DescribeTreeData } from "../describe/contract";
import { escapeForLine, fmtFrame, frameLegend } from "../describe/format-tree";
import { quotedText, redactCoverName, textQuoter } from "../../utils/typed-secrets";
import { isCheckable, isToggleValue, KEYBOARD_COVER, readingRows } from "../../utils/ui-tree-match";

/** How a result says that a read was cut (`DescribeTreeData.truncated`). */
export const TREE_CUT = "The UI tree was cut at a size limit";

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
 * A caller that prints many nodes of one tree passes its `textQuoter`, as for
 * {@link quotedCover}.
 */
export function elementLine(
  data: DescribeTreeData,
  deviceId: string,
  node: DescribeNode,
  quote: ReturnType<typeof textQuoter> = (n, read) => quotedText(data, deviceId, n, read)
): string {
  return lineOf(node, quote);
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

/**
 * The `coveredBy` of `node`, a node of `data.tree` read from `deviceId`, as a
 * reason or the e2e tree quotes it: a cover's label can hold a typed secret
 * (see `quotedText`). A caller that quotes many nodes of one tree passes its
 * `textQuoter`, so each node is not paired with its quotable twin again.
 */
export function quotedCover(
  data: DescribeTreeData,
  deviceId: string,
  node: DescribeNode,
  quote: ReturnType<typeof textQuoter> = (n, read) => quotedText(data, deviceId, n, read)
): string {
  if (node.coveredBy === KEYBOARD_COVER) return KEYBOARD_COVER;
  if (!data.quotableTree) return redactCoverName(deviceId, node.coveredBy ?? "");
  return redactCoverName(
    deviceId,
    quote(node, (n) => n.coveredBy ?? "")
  );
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

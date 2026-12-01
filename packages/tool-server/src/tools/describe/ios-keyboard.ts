import type { DescribeFrame, DescribeNode } from "./contract";

/** Identifiers iOS gives the keys of its on-screen keyboard, whatever the language. */
const KEY_IDS = new Set(["shift", "delete", "more", "space", "Return", "dictation", "emoji"]);
/** Rows of character keys that may sit above the topmost anchor key (the letter rows). */
const ROWS_ABOVE_ANCHOR = 3;

function isAnchorKey(node: DescribeNode): boolean {
  return node.identifier !== undefined && KEY_IDS.has(node.identifier);
}

function isCharacterKey(node: DescribeNode, top: number): boolean {
  return (
    node.role === "AXGroup" &&
    node.identifier === undefined &&
    node.value === undefined &&
    typeof node.label === "string" &&
    Array.from(node.label).length === 1 &&
    node.frame.y >= top
  );
}

function union(frames: DescribeFrame[]): DescribeFrame {
  const x = Math.min(...frames.map((f) => f.x));
  const y = Math.min(...frames.map((f) => f.y));
  const right = Math.max(...frames.map((f) => f.x + f.width));
  const bottom = Math.max(...frames.map((f) => f.y + f.height));
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * Replace the keys of the iOS on-screen keyboard with one line: the agent
 * types with the `keyboard` tool, and the keys cost about 450 tokens per
 * action while the keyboard is up. Anything that is not a key stays.
 */
export function collapseIosKeyboard(nodes: DescribeNode[]): DescribeNode[] {
  const anchors = nodes.filter(isAnchorKey);
  if (new Set(anchors.map((n) => n.identifier)).size < 2) return nodes;
  const topAnchor = Math.min(...anchors.map((n) => n.frame.y));
  const rowHeight = Math.max(...anchors.map((n) => n.frame.height));
  const top = topAnchor - ROWS_ABOVE_ANCHOR * rowHeight;
  const keys = new Set(nodes.filter((n) => isAnchorKey(n) || isCharacterKey(n, top)));
  const returnKey = anchors.find((n) => n.identifier === "Return")?.label;
  const keyboard: DescribeNode = {
    role: "AXKeyboard",
    label: `${keys.size} keys; type with the keyboard tool${returnKey ? `, return key: ${returnKey}` : ""}`,
    frame: union([...keys].map((n) => n.frame)),
    children: [],
  };
  return [...nodes.filter((n) => !keys.has(n)), keyboard];
}

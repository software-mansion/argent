import { describe, expect, it } from "vitest";
import type { DescribeNode } from "../src/tools/describe/contract";
import { collapseIosKeyboard } from "../src/tools/describe/ios-keyboard";
import { formatDescribeTree } from "../src/tools/describe/format-tree";

function node(
  role: string,
  label: string,
  frame: [number, number, number, number],
  identifier?: string
): DescribeNode {
  const [x, y, width, height] = frame;
  return { role, label, identifier, frame: { x, y, width, height }, children: [] };
}

const letters = "qwertyuiop"
  .split("")
  .map((c, i) => node("AXGroup", c, [0.012 + i * 0.098, 0.675, 0.098, 0.062]));
const keyboard = [
  node("AXGroup", "Typing Predictions", [0, 0.617, 1, 0.05]),
  ...letters,
  node("AXButton", "shift", [0.012, 0.799, 0.128, 0.062], "shift"),
  node("AXGroup", "usuń", [0.866, 0.799, 0.129, 0.062], "delete"),
  node("AXGroup", " ", [0.257, 0.86, 0.245, 0.062], "space"),
  node("AXButton", "search", [0.748, 0.86, 0.246, 0.062], "Return"),
];
const app = [
  node("AXTextField", "Email", [0.08, 0.209, 0.841, 0.025], "email"),
  node("AXButton", "Login", [0.276, 0.91, 0.234, 0.062], "person"),
];

const screenRoot: DescribeNode = {
  role: "AXGroup",
  frame: { x: 0, y: 0, width: 1, height: 1 },
  children: [...app, ...keyboard],
};

describe("collapseIosKeyboard", () => {
  it("replaces the keys with one line and keeps everything else", () => {
    const out = collapseIosKeyboard([...app, ...keyboard]);

    expect(out.map((n) => n.label)).toEqual([
      "Email",
      "Login",
      "Typing Predictions",
      "14 keys; type with the keyboard tool, return key: search",
    ]);
    expect(out.at(-1)!.role).toBe("AXKeyboard");
    expect(out.at(-1)!.frame.y).toBe(0.675);
  });

  it("leaves a screen without the keyboard alone, though it has a delete button", () => {
    const screen = [
      ...app,
      node("AXButton", "Delete", [0.1, 0.5, 0.2, 0.05], "delete"),
      node("AXGroup", "A", [0.1, 0.6, 0.1, 0.05]),
    ];

    expect(collapseIosKeyboard(screen)).toBe(screen);
  });

  it("keeps the keys in a raw describe", () => {
    expect(formatDescribeTree(screenRoot, { source: "ax-service", raw: true })).toContain(
      'AXGroup "q"'
    );
    expect(formatDescribeTree(screenRoot, { source: "ax-service" })).not.toContain('AXGroup "q"');
  });

  it("collapses only the iOS simulator accessibility tree", () => {
    const text = formatDescribeTree(screenRoot, { source: "native-devtools" });

    expect(text).toContain('AXGroup "q"');
    expect(text).not.toContain("AXKeyboard");
  });
});

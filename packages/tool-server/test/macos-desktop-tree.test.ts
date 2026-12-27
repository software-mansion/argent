import { describe, expect, it } from "vitest";
import type { DescribeNode } from "../src/tools/describe/contract";
import { projectMacosDescribeTree, readMacosTree } from "../src/tools/describe/platforms/macos";
import { axNode, fakeMacosLibrary, rect } from "./helpers/macos-tree-fixture";

/**
 * An `Accessibility.getTree` reply as `argent-macos-helper desktop-serve` writes
 * it for an app read from outside its process: no `extraViews`, a number value
 * as a string, a secure field without a value, and an element outside the window
 * with its subtree left unread.
 */
function desktopTree(): Record<string, unknown> {
  const editor = axNode("AXTextArea", rect(0.4, 0.1, 0.6, 0.9), {
    value: "Argent spike\nbody",
    focused: true,
  });
  const pinned = axNode("AXCheckBox", rect(0.05, 0.2, 0.2, 0.05), { title: "Pinned", value: "1" });
  const secret = axNode("AXTextField", rect(0.05, 0.3, 0.2, 0.05), {
    subrole: "AXSecureTextField",
    secure: true,
    description: "Password",
  });
  const offWindow = {
    role: "AXButton",
    title: "Other",
    normalizedFrame: rect(1.5, 0.2, 0.2, 0.05),
  };
  const window = axNode(
    "AXWindow",
    rect(0, 0, 1, 1),
    { title: "Notes", subrole: "AXStandardWindow" },
    [
      axNode("AXButton", rect(0.3, 0.02, 0.05, 0.05), { description: "New Note", enabled: false }),
      pinned,
      secret,
      editor,
      offWindow,
    ]
  );
  return {
    source: "accessibility",
    truncated: false,
    unreachableCount: 0,
    nodeCount: 6,
    referenceFrame: { x: 120, y: 80, width: 900, height: 600 },
    windows: [{ number: 0, kind: "window", root: window }],
  };
}

function walk(node: DescribeNode, out: DescribeNode[] = []): DescribeNode[] {
  out.push(node);
  for (const child of node.children) walk(child, out);
  return out;
}

describe("macOS describe of an app read from outside its process", () => {
  it("maps the helper's tree onto the describe contract", async () => {
    const read = await readMacosTree(fakeMacosLibrary({ trees: [desktopTree()] }).api);
    const data = projectMacosDescribeTree(read);
    const byRole = (role: string) => walk(data.tree).filter((n) => n.role === role);

    expect(byRole("AXWindow")[0]).toMatchObject({ label: "Notes" });
    expect(byRole("AXTextArea")[0]).toMatchObject({
      value: "Argent spike\nbody",
      focused: true,
      clickable: true,
      frame: rect(0.4, 0.1, 0.6, 0.9),
    });
    expect(byRole("AXCheckBox")[0]).toMatchObject({
      label: "Pinned",
      checkable: true,
      checked: true,
    });
    const secret = byRole("AXTextField")[0]!;
    expect(secret).toMatchObject({ label: "Password", password: true });
    expect(secret.value).toBeUndefined();
    expect(byRole("AXButton")).toEqual([
      expect.objectContaining({ label: "New Note", disabled: true }),
    ]);
    expect(data.hint).toContain("1 element(s) lie outside the app window");
  });
});

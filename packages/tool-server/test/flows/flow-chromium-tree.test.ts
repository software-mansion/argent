import { describe, it, expect } from "vitest";
import type { Registry } from "@argent/registry";
import {
  adaptChromiumTreeForFlows,
  queryChromiumTree,
} from "../../src/tools/flows/flow-chromium-tree";
import { resolveDevice } from "../../src/utils/device-info";
import { assertText, evaluateCondition, findAll } from "../../src/utils/ui-tree-match";
import type { DescribeNode } from "../../src/tools/describe/contract";
import { DESCRIBE_DOM_SCRIPT } from "../../src/tools/describe/platforms/chromium";

const FULL = { x: 0, y: 0, width: 1, height: 1 };

function el(partial: Partial<DescribeNode>): DescribeNode {
  return { role: "div", frame: FULL, children: [], ...partial } as DescribeNode;
}

// A screen shaped like the CDP DOM walker's output for an RN-web app: a
// testID'd log container whose lines are child text nodes, a labelled button,
// a password input, and a row scrolled off-viewport (frame clamped to zero
// area by the walker).
function screen(): DescribeNode {
  return el({
    role: "html",
    children: [
      el({
        identifier: "log-box",
        frame: { x: 0.02, y: 0.68, width: 0.96, height: 0.2 },
        children: [
          el({ value: "Event log", frame: { x: 0.03, y: 0.7, width: 0.94, height: 0.02 } }),
          el({
            value: "[15:06:21] outer tap gesture",
            frame: { x: 0.03, y: 0.73, width: 0.94, height: 0.02 },
          }),
        ],
      }),
      el({
        role: "button",
        clickable: true,
        frame: { x: 0.45, y: 0.3, width: 0.09, height: 0.04 },
        children: [
          el({ value: "Clear logs", frame: { x: 0.45, y: 0.3, width: 0.09, height: 0.04 } }),
        ],
      }),
      el({
        role: "input",
        identifier: "pw",
        password: true,
        label: "Enter password",
        frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.04 },
      }),
      el({ value: "Below the fold", frame: { x: 0.03, y: 1, width: 0.94, height: 0 } }),
    ],
  });
}

describe("adaptChromiumTreeForFlows", () => {
  it("hoists descendant text onto an identified container for text asserts", () => {
    const tree = adaptChromiumTreeForFlows(screen());
    const matches = findAll(tree, { identifier: "log-box" });
    expect(matches).toHaveLength(1);
    expect(assertText(matches[0]!)).toContain("outer tap gesture");
    expect(evaluateCondition("text", "outer tap gesture", matches, "contains")).toBe(true);
  });

  it("scopes hoisted text to the nearest identified ancestor", () => {
    const tree = adaptChromiumTreeForFlows(screen());
    // log-box shields its lines: the root/screen must not swallow them, and
    // sibling containers must not see them.
    const button = findAll(tree, { role: "button" }).find((n) => n.clickable);
    expect(button).toBeDefined();
    expect(assertText(button!)).not.toContain("outer tap gesture");
  });

  it("keeps selector targeting on child text (tap by text still resolves)", () => {
    const tree = adaptChromiumTreeForFlows(screen());
    const matches = findAll(tree, { text: "Clear logs" });
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0]!.frame.height).toBeGreaterThan(0);
  });

  it("never hoists text from zero-area (off-viewport) nodes", () => {
    const tree = adaptChromiumTreeForFlows(screen());
    const walk = (n: DescribeNode): string[] => [n.subtreeText ?? "", ...n.children.flatMap(walk)];
    expect(walk(tree).join(" ")).not.toContain("Below the fold");
  });

  it("shields a password field's text from bubbling upward", () => {
    const inner = el({
      identifier: "form",
      frame: { x: 0, y: 0, width: 1, height: 0.5 },
      children: [
        el({
          role: "input",
          password: true,
          label: "hunter2",
          frame: { x: 0, y: 0.1, width: 1, height: 0.05 },
        }),
      ],
    });
    const tree = adaptChromiumTreeForFlows(el({ role: "html", children: [inner] }));
    const form = findAll(tree, { identifier: "form" });
    expect(form).toHaveLength(1);
    expect(assertText(form[0]!)).not.toContain("hunter2");
  });

  it("redacts a password leaf's label so a failing assert can't echo the secret", () => {
    // The walker never reads a password's value into the label, but the leaf
    // redacts too (defense in depth, mirroring the Android adapter's
    // `[password]` placeholder) — assertReason echoes a leaf's text verbatim.
    const tree = adaptChromiumTreeForFlows(
      el({
        role: "html",
        children: [
          el({
            role: "input",
            identifier: "pw",
            password: true,
            label: "hunter2",
            frame: { x: 0.1, y: 0.1, width: 0.5, height: 0.04 },
          }),
        ],
      })
    );
    const pw = findAll(tree, { identifier: "pw" });
    expect(pw).toHaveLength(1);
    expect(pw[0]!.label).toBe("[password]");
    expect(assertText(pw[0]!)).not.toContain("hunter2");
  });

  it("reads an empty password input as [password], also when labelled, so '^$' fails on it", () => {
    // The walker gives an empty, unlabelled password input no text at all.
    const frame = { x: 0.1, y: 0.1, width: 0.5, height: 0.04 };
    const tree = adaptChromiumTreeForFlows(
      el({
        role: "html",
        children: [
          el({ role: "input", identifier: "pw", password: true, clickable: true, frame }),
          el({
            role: "input",
            identifier: "pw-labelled",
            label: "Password",
            password: true,
            clickable: true,
            frame,
          }),
        ],
      })
    );
    const pw = findAll(tree, { identifier: "pw" });
    expect(pw[0]!.label).toBe("[password]");
    expect(evaluateCondition("text", "^$", pw, "matches")).toBe(false);
    expect(assertText(findAll(tree, { identifier: "pw-labelled" })[0]!)).toBe("[password]");
  });

  // Documented in reference/e2e-yaml.mdx.
  it("reads a container whose text is all in identified, password or off-screen children as empty, so '^$' passes", () => {
    const row = { x: 0.1, y: 0.1, width: 0.5, height: 0.04 };
    const tree = adaptChromiumTreeForFlows(
      el({
        role: "html",
        children: [
          el({
            identifier: "box",
            frame: row,
            children: [el({ identifier: "msg", value: "Hi", frame: row })],
          }),
          el({ identifier: "plain", frame: row, children: [el({ value: "Hi", frame: row })] }),
          el({
            identifier: "form",
            frame: row,
            children: [
              el({ role: "input", label: "Password", password: true, clickable: true, frame: row }),
            ],
          }),
          el({
            identifier: "offscreen",
            frame: row,
            children: [el({ value: "Hi", frame: { x: 0, y: 0, width: 0, height: 0 } })],
          }),
        ],
      })
    );
    const emptyPasses = (id: string) =>
      evaluateCondition("text", "^$", findAll(tree, { identifier: id }), "matches");
    expect(emptyPasses("box")).toBe(true);
    expect(emptyPasses("plain")).toBe(false);
    expect(emptyPasses("form")).toBe(true);
    expect(emptyPasses("offscreen")).toBe(true);
  });

  it("never emits the root as a leaf, even when <html> carries an identifier", () => {
    // The walker reads id/data-testid off every element including <html>; the
    // iOS/Android adapters iterate children only and never project their root.
    // A projected root would be a full-screen leaf shielding the whole page's
    // text, so a broad assert could pass spuriously.
    const root = screen();
    root.identifier = "app-root";
    const tree = adaptChromiumTreeForFlows(root);
    expect(findAll(tree, { identifier: "app-root" })).toHaveLength(0);
    // The root's descendants still flatten normally.
    expect(findAll(tree, { identifier: "log-box" })).toHaveLength(1);
  });

  it("gives no leaf to a zero-area child of an identified container, nor its text", () => {
    const tree = adaptChromiumTreeForFlows(
      el({
        role: "html",
        children: [
          el({
            identifier: "list",
            frame: { x: 0, y: 0, width: 1, height: 0.5 },
            children: [
              el({ value: "Shown row", frame: { x: 0, y: 0.1, width: 1, height: 0.05 } }),
              // Scrolled out of the list: the walker gives it a zero-area frame.
              el({
                identifier: "gone",
                value: "Clipped row",
                frame: { x: 0, y: 0.5, width: 1, height: 0 },
              }),
            ],
          }),
        ],
      })
    );
    expect(findAll(tree, { identifier: "gone" })).toHaveLength(0);
    const list = findAll(tree, { identifier: "list" })[0]!;
    expect(list.subtreeText).toBe("Shown row");
  });

  it("names the walker's cover on the leaf and keeps the raw cover off the tree", () => {
    const covered = (cover: Record<string, string>) =>
      el({
        role: "button",
        identifier: "under",
        clickable: true,
        frame: { x: 0.1, y: 0.1, width: 0.2, height: 0.1 },
        cover,
      } as Partial<DescribeNode>);
    const tree = adaptChromiumTreeForFlows(
      el({
        role: "html",
        children: [
          covered({ role: "menuitem", label: "Rename" }),
          el({ identifier: "free", frame: { x: 0.5, y: 0.1, width: 0.2, height: 0.1 } }),
        ],
      })
    );
    const under = findAll(tree, { identifier: "under" })[0]!;
    expect(under.coveredBy).toBe('menuitem "Rename"');
    expect(JSON.stringify(tree)).not.toContain('"cover"');
    expect(findAll(tree, { identifier: "free" })[0]!.coveredBy).toBeUndefined();
    expect(evaluateCondition("visible", undefined, [under])).toBe(false);
    const long = adaptChromiumTreeForFlows(
      el({
        role: "html",
        children: [covered({ role: "dialog", label: "x".repeat(41), identifier: "dlg" })],
      })
    );
    expect(findAll(long, { identifier: "under" })[0]!.coveredBy).toBe(
      `dialog "${"x".repeat(40)}..." id=dlg`
    );
  });

  it("hoists no text of a covered element onto its container, and the element keeps it", () => {
    const tree = adaptChromiumTreeForFlows(
      el({
        role: "html",
        children: [
          el({
            identifier: "card",
            frame: { x: 0, y: 0, width: 0.5, height: 0.4 },
            children: [
              el({
                role: "span",
                label: "Row Alpha",
                frame: { x: 0, y: 0, width: 0.2, height: 0.05 },
                cover: { role: "status", identifier: "toast" },
              } as Partial<DescribeNode>),
              el({
                role: "span",
                label: "Row Beta",
                frame: { x: 0, y: 0.1, width: 0.2, height: 0.05 },
              }),
            ],
          }),
        ],
      })
    );
    expect(findAll(tree, { identifier: "card" })[0]!.subtreeText).toBe("Row Beta");
    expect(findAll(tree, { text: "Row Alpha" })[0]!.coveredBy).toBe("status id=toast");
  });

  it("drops pure scaffolding but keeps addressable descendants", () => {
    const tree = adaptChromiumTreeForFlows(screen());
    // Root wrapper: flat leaves under one synthetic Screen node.
    expect(tree.role).toBe("Screen");
    for (const child of tree.children) {
      expect(child.children).toHaveLength(0);
      expect(Boolean(child.identifier || child.label || child.value || child.clickable)).toBe(true);
    }
  });
});

describe("queryChromiumTree", () => {
  const registry = (payload: Record<string, unknown>) =>
    ({
      resolveService: async () => ({
        refreshViewport: async () => ({ width: 1000, height: 1000 }),
        cdp: { send: async () => ({ result: { value: JSON.stringify(payload) } }) },
      }),
    }) as unknown as Registry;
  const device = resolveDevice("chromium-cdp-9222");

  it.each([
    ["the node budget", { truncated: true }],
    ["the depth limit", { depthCut: true }],
  ])("flags a walk cut at %s truncated", async (_name, cut) => {
    const data = await queryChromiumTree(registry({ tree: screen(), ...cut }), device);
    expect(data.truncated).toBe(true);
  });

  it("reads covers and the states; describe reads neither", async () => {
    const sent: string[] = [];
    const reg = {
      resolveService: async () => ({
        refreshViewport: async () => ({ width: 1000, height: 1000 }),
        cdp: {
          send: async (_method: string, params: { expression?: string }) => {
            if (params.expression) sent.push(params.expression);
            return { result: { value: JSON.stringify({ tree: screen() }) } };
          },
        },
      }),
    } as unknown as Registry;
    await queryChromiumTree(reg, device);
    expect(sent.join("\n")).toContain("const HIT_TEST = true;");
    expect(sent.join("\n")).toContain("const STATES = true;");
    expect(DESCRIBE_DOM_SCRIPT).toContain("const HIT_TEST = false;");
    expect(DESCRIBE_DOM_SCRIPT).toContain("const STATES = false;");
  });

  it("sets no truncated on a whole walk", async () => {
    const data = await queryChromiumTree(
      registry({ tree: screen(), truncated: false, depthCut: false }),
      device
    );
    expect("truncated" in data).toBe(false);
  });

  it("carries a cut element's mark to its leaf, also with no hoisted text", () => {
    const tree = adaptChromiumTreeForFlows(
      el({
        role: "html",
        cutInside: true,
        children: [
          el({
            identifier: "box",
            cutInside: true,
            frame: { x: 0, y: 0.5, width: 1, height: 0.2 },
            children: [el({ value: "Alpha", frame: { x: 0, y: 0.55, width: 1, height: 0.05 } })],
          }),
          // Marked with no hoisted text: the cut dropped all the text of its children.
          el({
            identifier: "own",
            label: "Total",
            cutInside: true,
            frame: { x: 0, y: 0.8, width: 1, height: 0.1 },
          }),
          el({
            identifier: "whole",
            frame: { x: 0, y: 0.2, width: 1, height: 0.2 },
            children: [el({ value: "Beta", frame: { x: 0, y: 0.25, width: 1, height: 0.05 } })],
          }),
        ],
      })
    );
    const leaf = (id: string) => findAll(tree, { identifier: id })[0]!;
    expect(leaf("box")).toMatchObject({ subtreeText: "Alpha", cutInside: true });
    expect(leaf("own")).toMatchObject({ cutInside: true });
    expect(leaf("own").subtreeText).toBeUndefined();
    expect(leaf("whole").cutInside).toBeUndefined();
  });
});

import { describe, expect, it } from "vitest";
import type { DescribeNode } from "../src/tools/describe/contract";
import {
  MACOS_FALLBACK_HINT,
  MACOS_JUDGING_LIMITS,
  MACOS_LOCKED_HINT,
  MACOS_MINIMIZED_HINT,
  describeMacos,
  projectMacosDescribeTree,
  readMacosTree,
} from "../src/tools/describe/platforms/macos";
import {
  adaptMacosTreeForFlows,
  describeMacosForJudging,
  queryMacosTree,
} from "../src/tools/flows/flow-macos-tree";
import { fetchFlowTree } from "../src/tools/flows/flow-tree";
import { resolveDevice } from "../src/utils/device-info";
import {
  assertText,
  evaluateCondition,
  findAll,
  firstInReadingOrder,
  selectorToFrame,
  selectorToNode,
  type Selector,
} from "../src/utils/ui-tree-match";
import { useMacosAppsFlag } from "./helpers/macos-apps-flag";
import {
  MACOS_DEVICE_ID,
  axNode,
  fakeMacosLibrary,
  findWireNode,
  isUnitFrame,
  macosRegistry,
  probeTree,
  probeWeb,
  rect,
  webTree,
  windowRoot,
} from "./helpers/macos-tree-fixture";

useMacosAppsFlag();

type Json = Record<string, unknown>;
type LibraryOpts = Parameters<typeof fakeMacosLibrary>[0];

/** The `describe` tree and the flow tree of one read. */
async function bothTrees(opts: LibraryOpts = {}) {
  const read = await readMacosTree(fakeMacosLibrary(opts).api);
  // The flow tree first: building it must leave the describe tree unchanged.
  const flow = adaptMacosTreeForFlows(read);
  const described = projectMacosDescribeTree(read);
  return { read, described, describe: described.tree, flow };
}

async function flowTree(opts: LibraryOpts = {}): Promise<DescribeNode> {
  return (await bothTrees(opts)).flow;
}

function walk(node: DescribeNode, out: DescribeNode[] = []): DescribeNode[] {
  out.push(node);
  for (const c of node.children) walk(c, out);
  return out;
}

function leaf(tree: DescribeNode, pred: (n: DescribeNode) => boolean): DescribeNode | undefined {
  return tree.children.find(pred);
}

const byId = (id: string) => (n: DescribeNode) => n.identifier === id;
const byText = (text: string) => (n: DescribeNode) => n.label === text || n.value === text;
const byWireId = (id: string) => (n: Json) => n.identifier === id;
const ROWS_1_TO_8 = "row 1 row 2 row 3 row 4 row 5 row 6 row 7 row 8";

describe("macOS flow tree projection", () => {
  it("is a flat list of on-screen leaves under one Screen root", async () => {
    const tree = await flowTree();
    expect(tree.role).toBe("Screen");
    expect(tree.children.length).toBeGreaterThan(20);
    for (const n of tree.children) {
      expect(n.children).toEqual([]);
      expect(isUnitFrame(n.frame), JSON.stringify(n)).toBe(true);
      expect(n.frame.width * n.frame.height).toBeGreaterThan(0);
    }
  });

  it("keeps only addressable leaves, never a window, scroll bar or bare group", async () => {
    const tree = await flowTree();
    for (const n of tree.children) {
      expect(
        Boolean(n.identifier || n.label || n.value || n.clickable || n.focused),
        JSON.stringify(n)
      ).toBe(true);
      expect(["AXWindow", "AXScrollBar", "AXValueIndicator"]).not.toContain(n.role);
    }
    // The web view's group has no label: scaffolding, its items are the leaves.
    expect(leaf(tree, (n) => n.role === "AXGroup" && !n.identifier && !n.label)).toBeUndefined();
    expect(leaf(tree, byId("web-button"))).toMatchObject({ role: "AXButton" });
    // A scroll bar's position does not hoist into the scroll area's text.
    expect(leaf(tree, byId("appkit.scroll"))!.subtreeText).toBeUndefined();
  });

  it("never makes a leaf of a scroll bar's page and arrow buttons", async () => {
    const tree = await flowTree();
    // The window's close button is the only unlabelled, unidentified button.
    const bare = tree.children.filter((n) => n.role === "AXButton" && !n.label && !n.identifier);
    expect(bare).toHaveLength(1);
    expect(bare[0]!.frame.y).toBeLessThan(0.05);
  });

  it("keeps a visible child of a zero-area group, as describe does", async () => {
    const tree = probeTree();
    (windowRoot(tree).children as Json[]).push(
      axNode("AXGroup", rect(-0.5, -0.375, 0, 0), {}, [
        axNode("AXButton", rect(0.2, 0.2, 0.1, 0.1), { title: "Zero group OK" }),
      ])
    );
    const { describe, flow } = await bothTrees({ trees: [tree] });
    expect(leaf(flow, byText("Zero group OK"))).toBeDefined();
    expect(JSON.stringify(describe)).toContain("Zero group OK");
  });

  it("gives a web container and an RN View container the text below them, for text checks", async () => {
    const { describe, flow } = await bothTrees();
    // A container is not named by its children's text; `fullText` holds all
    // of it, past the 80 characters of the library's `text`.
    const summary = leaf(flow, byId("web-summary"))!;
    expect(summary.label).toBeUndefined();
    expect(assertText(summary)).toContain("TOTAL 42");
    expect(
      evaluateCondition("text", "TOTAL 42", findAll(flow, { identifier: "web-summary" }))
    ).toBe(true);
    // An RN View testID with no text of its own: its children's text.
    const box = leaf(flow, byId("rn.box"))!;
    expect(box.label).toBeUndefined();
    expect(assertText(box)).toBe("Box title Box body");
    // describe leaves subtreeText unset (contract.ts), also after the flow tree
    // was built from the same read.
    expect(JSON.stringify(describe)).not.toContain("subtreeText");
    // A plain leaf whose text is all it has gets no subtreeText of its own.
    expect(leaf(flow, byId("web-button"))!.subtreeText).toBeUndefined();
  });

  it("names a field by its placeholder, never by the start of its value", async () => {
    const swift = probeTree();
    const swiftField = findWireNode(windowRoot(swift), byWireId("swift.field"))!;
    delete swiftField.description;
    swiftField.placeholder = "Email";
    expect(leaf(await flowTree({ trees: [swift] }), byId("swift.field"))!.label).toBe("Email");
    const tree = await flowTree();
    const value = "A".repeat(50) + " " + "B".repeat(49);
    expect(leaf(tree, byId("web-notes"))).toMatchObject({
      role: "AXTextArea",
      label: "Notes",
      value,
    });
    const matches = findAll(tree, { identifier: "web-notes" });
    expect(evaluateCondition("text", `Notes ${value}`, matches, "equals")).toBe(true);
    expect(evaluateCondition("text", value, matches, "contains")).toBe(true);
    // An aria-label wins over the placeholder.
    const web = probeWeb();
    const notes = (web.items as Json[]).find((i) => i.testid === "web-notes")!;
    notes.label = "Order notes";
    expect(leaf(await flowTree({ web }), byId("web-notes"))!.label).toBe("Order notes");
    // With neither, the field has no label, and `equals` holds on its value.
    notes.label = "";
    notes.placeholder = "";
    const bare = await flowTree({ web });
    expect(leaf(bare, byId("web-notes"))!.label).toBeUndefined();
    expect(
      evaluateCondition("text", value, findAll(bare, { identifier: "web-notes" }), "equals")
    ).toBe(true);
  });

  it("reads a paragraph of a web editor, not the editor, for a selector of the paragraph's text", async () => {
    const alpha = "Alpha paragraph ends on a third line";
    const beta = "Beta paragraph is short";
    const para = (text: string, y: number) => ({
      tag: "p",
      text,
      ownText: text,
      normalizedFrame: rect(0.12, y, 0.4, 0.04),
    });
    const web = webTree([
      {
        role: "textbox",
        multiline: true,
        id: "ed",
        text: `${alpha} ${beta}`,
        normalizedFrame: rect(0.1, 0.6, 0.5, 0.12),
      },
      para(alpha, 0.61),
      para(beta, 0.66),
    ]);
    const tree = await flowTree({ web });
    const check = (selector: Selector, expected: string, mode: "equals" | "contains") =>
      evaluateCondition("text", expected, findAll(tree, selector), mode, true);
    expect(check({ text: "Beta paragraph" }, beta, "equals")).toBe(true);
    expect(check({ text: "Beta paragraph" }, "third line", "contains")).toBe(false);
    expect(check({ identifier: "ed" }, `${alpha} ${beta}`, "equals")).toBe(true);
    expect(check({ role: "AXTextArea", text: "Beta" }, "third line", "contains")).toBe(true);
  });

  it("reads a search field, not the button inside it, for a selector of the field's label", () => {
    const field: DescribeNode = {
      role: "AXTextField",
      label: "Search",
      value: "query1",
      clickable: true,
      frame: { x: 0.03, y: 0.08, width: 0.41, height: 0.04 },
      children: [],
    };
    const button: DescribeNode = {
      role: "AXButton",
      label: "Search",
      clickable: true,
      frame: { x: 0.036, y: 0.082, width: 0.033, height: 0.036 },
      children: [],
    };
    expect(evaluateCondition("text", "query1", [field, button], "contains", true)).toBe(true);
  });

  it("reads collected text with whitespace runs as single spaces", async () => {
    const tree = await flowTree();
    const address = findAll(tree, { identifier: "web-address" });
    expect(assertText(address[0]!)).toBe("Line one Line two");
    expect(evaluateCondition("text", "one Line two", address, "contains")).toBe(true);
    const views = probeTree();
    (views.extraViews as Json[]).find((v) => v.identifier === "rn.box")!.subtreeText =
      "Box title\n  Box body";
    const flat = await flowTree({ trees: [views] });
    expect(
      evaluateCondition(
        "text",
        "title Box body",
        findAll(flat, { identifier: "rn.box" }),
        "contains"
      )
    ).toBe(true);
  });

  it("carries input focus for the type step, native and web, but never on the window", async () => {
    const focused = (tree: DescribeNode) =>
      tree.children.filter((n) => n.focused).map((n) => n.identifier);
    expect(focused(await flowTree())).toEqual(["appkit.field"]);
    // SwiftUI reports every List row and cell focused.
    const list = probeTree();
    for (const role of ["AXRow", "AXCell"]) {
      findWireNode(windowRoot(list), (n) => n.role === role)!.focused = true;
    }
    expect(focused(await flowTree({ trees: [list] }))).toEqual(["appkit.field"]);
    const web = probeWeb();
    (web.items as Json[]).find((i) => i.testid === "web-input")!.focused = true;
    expect(focused(await flowTree({ web }))).toEqual(["appkit.field", "web-input"]);
  });

  it("lists a container after its children, where describe lists it before them", async () => {
    const { describe, flow } = await bothTrees();
    const rowIndex = flow.children.findIndex(
      (n) => n.role === "AXRow" && n.subtreeText === "row 1"
    );
    const textIndex = flow.children.findIndex((n) => n.value === "row 1");
    expect(textIndex).toBeGreaterThanOrEqual(0);
    expect(rowIndex).toBeGreaterThan(textIndex);
    const nested = walk(describe);
    const dRow = nested.findIndex(
      (n) =>
        n.role === "AXRow" && n.children.some((c) => c.children.some((t) => t.value === "row 1"))
    );
    expect(dRow).toBeLessThan(nested.findIndex((n) => n.value === "row 1"));
  });

  describe("web items are named as a browser names them", () => {
    const item = (attrs: Json) => ({ normalizedFrame: rect(0.1, 0.6, 0.2, 0.05), ...attrs });
    const text = (tag: string, t: string) => item({ tag, text: t, ownText: t });
    // <li data-testid="row-1"><span>Title</span><button>Edit</button></li>
    const row = [
      item({ tag: "li", testid: "row-1", text: "Title Edit" }),
      text("span", "Title"),
      item({ tag: "button", type: "submit", value: "", text: "Edit", ownText: "Edit" }),
    ];
    // <div id="root"><span>Status: OK</span><p>Error log is empty</p></div>
    const page = [
      item({ id: "root", text: "Status: OK Error log is empty" }),
      text("span", "Status: OK"),
      text("p", "Error log is empty"),
    ];
    const save = [{ role: "AXButton", label: "Save" }];

    it.each<[string, Json[], Selector, Array<Partial<DescribeNode>>]>([
      [
        "a list row's child, not the row",
        row,
        { text: "Edit" },
        [{ role: "AXButton", label: "Edit" }],
      ],
      [
        "the row, a group with its children's text",
        row,
        { identifier: "row-1" },
        [{ role: "AXGroup", subtreeText: "Title Edit" }],
      ],
      [
        "a page root's child, not the root",
        page,
        { text: "Status" },
        [{ role: "AXStaticText", label: "Status: OK" }],
      ],
      [
        "<button><span>Save</span></button> by its content",
        [item({ tag: "button", type: "submit", value: "", text: "Save" }), text("span", "Save")],
        { role: "button", text: "Save" },
        save,
      ],
      [
        '<div role="button"><div>Save</div></div> (a react-native-web Pressable) by its content',
        [item({ role: "button", text: "Save" }), text("div", "Save")],
        { role: "button", text: "Save" },
        save,
      ],
      [
        "a heading with inline markup by its content",
        [item({ tag: "h2", text: "Billing details", ownText: "details" })],
        { text: "Billing details" },
        [{ role: "AXStaticText", label: "Billing details" }],
      ],
      [
        "a table cell by its content",
        [item({ tag: "td", text: "42 EUR" })],
        { text: "42 EUR" },
        [{ role: "AXStaticText", label: "42 EUR" }],
      ],
      [
        "a paragraph as static text",
        [text("p", "Paragraph text")],
        { text: "Paragraph" },
        [{ role: "AXStaticText", label: "Paragraph text" }],
      ],
      [
        "a span with an id as static text",
        [item({ tag: "span", id: "status", text: "Ready", ownText: "Ready" })],
        { role: "statictext", text: "Ready" },
        [{ role: "AXStaticText", label: "Ready" }],
      ],
      [
        "an element with only an id as a group",
        [item({ id: "anchor" })],
        { identifier: "anchor" },
        [{ role: "AXGroup" }],
      ],
    ])("matches %s", async (_name, items, selector, expected) => {
      const flow = await flowTree({ web: webTree(items) });
      const matches = findAll(flow, selector);
      expect(matches.map(({ role, label, subtreeText }) => ({ role, label, subtreeText }))).toEqual(
        expected
      );
    });
  });
});

describe("macOS describe and flow trees of one read", () => {
  it("drops rows the scroll view hides even where they still fall inside the window", async () => {
    const { describe, flow } = await bothTrees();
    for (const tree of [describe, flow]) {
      const shown = new Set(walk(tree).map((n) => n.value));
      for (let i = 1; i <= 30; i++) expect(shown.has(`row ${i}`), `row ${i}`).toBe(i <= 8);
      // A partly visible row resolves to its visible part, so a tap lands on it.
      const scroll = findAll(tree, { identifier: "appkit.scroll" })[0]!;
      const row8 = walk(tree).find((n) => n.value === "row 8")!;
      expect(row8.frame.y + row8.frame.height).toBeCloseTo(scroll.frame.y + scroll.frame.height, 6);
      // The web view clips its page the same way.
      expect(findAll(tree, { identifier: "web-row-hidden" })).toEqual([]);
    }
    expect(findAll(flow, { text: "Hidden row" })).toEqual([]);
    // describe counts what each scroller hides; the flow tree hoists what shows.
    expect(walk(describe).find(byId("appkit.scroll"))!.scrollHidden).toBe(22);
    expect(walk(describe).find((n) => n.children.some(byId("web-button")))!.scrollHidden).toBe(1);
    expect(assertText(leaf(flow, byId("appkit.table"))!)).toBe(ROWS_1_TO_8);
    // The library counts the rows it left out and the items the page itself hides.
    const scrolled = probeTree();
    findWireNode(windowRoot(scrolled), byWireId("appkit.table"))!.scrolledOutRows = 1970;
    const counted = (await bothTrees({ trees: [scrolled], web: { ...probeWeb(), hidden: 2 } }))
      .describe;
    expect(walk(counted).find(byId("appkit.scroll"))!.scrollHidden).toBe(1992);
    expect(walk(counted).find((n) => n.children.some(byId("web-button")))!.scrollHidden).toBe(3);
  });

  it("marks the row a scroll area cuts in the flow tree only", async () => {
    const { describe, flow } = await bothTrees();
    // Row 8 (0.4935-0.5185) crosses the bottom edge of appkit.scroll (0.269-0.5063).
    const row8 = leaf(flow, byText("row 8"))!;
    expect(row8).toMatchObject({
      clipBounds: { y: expect.closeTo(0.269, 6), height: expect.closeTo(0.2373, 6) },
      // At the center of the scroll area.
      clipAnchors: { y: { x: expect.closeTo(0.244, 6), y: expect.closeTo(0.38765, 6) } },
    });
    // Row 4 shows whole, clear of both edges along y.
    expect(leaf(flow, byText("row 4"))!.clipAnchors?.y).toBeUndefined();
    // Outside every scroll area.
    expect(leaf(flow, byId("appkit.button"))!.clipBounds).toBeUndefined();
    const described = JSON.stringify(describe);
    expect(described).toContain('"row 8"');
    expect(described).not.toMatch(/clipBounds|clipAnchors|scrollWindow/);
  });

  it("counts what a dropped scroll area hides in the scroller around it", async () => {
    const tree = probeTree();
    const group = findWireNode(windowRoot(tree), byWireId("settings.scroll"))!.children as Json[];
    // Below the settings pane: dropped, with the 5 rows the library left out.
    (group[0]!.children as Json[]).push(
      axNode("AXScrollArea", rect(0.5, 0.45, 0.2, 0.05), { scrolledOutRows: 5 })
    );
    const { describe } = await bothTrees({ trees: [tree] });
    expect(walk(describe).find(byId("settings.scroll"))!.scrollHidden).toBe(5);
  });

  it("lifts an open combo box list out of the scroll area it was opened in", async () => {
    const tree = probeTree();
    const items = ["Apple", "Banana", "Cherry"].map((value, i) =>
      axNode("AXTextField", rect(0.511, 0.3228 + i * 0.0348, 0.167, 0.0348), { value })
    );
    const list = axNode("AXScrollArea", rect(0.511, 0.3228, 0.167, 0.1044), {}, [
      axNode("AXList", rect(0.511, 0.3228, 0.167, 0.1044), {}, items),
    ]);
    const combo = axNode("AXComboBox", rect(0.511, 0.285, 0.133, 0.038), {}, [list]);
    (findWireNode(windowRoot(tree), byWireId("settings.scroll"))!.children as Json[]).push(combo);
    const { describe, flow } = await bothTrees({ trees: [tree] });
    // "Cherry" lies below the settings scroll view, still inside the window.
    expect(walk(describe).find(byText("Cherry"))).toBeDefined();
    expect(
      walk(walk(describe).find(byId("settings.scroll"))!).find(byText("Cherry"))
    ).toBeUndefined();
    expect(leaf(flow, byText("Cherry"))).toMatchObject({ role: "AXTextField", layer: 100 });
  });

  it("lifts an open menu out of the scroll area it was opened in", async () => {
    const { describe, flow } = await bothTrees();
    // "Purple" lies below the settings scroll view, still inside the window.
    const menu = describe.children.find((n) => n.role === "AXMenu")!;
    expect(walk(menu).find(byText("Purple"))).toMatchObject({
      role: "AXMenuItem",
      clickable: true,
    });
    expect(
      walk(walk(describe).find(byId("settings.scroll"))!).find(byText("Purple"))
    ).toBeUndefined();
    expect(leaf(flow, byText("Purple"))).toMatchObject({ role: "AXMenuItem" });
  });

  it("picks the match in an open menu, alert or sheet over the same-named control behind it", async () => {
    const tree = probeTree();
    // The controls behind are smaller and read first, so without the stacking they would win.
    (windowRoot(tree).children as Json[]).push(
      axNode("AXButton", rect(0.3, 0.2, 0.1, 0.02), {
        identifier: "win.delete",
        title: "Delete item",
      }),
      axNode("AXButton", rect(0.7, 0.2, 0.05, 0.02), { identifier: "win.done", title: "Done" }),
      axNode("AXSheet", rect(0.3, 0.3, 0.4, 0.3), {}, [
        axNode("AXButton", rect(0.43, 0.53, 0.13, 0.04), {
          identifier: "sheet.done",
          title: "Done",
        }),
        axNode("AXButton", rect(0.31, 0.31, 0.05, 0.02), {
          identifier: "sheet.cancel",
          title: "Cancel",
        }),
        axNode("AXButton", rect(0.31, 0.56, 0.05, 0.02), {
          identifier: "sheet.apply",
          title: "Apply",
        }),
        // An alert over the sheet.
        axNode("AXSheet", rect(0.4, 0.35, 0.2, 0.15), {}, [
          axNode("AXButton", rect(0.42, 0.45, 0.07, 0.03), {
            identifier: "alert.cancel",
            title: "Cancel",
          }),
          axNode("AXButton", rect(0.5, 0.45, 0.08, 0.03), {
            identifier: "alert.delete",
            title: "Delete item",
          }),
        ]),
      ])
    );
    // An app-modal alert window over the window with the sheet.
    (tree.windows as Json[]).push({
      kind: "alert",
      root: axNode("AXWindow", rect(0.6, 0.62, 0.3, 0.2), {}, [
        axNode("AXButton", rect(0.75, 0.75, 0.1, 0.04), {
          identifier: "modal.apply",
          title: "Apply",
        }),
      ]),
    });
    (tree.windows as Json[]).push({
      kind: "menu",
      root: axNode("AXMenu", rect(0.15, 0.14, 0.26, 0.09), {}, [
        axNode("AXMenuItem", rect(0.15, 0.19, 0.26, 0.04), {
          identifier: "ctx.delete",
          title: "Delete item",
        }),
      ]),
    });
    const { describe, flow } = await bothTrees({ trees: [tree] });
    for (const t of [describe, flow]) {
      const frame = (id: string) => findAll(t, { identifier: id })[0]!.frame;
      expect(selectorToFrame(t, { text: "Delete item" })).toEqual(frame("ctx.delete"));
      expect(selectorToFrame(t, { text: "Done" })).toEqual(frame("sheet.done"));
      expect(firstInReadingOrder(findAll(t, { text: "Done" }))?.identifier).toBe("sheet.done");
      expect(selectorToFrame(t, { text: "Cancel" })).toEqual(frame("alert.cancel"));
      expect(firstInReadingOrder(findAll(t, { text: "Cancel" }))?.identifier).toBe("alert.cancel");
      expect(selectorToFrame(t, { text: "Apply" })).toEqual(frame("modal.apply"));
    }
  });

  it("adds the identified views on screen, and drops what lies outside the window", async () => {
    const views = probeTree();
    // A canvas or a chart: a view with no text, which the tree must not take for text.
    (views.extraViews as Json[]).push({
      identifier: "lab.canvas",
      text: "",
      visibleNormalizedFrame: rect(0.4, 0.886, 0.1, 0.063),
    });
    const { described, describe, flow } = await bothTrees({ trees: [views] });
    for (const tree of [describe, flow]) {
      expect(findAll(tree, { identifier: "rn.text" })).toEqual([
        expect.objectContaining({ role: "AXStaticText", label: "Static text" }),
      ]);
      expect(findAll(tree, { identifier: "rn.box" })).toEqual([
        expect.objectContaining({ role: "AXStaticText" }),
      ]);
      expect(findAll(tree, { identifier: "lab.canvas" })).toEqual([
        expect.objectContaining({ role: "AXGroup" }),
      ]);
      for (const id of ["rn.far", "appkit.offscreen"]) {
        expect(findAll(tree, { identifier: id }), id).toEqual([]);
      }
    }
    expect(describe.children.map((n) => n.identifier)).toEqual(
      expect.arrayContaining(["rn.text", "rn.box"])
    );
    // A view with no visible part is not on screen, but not outside the window either.
    expect(described.hint).toMatch(/\b1 element\(s\) lie outside the app window/);
  });

  const secureView = (attrs: Json) => (tree: Json) => {
    (tree.extraViews as Json[]).push({
      identifier: "pw",
      text: "hunter2",
      subtreeText: "hunter2",
      visibleNormalizedFrame: rect(0.5, 0.9, 0.2, 0.03),
      ...attrs,
    });
  };

  it.each<[string, string, (tree: Json) => void]>([
    ["a native secure field", "appkit.secure", () => {}],
    ["a web password field", "web-pass", () => {}],
    ["an identified RCTUISecureTextField", "pw", secureView({ class: "RCTUISecureTextField" })],
    [
      "an identified view with the secure subrole",
      "pw",
      secureView({ subrole: "AXSecureTextField" }),
    ],
    ["an identified NSSecureTextField", "pw", secureView({ class: "NSSecureTextField" })],
    [
      "a node the library calls secure without the secure subrole",
      "appkit.field",
      (tree) => {
        const field = findWireNode(windowRoot(tree), byWireId("appkit.field"))!;
        delete field.value;
        field.secure = true;
      },
    ],
    [
      "a node of a secure class without the secure subrole (fallback walk)",
      "appkit.secure",
      (tree) => {
        tree.source = "fallback";
        const secure = findWireNode(windowRoot(tree), byWireId("appkit.secure"))!;
        delete secure.subrole;
        secure.viewClassName = "NSSecureTextField";
        secure.value = "hunter2";
      },
    ],
  ])("withholds the text of %s in both trees", async (_name, id, edit) => {
    const tree = probeTree();
    edit(tree);
    const { describe, flow } = await bothTrees({ trees: [tree] });
    const [described] = findAll(describe, { identifier: id });
    expect(described).toMatchObject({ password: true });
    expect([described!.label, described!.value]).toEqual([undefined, undefined]);
    const [flowLeaf] = findAll(flow, { identifier: id });
    expect(flowLeaf).toMatchObject({ label: "[password]", password: true });
    expect(flowLeaf!.value).toBeUndefined();
    expect(JSON.stringify(describe) + JSON.stringify(flow)).not.toMatch(/hunter2|•/);
  });

  // Documented in reference/e2e-yaml.mdx.
  it("gives a container a text field's placeholder, unless the field is secure or identified, and reads a labelled secure field as [password]", async () => {
    const tree = probeTree();
    const box = (identifier: string, y: number, field: Json) =>
      axNode("AXGroup", rect(0.6, y, 0.3, 0.03), { identifier }, [
        axNode("AXTextField", rect(0.61, y + 0.005, 0.28, 0.02), { value: "", ...field }),
      ]);
    (windowRoot(tree).children as Json[]).push(
      box("login", 0.86, {
        subrole: "AXSecureTextField",
        title: "Secret",
        placeholder: "Password",
        value: "•••",
      }),
      box("named", 0.9, { identifier: "email", placeholder: "Email" }),
      box("search", 0.94, { placeholder: "Search" })
    );
    const flow = await flowTree({ trees: [tree] });
    const read = (id: string) => findAll(flow, { identifier: id });
    const emptyPasses = (id: string) => evaluateCondition("text", "^$", read(id), "matches", true);
    expect(["login", "named", "search"].map((id) => read(id).map(assertText))).toEqual([
      [""],
      [""],
      ["Search"],
    ]);
    expect(emptyPasses("login")).toBe(true);
    expect(emptyPasses("named")).toBe(true);
    expect(emptyPasses("search")).toBe(false);
    const [secure] = findAll(flow, { role: "AXTextField", within: { identifier: "login" } });
    expect(assertText(secure!)).toBe("[password]");
  });

  it.each([
    "_NS:87",
    "_popUpItemAction:",
    "NSTableViewRowViewKey",
    "SwiftUI.WindowGroup<Probe.ContentView>-1-AppWindow-1",
    "SwiftUI.WindowGroup<Probe.ContentView>-1-AppWindow-1, SidebarNavigationSplitView",
    "ListRow",
    "ListCell",
  ])("drops the automatic identifier %s, keeping the element", async (id) => {
    const tree = probeTree();
    findWireNode(windowRoot(tree), byWireId("appkit.button"))!.identifier = id;
    (tree.extraViews as Json[])[0]!.identifier = id;
    const { describe, flow } = await bothTrees({ trees: [tree] });
    for (const t of [describe, flow]) {
      const [button] = findAll(t, { text: "Tap me" });
      expect(button).toMatchObject({ role: "AXButton", clickable: true });
      expect(button!.identifier).toBeUndefined();
      // An identified view is listed only for its identifier.
      expect(findAll(t, { text: "Static text" })).toEqual([]);
      expect(JSON.stringify(t)).not.toContain(id);
    }
  });

  it("adds the text views on screen as static text, for selectors and `has`", async () => {
    const tree = probeTree();
    tree.textViews = [
      { text: "Box title", visibleNormalizedFrame: rect(0.27, 0.89, 0.08, 0.02) },
      // Nothing of it shows, it draws only white space, or it is a secure field: no element.
      { text: "Scrolled away", visibleNormalizedFrame: null },
      { text: " \n ", visibleNormalizedFrame: rect(0.4, 0.89, 0.08, 0.02) },
      {
        text: "hunter2",
        class: "NSSecureTextField",
        visibleNormalizedFrame: rect(0.5, 0.89, 0.08, 0.02),
      },
    ];
    const { describe, flow } = await bothTrees({ trees: [tree] });
    for (const t of [describe, flow]) {
      expect(findAll(t, { text: "Box title" })).toEqual([
        expect.objectContaining({ role: "AXStaticText", label: "Box title" }),
      ]);
      expect(findAll(t, { text: "Box title" })[0]!.identifier).toBeUndefined();
      expect(findAll(t, { text: "Scrolled away" })).toEqual([]);
      expect(findAll(t, { text: "hunter2" })).toEqual([]);
      expect(findAll(t, { identifier: "rn.box", has: { text: "Box title" } })).toHaveLength(1);
    }
    expect(
      describe.children.filter(
        (n) => n.role === "AXStaticText" && !n.identifier && !n.label?.trim()
      )
    ).toEqual([]);
  });

  // React Native content in native sheets: its text and testID views rank with the controls of
  // the same sheet, as deep as the tree nests that sheet, so an exact match there beats a looser one.
  it("ranks text and identified views with the sheet they are in", async () => {
    const tree = probeTree();
    (windowRoot(tree).children as Json[]).push(
      axNode("AXSheet", rect(0.2, 0.2, 0.6, 0.5), {}, [
        axNode("AXButton", rect(0.5, 0.6, 0.2, 0.05), { description: "Delete all" }),
        axNode("AXSheet", rect(0.3, 0.3, 0.4, 0.3), {}, [
          axNode("AXButton", rect(0.4, 0.5, 0.2, 0.05), { description: "Save draft" }),
        ]),
      ])
    );
    tree.textViews = [
      // An alert or a sheet on the window, and a sheet on that sheet.
      {
        text: "Delete",
        kind: "window",
        attached: 1,
        visibleNormalizedFrame: rect(0.21, 0.25, 0.08, 0.04),
      },
      {
        text: "Save",
        kind: "window",
        attached: 2,
        visibleNormalizedFrame: rect(0.31, 0.35, 0.08, 0.04),
      },
    ];
    tree.extraViews = [
      {
        identifier: "sheet.title",
        kind: "window",
        attached: 1,
        text: "Delete all",
        visibleNormalizedFrame: rect(0.21, 0.3, 0.08, 0.04),
      },
    ];
    const { flow } = await bothTrees({ trees: [tree] });
    for (const text of ["Delete", "Save"]) {
      expect(selectorToNode(flow, { text })).toEqual(
        expect.objectContaining({ role: "AXStaticText", label: text })
      );
    }
    expect(findAll(flow, { identifier: "sheet.title" })[0]!.layer).toBe(1);
  });

  // An alert as its own root (app-modal, or any window in the fallback walk): its text ranks with its buttons.
  it("ranks a text view with the root of its window kind", async () => {
    const tree = probeTree();
    (tree.windows as Json[]).push({
      kind: "alert",
      root: axNode("AXWindow", rect(0.3, 0.3, 0.4, 0.3), {}, [
        axNode("AXButton", rect(0.5, 0.5, 0.15, 0.05), { description: "Remove all" }),
      ]),
    });
    tree.textViews = [
      { text: "Remove", kind: "alert", visibleNormalizedFrame: rect(0.32, 0.35, 0.1, 0.04) },
    ];
    const { flow } = await bothTrees({ trees: [tree] });
    expect(selectorToNode(flow, { text: "Remove" })).toEqual(
      expect.objectContaining({ role: "AXStaticText", label: "Remove", layer: 2 })
    );
  });

  it("lets an AppKit identifier neither match nor shield, and never makes a sheet a leaf", async () => {
    const tree = probeTree();
    findWireNode(windowRoot(tree), byWireId("appkit.table"))!.identifier = "_NS:87";
    // An alert sheet as AppKit reports it.
    (windowRoot(tree).children as Json[]).push(
      axNode(
        "AXSheet",
        rect(0.36, 0.42, 0.29, 0.15),
        { identifier: "_NS:87", description: "alert" },
        [
          axNode("AXButton", rect(0.5, 0.5, 0.12, 0.05), {
            identifier: "alert.proceed",
            title: "Proceed",
          }),
        ]
      )
    );
    const { describe, flow } = await bothTrees({ trees: [tree] });
    expect(JSON.stringify(describe) + JSON.stringify(flow)).not.toContain("_NS:");
    expect(findAll(flow, { identifier: "alert.proceed" })).toEqual([
      expect.objectContaining({ role: "AXButton", label: "Proceed" }),
    ]);
    expect(flow.children.some((n) => n.role === "AXSheet")).toBe(false);
    // Unshielded, the rows' text hoists to the nearest identified ancestor.
    expect(assertText(leaf(flow, byId("appkit.scroll"))!)).toBe(ROWS_1_TO_8);
  });

  // An RN row scrolled up out of a list: its frame lies inside the window, over
  // the controls above the list, but the library's visible frame says what shows.
  it.each<[string, Json | null | undefined, Json | undefined]>([
    ["a visible frame with no area", rect(0.02, 0.21, 0, 0), undefined],
    ["a null visible frame", null, undefined],
    ["no visible frame", undefined, undefined],
    ["a partly visible frame", rect(0.02, 0.6, 0.4, 0.01), rect(0.02, 0.6, 0.4, 0.01)],
    ["the whole frame visible", rect(0.02, 0.21, 0.4, 0.03), rect(0.02, 0.21, 0.4, 0.03)],
  ])("places an identified view sent with %s where it shows", async (_name, visible, expected) => {
    const tree = probeTree();
    tree.extraViews = [{ identifier: "rn.row", text: "Row", visibleNormalizedFrame: visible }];
    const { described, describe, flow } = await bothTrees({ trees: [tree] });
    const round = (f: DescribeNode["frame"]) =>
      Object.fromEntries(Object.entries(f).map(([k, v]) => [k, Math.round(v * 1e9) / 1e9]));
    for (const t of [describe, flow]) {
      const frames = findAll(t, { identifier: "rn.row" }).map((n) => round(n.frame));
      expect(frames).toEqual(expected ? [expected] : []);
    }
    expect(described.hint).toMatch(/\b1 element\(s\) lie outside the app window/);
  });
});

describe("queryMacosTree", () => {
  const device = resolveDevice(MACOS_DEVICE_ID);

  it("is the macos flow tree source and reports macos-devtools", async () => {
    const lib = fakeMacosLibrary();
    const data = await fetchFlowTree(macosRegistry(lib.api), device);
    expect(data.source).toBe("macos-devtools");
    expect(data.tree.role).toBe("Screen");
    expect(data.hint).toBeUndefined();
    expect(lib.calls.map((c) => c.method)).toEqual(["Accessibility.getTree", "Web.tree"]);
  });

  it("reads with the judging limits and covers, describe and the await tools without covers", async () => {
    expect(MACOS_JUDGING_LIMITS).toEqual({ maxNodes: 12_000, maxItems: 12_000 });
    const flowLib = fakeMacosLibrary();
    await queryMacosTree(macosRegistry(flowLib.api), device);
    const describeLib = fakeMacosLibrary();
    await describeMacos(macosRegistry(describeLib.api), device);
    const awaitLib = fakeMacosLibrary();
    await describeMacosForJudging(macosRegistry(awaitLib.api), device, "await-ui-element");
    for (const [lib, max, covers] of [
      [flowLib, 12_000, { covers: true }],
      [describeLib, 3000, {}],
      [awaitLib, 12_000, {}],
    ] as const) {
      expect(lib.calls.map((c) => [c.method, c.params])).toEqual([
        ["Accessibility.getTree", { maxNodes: max, ...covers }],
        ["Web.tree", { webView: 0, maxItems: max, ...covers }],
      ]);
    }
  });

  it.each([
    ["the in-app tree", {}],
    ["the locked-Mac walk", { source: "fallback", locked: true }],
  ])("says on %s that the only window is minimized, and nothing else", async (_name, read) => {
    const opts = { trees: [{ ...read, windows: [], minimized: true }] };
    expect((await bothTrees(opts)).described.hint).toBe(MACOS_MINIMIZED_HINT);
    const data = await queryMacosTree(macosRegistry(fakeMacosLibrary(opts).api), device);
    expect(data.hint).toBe(MACOS_MINIMIZED_HINT);
  });

  it.each<[string, LibraryOpts, string, string, string | RegExp]>([
    [
      "the locked-Mac walk",
      { trees: [{ ...probeTree(), source: "fallback", locked: true }] },
      "macos-fallback",
      MACOS_LOCKED_HINT,
      MACOS_LOCKED_HINT,
    ],
    [
      "the fallback walk on an unlocked Mac",
      { trees: [{ ...probeTree(), source: "fallback" }] },
      "macos-fallback",
      MACOS_FALLBACK_HINT,
      MACOS_FALLBACK_HINT,
    ],
    [
      "a tree cut at the node limit",
      { trees: [{ ...probeTree(), truncated: true }] },
      "macos-devtools",
      "cut at the library's limit (3000 elements or depth 40)",
      "cut at the library's limit (12000 elements or depth 40)",
    ],
    [
      "web content cut at the item limit",
      { web: { ...probeWeb(), truncated: true } },
      "macos-devtools",
      "Web content was cut at the library's limit (3000 items per web view)",
      "Web content was cut at the library's limit (12000 items per web view)",
    ],
    [
      "a web view that cannot be read",
      { web: new Error("Web view 0 is gone") },
      "macos-devtools",
      "Web content could not be read (web view 0: Web view 0 is gone)",
      /could not read the web content of com\.argent\.probe: web view 0/,
    ],
    [
      "elements that still do not answer after the re-read",
      { trees: [probeTree({ dead: true })] },
      "macos-devtools",
      "1 element(s) did not answer",
      /the tree of com\.argent\.probe is incomplete: 1 element\(s\) did not answer/,
    ],
  ])(
    "on %s: describe hints, the flow tree hints or refuses",
    async (_name, opts, source, describeHint, flowOutcome) => {
      const { described } = await bothTrees(opts);
      expect(described.source).toBe(source);
      expect(described.hint).toContain(describeHint);
      // describe keeps the native tree when the web content is missing.
      expect(findAll(described.tree, { identifier: "appkit.button" })).toHaveLength(1);
      const query = queryMacosTree(macosRegistry(fakeMacosLibrary(opts).api), device);
      if (flowOutcome instanceof RegExp) {
        // A `hidden` check must not pass on content the read missed.
        await expect(query).rejects.toThrow(flowOutcome);
        return;
      }
      const data = await query;
      expect(data.source).toBe(source);
      expect(data.hint).toContain(flowOutcome);
      expect(findAll(data.tree, { identifier: "web-button" })).toHaveLength(1);
    }
  );

  it.each<[string, LibraryOpts]>([
    ["a tree cut at the node limit", { trees: [{ ...probeTree(), truncated: true }] }],
    ["web content cut at the item limit", { web: { ...probeWeb(), truncated: true } }],
  ])("flags %s truncated, for the runner's cut warnings", async (_name, opts) => {
    const data = await queryMacosTree(macosRegistry(fakeMacosLibrary(opts).api), device);
    expect(data.truncated).toBe(true);
  });

  it("sets no truncated on a whole read", async () => {
    const data = await queryMacosTree(macosRegistry(fakeMacosLibrary().api), device);
    expect("truncated" in data).toBe(false);
  });
});

describe("macOS covers", () => {
  const device = resolveDevice(MACOS_DEVICE_ID);
  const under = (identifier: string, coveredBy: Json, frame = rect(0.6, 0.1, 0.1, 0.03)) =>
    axNode("AXButton", frame, { identifier, title: identifier, coveredBy });

  /** The flow tree of the probe app with `nodes` added to its window and `items` to its web view. */
  async function coveredFlow(nodes: Json[], items: Json[] = [], extraViews: Json[] = []) {
    const tree = probeTree();
    (windowRoot(tree).children as Json[]).push(...nodes);
    (tree.extraViews as Json[]).push(...extraViews);
    const web = probeWeb();
    (web.items as Json[]).push(...(webTree(items).items as Json[]));
    const lib = fakeMacosLibrary({ trees: [tree], web });
    return (await queryMacosTree(macosRegistry(lib.api), device)).tree;
  }

  it("names each cover as the tree names it, from the library's wire form", async () => {
    const at = (x: number, y: number) => rect(x, y, 0.1, 0.03);
    const flow = await coveredFlow(
      [
        under("by.owner", {
          role: "AXGroup",
          description: "Overlay",
          identifier: "appkit.overlay",
          placeholder: "unused",
        }),
        under("by.window", { window: { kind: "window", title: "Cover" } }, at(0.6, 0.15)),
        under("by.sheet", { window: { kind: "sheet", title: "" } }, at(0.6, 0.2)),
        under("by.menu", { window: { kind: "menu", title: "" } }, at(0.6, 0.25)),
        under("by.view", { identifier: "rn.overlay", text: "" }, at(0.6, 0.3)),
        under(
          "by.automatic",
          { role: "AXButton", title: "OK", identifier: "_NS:12" },
          at(0.6, 0.35)
        ),
      ],
      [
        {
          tag: "button",
          testid: "web-under",
          text: "Under",
          ownText: "Under",
          normalizedFrame: rect(0.1, 0.6, 0.1, 0.03),
          cover: {
            tag: "div",
            id: "ov",
            testid: "web-overlay",
            text: "Web overlay",
            ownText: "Web overlay",
          },
        },
        {
          tag: "button",
          testid: "web-sheeted",
          text: "Sheeted",
          ownText: "Sheeted",
          normalizedFrame: rect(0.25, 0.6, 0.1, 0.03),
          cover: { tag: "div", testid: "web-overlay" },
          coveredBy: { window: { kind: "alert", title: "Delete the file?" } },
        },
      ]
    );
    const coverOf = (id: string) => leaf(flow, byId(id))?.coveredBy;
    expect(coverOf("by.owner")).toBe('AXGroup "Overlay" id=appkit.overlay');
    expect(coverOf("by.window")).toBe('the window "Cover"');
    expect(coverOf("by.sheet")).toBe("the sheet");
    expect(coverOf("by.menu")).toBe("the open menu");
    expect(coverOf("by.view")).toBe("AXGroup id=rn.overlay");
    expect(coverOf("by.automatic")).toBe('AXButton "OK"');
    expect(coverOf("web-under")).toBe('AXStaticText "Web overlay" id=web-overlay');
    expect(coverOf("web-sheeted")).toBe('the alert "Delete the file?"');
    // A window, a sheet, the open menu or an alert does not move with the list.
    const windowCovers = ["by.owner", "by.window", "by.sheet", "by.menu", "by.view"]
      .concat(["by.automatic", "web-under", "web-sheeted"])
      .filter((id) => leaf(flow, byId(id))?.coverWindow);
    expect(windowCovers).toEqual(["by.window", "by.sheet", "by.menu", "web-sheeted"]);
    // A covered item's text stays its own: no `subtreeText` that repeats its label.
    expect(leaf(flow, byId("web-under"))?.subtreeText).toBeUndefined();
    expect(coverOf("appkit.field")).toBeUndefined();
    expect(coverOf("web-button")).toBeUndefined();
  });

  it("names a covered identified view, and fails visible on it while hidden passes", async () => {
    const flow = await coveredFlow(
      [],
      [],
      [
        {
          identifier: "rn.under",
          text: "Under",
          visibleNormalizedFrame: rect(0.6, 0.4, 0.1, 0.03),
          coveredBy: { role: "AXButton", title: "Dismiss" },
        },
      ]
    );
    const matches = findAll(flow, { identifier: "rn.under" });
    expect(matches.map((n) => n.coveredBy)).toEqual(['AXButton "Dismiss"']);
    expect(evaluateCondition("visible", undefined, matches)).toBe(false);
    expect(evaluateCondition("hidden", undefined, matches)).toBe(true);
    expect(evaluateCondition("exists", undefined, matches)).toBe(true);
  });

  it("hoists no text of a covered element onto the container around it", async () => {
    const box = (identifier: string, coveredBy?: Json) =>
      axNode("AXGroup", rect(0.6, 0.5, 0.3, 0.1), { identifier }, [
        axNode("AXStaticText", rect(0.61, 0.51, 0.1, 0.03), { value: "Inner text", coveredBy }),
        axNode("AXStaticText", rect(0.75, 0.51, 0.1, 0.03), { value: "Free text" }),
      ]);
    const flow = await coveredFlow([
      box("box.free"),
      box("box.covered", { window: { kind: "sheet" } }),
    ]);
    expect(leaf(flow, byId("box.free"))?.subtreeText).toBe("Inner text Free text");
    expect(leaf(flow, byId("box.covered"))?.subtreeText).toBe("Free text");
    // The covered text keeps its own leaf, so a selector reaches it and names the cover.
    const inner = findAll(flow, { text: "Inner text" });
    expect(inner.map((n) => n.coveredBy)).toEqual([undefined, "the sheet"]);
  });

  it("names a covered text view, and fails visible on it while hidden passes", async () => {
    const tree = probeTree();
    tree.textViews = [
      {
        text: "Under overlay",
        visibleNormalizedFrame: rect(0.6, 0.4, 0.1, 0.03),
        coveredBy: { role: "AXButton", title: "Dismiss" },
      },
    ];
    const flow = (
      await queryMacosTree(macosRegistry(fakeMacosLibrary({ trees: [tree] }).api), device)
    ).tree;
    const matches = findAll(flow, { text: "Under overlay" });
    expect(matches.map((n) => n.coveredBy)).toEqual(['AXButton "Dismiss"']);
    expect(evaluateCondition("visible", undefined, matches)).toBe(false);
    expect(evaluateCondition("hidden", undefined, matches)).toBe(true);
  });

  it("picks the free match in a sheet over a covered match behind it", async () => {
    const flow = await coveredFlow([
      axNode("AXButton", rect(0.6, 0.1, 0.05, 0.02), {
        identifier: "win.done",
        title: "Done",
        coveredBy: { window: { kind: "sheet" } },
      }),
      axNode("AXSheet", rect(0.55, 0.3, 0.4, 0.2), {}, [
        axNode("AXButton", rect(0.7, 0.4, 0.1, 0.04), { identifier: "sheet.done", title: "Done" }),
      ]),
    ]);
    const done = findAll(flow, { text: "Done" });
    expect(selectorToFrame(flow, { text: "Done" })).toEqual(leaf(flow, byId("sheet.done"))!.frame);
    expect(evaluateCondition("visible", undefined, done)).toBe(true);
  });
});

describe("the scroll bars of a Mac app read", () => {
  const bar = (x: number, y: number, w: number, h: number, value: string) =>
    axNode("AXScrollBar", rect(x, y, w, h), { value });

  it("put their value on their scroll area's leaf, not the root, and describe has none", async () => {
    const { flow, describe: described } = await bothTrees();
    expect(leaf(flow, byId("appkit.scroll"))!.scrollPosition).toBe("0");
    expect(flow.scrollPosition).toBeUndefined();
    expect(walk(described).some((n) => n.scrollPosition !== undefined)).toBe(false);
  });

  it("leave a grid with no bar of its own without a position, next to a sidebar with one", async () => {
    // A sidebar that shows its bar, a plain one that shows its bar too, and a
    // grid of tiles that hides its bars: the end check of `scroll-to` takes
    // a position in its scope as the grid's, so the grid must carry none.
    const tree = probeTree();
    (windowRoot(tree).children as Json[]).push(
      axNode("AXScrollArea", rect(0.7, 0.05, 0.25, 0.15), { identifier: "sidebar" }, [
        axNode("AXStaticText", rect(0.71, 0.06, 0.2, 0.03), { value: "Inbox" }),
        bar(0.94, 0.05, 0.01, 0.15, "0.25"),
      ]),
      axNode("AXScrollArea", rect(0.7, 0.2, 0.25, 0.05), {}, [
        axNode("AXStaticText", rect(0.71, 0.21, 0.2, 0.03), { value: "Drafts" }),
        bar(0.94, 0.2, 0.01, 0.05, "0.75"),
      ]),
      axNode("AXScrollArea", rect(0.5, 0.45, 0.45, 0.08), { identifier: "grid" }, [
        axNode("AXImage", rect(0.5, 0.45, 0.1, 0.08)),
      ])
    );
    const flow = await flowTree({ trees: [tree] });
    expect(flow.scrollPosition).toBeUndefined();
    expect(leaf(flow, byId("grid"))!.scrollPosition).toBeUndefined();
    expect(leaf(flow, byId("sidebar"))!.scrollPosition).toBe("0.25");
    // The plain scroll area has no leaf, so its bar counts nowhere.
    const positions = walk(flow).flatMap((n) => n.scrollPosition ?? []);
    expect(positions.sort()).toEqual(["0", "0.25"]);
  });

  it("join a scroll area's two bars in read order, and leave a nested area's bar to it", async () => {
    const tree = probeTree();
    (windowRoot(tree).children as Json[]).push(
      axNode("AXScrollArea", rect(0.5, 0.45, 0.45, 0.08), { identifier: "canvas" }, [
        axNode("AXGroup", rect(0.5, 0.45, 0.44, 0.07), {}, [
          axNode("AXScrollArea", rect(0.5, 0.45, 0.2, 0.07), { identifier: "inner" }, [
            bar(0.69, 0.45, 0.01, 0.07, "0.5"),
          ]),
        ]),
        bar(0.94, 0.45, 0.01, 0.07, "0.1"),
        bar(0.5, 0.52, 0.44, 0.01, "0.9"),
      ])
    );
    const flow = await flowTree({ trees: [tree] });
    expect(leaf(flow, byId("canvas"))!.scrollPosition).toBe("0.1;0.9");
    expect(leaf(flow, byId("inner"))!.scrollPosition).toBe("0.5");
  });

  it("give no position for bars with no value", async () => {
    const tree = probeTree();
    (windowRoot(tree).children as Json[]).push(
      axNode("AXScrollArea", rect(0.5, 0.45, 0.45, 0.08), { identifier: "canvas" }, [
        axNode("AXImage", rect(0.5, 0.45, 0.1, 0.07)),
        bar(0.94, 0.45, 0.01, 0.07, ""),
        axNode("AXScrollBar", rect(0.5, 0.52, 0.44, 0.01)),
      ])
    );
    const flow = await flowTree({ trees: [tree] });
    expect(leaf(flow, byId("canvas"))!.scrollPosition).toBeUndefined();
  });

  it("count the bar of a nested area with no leaf for the area around it", async () => {
    // The inner area has nothing to address, so its moving bar is the outer
    // leaf's: the outer area's own bar alone would read as content that stays.
    const tree = probeTree();
    (windowRoot(tree).children as Json[]).push(
      axNode("AXScrollArea", rect(0.5, 0.45, 0.45, 0.4), { identifier: "outer" }, [
        axNode("AXScrollArea", rect(0.5, 0.5, 0.4, 0.3), {}, [
          axNode("AXImage", rect(0.5, 0.5, 0.3, 0.2)),
          bar(0.89, 0.5, 0.01, 0.3, "0.3"),
        ]),
        bar(0.94, 0.45, 0.01, 0.4, "1"),
      ])
    );
    const flow = await flowTree({ trees: [tree] });
    expect(leaf(flow, byId("outer"))!.scrollPosition).toBe("0.3;1");
  });
});

describe("macOS states in the flow tree", () => {
  // The probe app with a mixed checkbox and a selected sidebar row added.
  function stateTree(): Json {
    const tree = probeTree();
    const root = (tree.windows as Json[])[0]!.root as Json;
    (root.children as Json[]).push(
      axNode("AXCheckBox", rect(0.3, 0.165, 0.1, 0.028), {
        identifier: "appkit.mixed",
        title: "Mixed",
        value: "2",
      }),
      // VoiceOver's word for the state replaces the value; the raw value still tells.
      axNode("AXCheckBox", rect(0.3, 0.2, 0.1, 0.028), {
        identifier: "appkit.mixed-described",
        title: "Described",
        value: "2",
        valueDescription: "mixed",
      }),
      axNode("AXRow", rect(0.6, 0.9, 0.3, 0.03), { identifier: "swift.row", selected: true }, [
        axNode("AXStaticText", rect(0.61, 0.9, 0.2, 0.03), { value: "Inbox" }),
      ])
    );
    return tree;
  }

  it("matches a checkbox by checked: true and checked: false", async () => {
    const tree = await flowTree();
    const ids = (s: Selector) => findAll(tree, s).map((n) => n.identifier);
    expect(ids({ identifier: "appkit.checkbox", checked: false })).toEqual(["appkit.checkbox"]);
    expect(ids({ identifier: "appkit.checkbox", checked: true })).toEqual([]);
    expect(ids({ text: "SwiftUI toggle", checked: true })).toEqual(["swift.toggle"]);
    // A button has no on/off state.
    expect(ids({ text: "Tap me", checked: false })).toEqual([]);
    expect(ids({ text: "Disabled", disabled: true })).toHaveLength(1);
  });

  it("gives a mixed checkbox no state, in the flow tree only", async () => {
    const { flow, describe } = await bothTrees({ trees: [stateTree()] });
    const mixed = leaf(flow, byId("appkit.mixed"))!;
    expect(mixed).not.toHaveProperty("checkable");
    expect(findAll(flow, { identifier: "appkit.mixed", checked: false })).toEqual([]);
    expect(walk(describe).find(byId("appkit.mixed"))!.checkable).toBe(true);
    expect(leaf(flow, byId("appkit.mixed-described"))).not.toHaveProperty("checkable");
  });

  it("hoists a toggle's label, not its 0/1 state, onto its container", async () => {
    const tree = probeTree();
    (windowRoot(tree).children as Json[]).push(
      axNode("AXGroup", rect(0.6, 0.3, 0.3, 0.05), { identifier: "wrap" }, [
        axNode("AXCheckBox", rect(0.61, 0.31, 0.2, 0.03), { title: "Wrapped", value: "1" }),
      ])
    );
    const flow = await flowTree({ trees: [tree] });
    expect(leaf(flow, byId("wrap"))!.subtreeText).toBe("Wrapped");
  });

  it("reads an NSSwitch (an AXButton with the subrole AXSwitch) as a toggle", async () => {
    const tree = probeTree();
    (windowRoot(tree).children as Json[]).push(
      axNode("AXGroup", rect(0.6, 0.3, 0.3, 0.05), { identifier: "wrap" }, [
        axNode("AXButton", rect(0.61, 0.31, 0.05, 0.03), {
          subrole: "AXSwitch",
          description: "Wi-Fi",
          value: "1",
        }),
      ])
    );
    const flow = await flowTree({ trees: [tree] });
    expect(leaf(flow, byId("wrap"))!.subtreeText).toBe("Wi-Fi");
    const matches = findAll(flow, { text: "Wi-Fi", checked: true });
    expect(matches.map((n) => n.role)).toEqual(["AXButton"]);
    expect(evaluateCondition("text", "Wi-Fi", matches, "equals", true)).toBe(true);
  });

  it("keeps the state of a web radio whose form value is 2", async () => {
    const web = probeWeb();
    (web.items as Json[]).push(
      ...(webTree([
        {
          tag: "input",
          type: "radio",
          testid: "web-rating",
          value: "2",
          normalizedFrame: rect(0.7, 0.6, 0.02, 0.03),
        },
      ]).items as Json[])
    );
    const flow = await flowTree({ web });
    expect(findAll(flow, { identifier: "web-rating", checked: false })).toHaveLength(1);
  });

  it("matches a selected row by selected: true", async () => {
    const flow = await flowTree({ trees: [stateTree()] });
    expect(findAll(flow, { identifier: "swift.row", selected: true })).toHaveLength(1);
    expect(findAll(flow, { identifier: "swift.row", selected: false })).toEqual([]);
  });
});

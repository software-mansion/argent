import { describe, expect, it } from "vitest";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Registry } from "@argent/registry";
import type { DescribeNode } from "../../src/tools/describe/contract";
import { adaptFullAndroidHierarchyToDescribeResult } from "../../src/tools/flows/flow-android-tree";
import { createRunFlowTool, type FlowRunResult } from "../../src/tools/flows/flow-run";
import { serializeFlow } from "../../src/tools/flows/flow-utils";
import { useAutoAdvancingClock } from "../helpers/auto-clock";

// A control drawn outside a parent with no size: Android clips its screen
// bounds to the parent, so they are empty, and helper 0.5.0 writes its own
// `size` on a hit-data read. A 1080x2400 screen.
const W = 1080;
const H = 2400;

type Attrs = Record<string, string>;

let drawingOrders = true;

function node(attrs: Attrs, ...children: string[]): string {
  const a = Object.entries({ package: "com.acme.app", ...attrs })
    .map(([k, v]) => `${k}="${v}"`)
    .join(" ");
  const kids = children.map((c, i) =>
    drawingOrders && !/^<node [^>]*drawing-order=/.test(c)
      ? c.replace(/^<node /, `<node drawing-order="${i + 1}" `)
      : c
  );
  return kids.length === 0 ? `<node ${a} />` : `<node ${a}>${kids.join("")}</node>`;
}

function dump(...roots: string[]): string {
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${roots.join("")}</hierarchy>`;
}

function appWindow(...children: string[]): string {
  return node(
    {
      "class": "android.widget.FrameLayout",
      "bounds": "[0,0][1080,2400]",
      "window-type": "1",
      "window-bounds": "[0,0][1080,2400]",
      "window-region": "[0,0][1080,2400]",
    },
    ...children
  );
}

const group = (bounds: string, ...children: string[]): string =>
  node({ "class": "android.view.ViewGroup", bounds, "visible-to-user": "false" }, ...children);

const shownGroup = (bounds: string, ...children: string[]): string =>
  node({ class: "android.view.ViewGroup", bounds }, ...children);

// Bluesky's image viewer: the header's parent is 1080x0, so the close button's
// bounds keep their true top (95) and end on the parent's line (0).
const CLOSE_ICON = group("[965,95][1049,0]");
const closeButton = (extra: Attrs = {}, ...children: string[]): string =>
  node(
    {
      "class": "android.widget.Button",
      "content-desc": "Close image",
      "clickable": "true",
      "bounds": "[965,95][1049,0]",
      "visible-to-user": "false",
      "size": "84x84",
      ...extra,
    },
    ...children
  );

const text = (t: string, bounds: string, extra: Attrs = {}): string =>
  node({ class: "android.widget.TextView", text: t, bounds, ...extra });

function px(leaf: DescribeNode): number[] {
  const f = leaf.frame;
  return [f.x * W, f.y * H, (f.x + f.width) * W, (f.y + f.height) * H].map(Math.round);
}

function find(xml: string, label: string): DescribeNode | undefined {
  const tree = adaptFullAndroidHierarchyToDescribeResult(xml, W, H);
  return (tree.children ?? []).find((c) => c.label === label);
}

describe("an Android control drawn outside a parent with no size", () => {
  it("is a shown leaf at the rect its edges and size give (the Bluesky close button)", () => {
    const xml = dump(
      appWindow(
        group("[0,0][1080,0]", closeButton({}, CLOSE_ICON)),
        // Full-screen containers after it, with no text and no tap: not content.
        shownGroup("[0,53][1080,2400]", shownGroup("[0,53][1080,2400]"))
      )
    );
    const leaf = find(xml, "Close image")!;
    expect(px(leaf)).toEqual([965, 95, 1049, 179]);
    expect(leaf.hidden).toBeUndefined();
    expect(leaf.coveredBy).toBeUndefined();
  });

  it("is no leaf without the helper's size", () => {
    const xml = dump(appWindow(group("[0,0][1080,0]", closeButton({ size: "" }))));
    expect(find(xml.replace(' size=""', ""), "Close image")).toBeUndefined();
  });

  it("takes the edge off the parent's line as its own: the end edge above the line", () => {
    // The button lies at y 880..980, above a line at 1000.
    const xml = dump(
      appWindow(
        group(
          "[0,1000][1080,1000]",
          closeButton({ bounds: "[100,1000][300,980]", size: "200x100" })
        )
      )
    );
    expect(px(find(xml, "Close image")!)).toEqual([100, 880, 300, 980]);
  });

  it("starts where the parent does when both edges are on the parent's line", () => {
    const xml = dump(
      appWindow(
        group("[0,520][1080,520]", closeButton({ bounds: "[560,520][1020,520]", size: "460x150" }))
      )
    );
    expect(px(find(xml, "Close image")!)).toEqual([560, 520, 1020, 670]);
  });

  it("rebuilds both axes under a parent with no width and no height", () => {
    const xml = dump(
      appWindow(
        group("[200,300][200,300]", closeButton({ bounds: "[200,300][200,300]", size: "100x50" }))
      )
    );
    expect(px(find(xml, "Close image")!)).toEqual([200, 300, 300, 350]);
  });

  it("is no leaf with its center off the screen or outside the nearest ancestor with an area", () => {
    const row = (bounds: string): string =>
      node({
        "class": "android.widget.LinearLayout",
        "content-desc": "Row",
        "clickable": "true",
        bounds,
        "visible-to-user": "false",
        "size": "1080x164",
      });
    // Below the fold of the screen, and below the end of a list on the screen.
    expect(
      find(dump(appWindow(shownGroup("[0,200][1080,2337]", row("[0,2501][1080,2337]")))), "Row")
    ).toBeUndefined();
    expect(
      find(dump(appWindow(shownGroup("[0,200][1080,1500]", row("[0,1600][1080,1500]")))), "Row")
    ).toBeUndefined();
  });

  it("starts where a wrapper with the same clipped bounds starts (Bluesky's image options)", () => {
    const xml = dump(
      appWindow(
        group(
          "[0,0][1080,0]",
          group(
            "[32,95][116,0]",
            closeButton({ "content-desc": "Image options", "bounds": "[32,95][116,0]" })
          )
        )
      )
    );
    expect(px(find(xml, "Image options")!)).toEqual([32, 95, 116, 179]);
  });

  it("is no leaf under a parent that an ancestor clips above the screen or a list", () => {
    // The header's line is at y -200, so the screen clips its top to 0; the
    // button lies at -105..-21.
    const above = dump(
      appWindow(group("[0,0][1080,-200]", closeButton({ bounds: "[965,0][1049,-200]" })))
    );
    expect(find(above, "Close image")).toBeUndefined();
    // A row scrolled half out of a list: its anchor line is at y 100, above the
    // list's top (200), and the button lies at 140..190.
    const list = dump(
      appWindow(
        node(
          { class: "android.widget.ScrollView", scrollable: "true", bounds: "[0,200][1080,2337]" },
          node(
            {
              "class": "android.view.ViewGroup",
              "content-desc": "Row",
              "clickable": "true",
              "bounds": "[0,200][1080,400]",
            },
            group(
              "[0,200][1080,100]",
              closeButton({
                "content-desc": "More options",
                "bounds": "[800,200][1000,100]",
                "size": "200x50",
              })
            )
          )
        )
      )
    );
    const tree = adaptFullAndroidHierarchyToDescribeResult(list, W, H);
    expect((tree.children ?? []).map((c) => c.label)).not.toContain("More options");
    expect(JSON.stringify(tree)).not.toContain("More options");
  });

  it("is a leaf when only an id or only a text names it", () => {
    const byId = dump(
      appWindow(group("[0,0][1080,0]", closeButton({ "content-desc": "", "resource-id": "close" })))
    );
    const tree = adaptFullAndroidHierarchyToDescribeResult(byId, W, H);
    expect((tree.children ?? []).find((c) => c.identifier === "close")).toBeDefined();
    const byText = dump(
      appWindow(group("[0,0][1080,0]", closeButton({ "content-desc": "", "text": "Done" })))
    );
    expect(find(byText, "Done")).toBeDefined();
  });

  it("is no leaf with its center outside the grandparent, when the parent has no size", () => {
    // A list ends at 1500; a header 0 px high on its bottom edge draws the
    // button at 1600..1750, below the list.
    const xml = dump(
      appWindow(
        shownGroup(
          "[0,200][1080,1500]",
          group(
            "[0,1500][1080,1500]",
            closeButton({ bounds: "[0,1600][400,1500]", size: "400x150" })
          )
        )
      )
    );
    expect(find(xml, "Close image")).toBeUndefined();
  });

  it("is no leaf when the app scaled it, or a view around it, to 0", () => {
    // The shapes of an API 36 dump: a view at scale 0 is a point at its pivot,
    // inside its parent, and keeps its size.
    const xml = dump(
      appWindow(
        closeButton({
          "content-desc": "Scaled button",
          "bounds": "[790,1875][790,1875]",
          "size": "460x150",
        }),
        node(
          {
            "class": "android.widget.FrameLayout",
            "bounds": "[300,2100][300,2100]",
            "visible-to-user": "false",
            "size": "400x200",
          },
          closeButton({
            "content-desc": "Scaled child",
            "bounds": "[300,2100][300,2100]",
            "size": "300x150",
          })
        ),
        group(
          "[0,520][1080,520]",
          closeButton({
            "content-desc": "Flat button",
            "bounds": "[270,520][270,520]",
            "size": "460x150",
          }),
          closeButton({
            "content-desc": "Overflow visible",
            "bounds": "[560,520][1020,520]",
            "size": "460x150",
          })
        )
      )
    );
    const labels = (adaptFullAndroidHierarchyToDescribeResult(xml, W, H).children ?? []).map(
      (c) => c.label
    );
    expect(labels).toContain("Overflow visible");
    expect(labels).not.toContain("Scaled button");
    expect(labels).not.toContain("Scaled child");
    expect(labels).not.toContain("Flat button");
  });

  it("is no leaf when it takes no tap, or has no description, text or id", () => {
    const xml = dump(
      appWindow(
        group(
          "[0,0][1080,0]",
          node({
            "class": "android.widget.TextView",
            "text": "Caption",
            "bounds": "[0,95][400,0]",
            "visible-to-user": "false",
            "size": "400x60",
          }),
          closeButton({ "content-desc": "", "bounds": "[600,95][700,0]" })
        )
      )
    );
    const tree = adaptFullAndroidHierarchyToDescribeResult(xml, W, H);
    expect(tree.children ?? []).toEqual([]);
  });
});

describe("content drawn over a rebuilt Android control", () => {
  // A collapsed section: the parent clips the button away, and the row after
  // the section is drawn where the button would be.
  const section = (...after: string[]): string =>
    appWindow(
      group("[0,800][1080,800]", closeButton({ bounds: "[0,800][400,800]", size: "400x150" })),
      ...after
    );

  it("drops it under a text drawn after it", () => {
    expect(
      find(dump(section(text("Row after", "[0,800][1080,1000]"))), "Close image")
    ).toBeUndefined();
  });

  it("drops it under a text listed after it when the dump has no drawing-order", () => {
    drawingOrders = false;
    try {
      expect(
        find(dump(section(text("Row after", "[0,800][1080,1000]"))), "Close image")
      ).toBeUndefined();
    } finally {
      drawingOrders = true;
    }
  });

  it("drops it under a text over the center of its part on the screen, where the runner taps", () => {
    // The button lies at 2310..2470; the runner taps 2355, the center of 2310..2400.
    const send = (...after: string[]): string =>
      dump(
        appWindow(
          group(
            "[0,2300][1080,2300]",
            closeButton({ bounds: "[100,2310][300,2300]", size: "200x160" })
          ),
          ...after
        )
      );
    expect(px(find(send(), "Close image")!)).toEqual([100, 2310, 300, 2400]);
    expect(find(send(text("Footer", "[0,2340][1080,2370]")), "Close image")).toBeUndefined();
  });

  it("drops it under a tappable view with no label drawn after it", () => {
    expect(
      find(
        dump(
          section(
            node({
              class: "android.view.ViewGroup",
              clickable: "true",
              bounds: "[0,800][1080,1000]",
            })
          )
        ),
        "Close image"
      )
    ).toBeUndefined();
  });

  it("keeps it under a text listed after it but drawn before it", () => {
    const xml = dump(
      appWindow(
        node(
          {
            "class": "android.view.ViewGroup",
            "bounds": "[0,800][1080,800]",
            "drawing-order": "2",
            "visible-to-user": "false",
          },
          closeButton({ bounds: "[0,800][400,800]", size: "400x150" })
        ),
        text("Row after", "[0,800][1080,1000]", { "drawing-order": "1" })
      )
    );
    expect(px(find(xml, "Close image")!)).toEqual([0, 800, 400, 950]);
  });

  it("keeps it under a later view the user does not see, or a later view with no content", () => {
    const xml = dump(
      appWindow(
        group("[0,800][1080,800]", closeButton({ bounds: "[0,800][400,800]", size: "400x150" })),
        text("Faded", "[0,800][1080,1000]", { "visible-to-user": "false" }),
        shownGroup("[0,800][1080,1000]")
      )
    );
    expect(px(find(xml, "Close image")!)).toEqual([0, 800, 400, 950]);
  });

  it("keeps it under a text of a window below", () => {
    const dialog = node(
      {
        "class": "android.widget.FrameLayout",
        "bounds": "[0,0][1080,1200]",
        "window-type": "1",
        "window-bounds": "[0,0][1080,1200]",
        "window-region": "[0,0][1080,1200]",
      },
      group("[0,800][1080,800]", closeButton({ bounds: "[0,800][400,800]", size: "400x150" }))
    );
    const below = appWindow(text("Behind", "[0,800][1080,1000]"));
    expect(find(dump(dialog, below), "Close image")).toBeDefined();
  });

  it("hoists no covered text onto a container on a screen with a rebuilt control", () => {
    // The toast covers "Row Alpha"; the card shows only the text it does not cover.
    const card = node(
      {
        "class": "android.widget.LinearLayout",
        "resource-id": "card",
        "bounds": "[0,1200][1080,1900]",
      },
      text("Row Alpha", "[0,1250][1080,1400]"),
      text("Row Beta", "[0,1700][1080,1850]")
    );
    const toast = node({
      "class": "android.widget.FrameLayout",
      "resource-id": "toast",
      "clickable": "true",
      "bounds": "[0,1200][1080,1450]",
    });
    const xml = dump(appWindow(group("[0,0][1080,0]", closeButton({}, CLOSE_ICON)), card, toast));
    const leaves = adaptFullAndroidHierarchyToDescribeResult(xml, W, H).children ?? [];
    expect(leaves.find((l) => l.label === "Close image")).toBeDefined();
    expect(leaves.find((l) => l.identifier === "card")!.subtreeText).toBe("Row Beta");
  });

  it("keeps it under a window above and names that window's button as the cover", () => {
    const dialog = node(
      {
        "class": "android.widget.FrameLayout",
        "package": "com.acme.app",
        "bounds": "[0,700][1080,1100]",
        "window-type": "1",
        "window-bounds": "[0,700][1080,1100]",
        "window-region": "[0,700][1080,1100]",
      },
      node({
        class: "android.widget.Button",
        text: "OK",
        clickable: "true",
        bounds: "[0,700][1080,1100]",
      })
    );
    const leaf = find(dump(dialog, section()), "Close image")!;
    expect(px(leaf)).toEqual([0, 800, 400, 950]);
    expect(leaf.coveredBy).toBe('Button "OK"');
  });
});

describe("a step on a rebuilt Android control", () => {
  useAutoAdvancingClock();
  type Step = Parameters<typeof serializeFlow>[0]["steps"][number];

  it("passes `visible` and taps its center", async () => {
    const taps: Record<string, unknown>[] = [];
    const xml = dump(appWindow(group("[0,0][1080,0]", closeButton({}, CLOSE_ICON))));
    const registry = {
      resolveService: async () => ({
        getHierarchy: async () => ({ xml, truncated: false }),
        getScreenSize: async () => ({ width: W, height: H }),
      }),
      invokeTool: async (id: string, args: Record<string, unknown>) => {
        if (id === "gesture-tap") taps.push(args);
        return id === "list-devices" ? { devices: [] } : { ok: true };
      },
      getTool: () => ({ inputSchema: { properties: { udid: {} } } }),
    } as unknown as Registry;
    const steps = [
      { kind: "assert", condition: "visible", selector: { text: "Close image" } },
      { kind: "tap", selector: { text: "Close image" } },
    ] as Step[];
    const root = await fs.mkdtemp(path.join(os.tmpdir(), "flow-android-zero-size-"));
    let r: FlowRunResult;
    try {
      const dir = path.join(root, ".argent", "flows");
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, "flow.yaml"),
        serializeFlow({ executionPrerequisite: "", steps }),
        "utf8"
      );
      const out = await createRunFlowTool(registry).execute(
        {},
        { name: "flow", project_root: root, device: "emulator-5554" },
        {} as never
      );
      if (!("steps" in out)) throw new Error(`expected a run result, got notice: ${out.notice}`);
      r = out;
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
    expect(r.steps.map((s) => s.status)).toEqual(["pass", "pass"]);
    expect(taps).toHaveLength(1);
    expect(taps[0]!.x).toBeCloseTo(1007 / W, 5);
    expect(taps[0]!.y).toBeCloseTo(137 / H, 5);
  });
});

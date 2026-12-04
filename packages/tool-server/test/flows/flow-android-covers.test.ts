import { describe, it, expect } from "vitest";
import type { Registry } from "@argent/registry";
import {
  adaptFullAndroidHierarchyToDescribeResult,
  queryAndroidFullHierarchy,
} from "../../src/tools/flows/flow-android-tree";
import { resolveDevice } from "../../src/utils/device-info";

// A 1080x2400 screen, as helper 0.5.0 writes a hit-data read (API 30+ unless a
// test says otherwise). Window roots are topmost first.
const W = 1080;
const H = 2400;

type Attrs = Record<string, string>;

// Helper 0.5.0 on API 24 and up writes each view's `drawing-order` on a
// hit-data read; `node` gives each child its position, unless a test set one.
// API 23 writes none (`withoutOrder`).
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

function withoutOrder<T>(build: () => T): T {
  drawingOrders = false;
  try {
    return build();
  } finally {
    drawingOrders = true;
  }
}

function dump(...roots: string[]): string {
  return `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?><hierarchy rotation="0">${roots.join("")}</hierarchy>`;
}

const button = (text: string, bounds: string, extra: Attrs = {}): string =>
  node({ class: "android.widget.Button", text, clickable: "true", bounds, ...extra });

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

/** The leaves whose cover is a window of its own (`coverWindow`). */
function windowCovered(xml: string): string[] {
  return adaptFullAndroidHierarchyToDescribeResult(xml, W, H)
    .children.filter((leaf) => leaf.coverWindow)
    .map((leaf) => leaf.label ?? leaf.identifier ?? leaf.role);
}

function covers(xml: string): Record<string, string | undefined> {
  const out: Record<string, string | undefined> = {};
  for (const leaf of adaptFullAndroidHierarchyToDescribeResult(xml, W, H).children) {
    const name = leaf.label ?? leaf.identifier ?? leaf.role;
    out[name] = leaf.coveredBy;
  }
  return out;
}

const BASE_BUTTONS = [0, 1, 2].map((i) =>
  button(`Base ${i}`, `[0,${300 + i * 220}][1080,${520 + i * 220}]`)
);

describe("Android covers in the runner tree", () => {
  it("names a scrim over buttons of its window, and marks no button beside it", () => {
    const scrim = node({
      "class": "android.widget.FrameLayout",
      "resource-id": "com.acme.app:id/scrim",
      "clickable": "true",
      "bounds": "[0,250][1080,760]",
    });
    const xml = dump(
      appWindow(
        node({ class: "android.widget.LinearLayout", bounds: "[0,0][1080,2400]" }, ...BASE_BUTTONS),
        scrim
      )
    );
    expect(covers(xml)).toMatchObject({
      "Base 0": "FrameLayout id=com.acme.app:id/scrim",
      "Base 1": "FrameLayout id=com.acme.app:id/scrim",
      "Base 2": undefined,
      "com.acme.app:id/scrim": undefined,
    });
  });

  it("hoists no text of a covered view onto its container, and the view keeps it", () => {
    const card = node(
      {
        "class": "android.widget.LinearLayout",
        "resource-id": "com.acme.app:id/card",
        "bounds": "[0,200][1080,900]",
      },
      node({ class: "android.widget.TextView", text: "Row Alpha", bounds: "[0,250][1080,400]" }),
      node({ class: "android.widget.TextView", text: "Row Beta", bounds: "[0,700][1080,850]" })
    );
    const toast = node({
      "class": "android.widget.FrameLayout",
      "resource-id": "com.acme.app:id/toast",
      "clickable": "true",
      "bounds": "[0,200][1080,450]",
    });
    const leaves = adaptFullAndroidHierarchyToDescribeResult(
      dump(appWindow(card, toast)),
      W,
      H
    ).children;
    const byName = (name: string) => leaves.find((l) => (l.label ?? l.identifier) === name)!;
    expect(byName("Row Alpha").coveredBy).toBe("FrameLayout id=com.acme.app:id/toast");
    expect(byName("Row Beta").coveredBy).toBeUndefined();
    expect(byName("com.acme.app:id/card").subtreeText).toBe("Row Beta");
  });

  it("marks no label drawn over a clickable background, and no row by its own switch", () => {
    const card = node(
      { class: "android.widget.FrameLayout", bounds: "[0,300][1080,500]" },
      // A sibling drawn before the label takes the taps the label passes down.
      node({
        "class": "android.view.View",
        "resource-id": "card_background",
        "clickable": "true",
        "bounds": "[0,300][1080,500]",
      }),
      node({ class: "android.widget.TextView", text: "Wi-Fi", bounds: "[40,320][1040,480]" })
    );
    const row = node(
      { class: "android.widget.LinearLayout", clickable: "true", bounds: "[0,600][1080,800]" },
      node({ class: "android.widget.TextView", text: "Bluetooth", bounds: "[40,620][600,780]" }),
      // At the row's center, inside the row: related, not a cover.
      node({
        "class": "android.widget.Switch",
        "resource-id": "toggle",
        "clickable": "true",
        "bounds": "[300,600][800,800]",
      })
    );
    const cut = covers(dump(appWindow(card, row)));
    expect(Object.keys(cut)).toEqual(
      expect.arrayContaining(["Wi-Fi", "card_background", "Bluetooth", "toggle"])
    );
    expect(Object.values(cut).every((c) => c === undefined)).toBe(true);
  });

  it("names the view of a dialog window above, or the window where it has none", () => {
    const dialog = node(
      {
        "class": "android.widget.FrameLayout",
        "bounds": "[100,500][700,1000]",
        "window-type": "1",
        "window-bounds": "[100,500][700,1000]",
        "window-region": "[100,500][700,1000]",
      },
      node({
        "class": "android.widget.TextView",
        "text": "OK",
        "content-desc": "Confirm",
        "clickable": "true",
        "bounds": "[100,700][700,1000]",
      })
    );
    const xml = dump(dialog, appWindow(...BASE_BUTTONS));
    expect(covers(xml)).toMatchObject({
      // Center (540,410): above the dialog.
      "Base 0": undefined,
      // Center (540,630): the dialog window, no view of it there.
      "Base 1": "a window of com.acme.app",
      // Center (540,850): the dialog's button.
      "Base 2": 'StaticText "Confirm"',
      "Confirm": undefined,
    });
    // Both covers are the dialog's window, which no scroll of the base moves.
    expect(windowCovered(xml)).toEqual(["Base 1", "Base 2"]);
    // The window first in the dump is on top; the other order covers nothing.
    const below = covers(dump(appWindow(...BASE_BUTTONS), dialog));
    expect(below["Base 2"]).toBeUndefined();
  });

  it("names a system window over an app leaf, also when its root is larger", () => {
    // A heads-up notification: the root is full screen, the window a band.
    const headsUp = node(
      {
        "class": "android.widget.FrameLayout",
        "package": "com.android.systemui",
        "bounds": "[0,0][1080,2400]",
        "window-type": "3",
        "window-focused": "false",
        "window-bounds": "[40,0][1040,600]",
        "window-region": "[40,0][1040,600]",
      },
      node({
        class: "android.widget.FrameLayout",
        package: "com.android.systemui",
        bounds: "[40,0][1040,600]",
      })
    );
    expect(covers(dump(headsUp, appWindow(...BASE_BUTTONS)))).toMatchObject({
      "Base 0": "a system window of com.android.systemui",
      "Base 1": undefined,
      "Base 2": undefined,
    });
    // A system window (a status or navigation bar) is a bar a scroll gets past.
    expect(windowCovered(dump(headsUp, appWindow(...BASE_BUTTONS)))).toEqual([]);
  });

  it("names the keyboard where the keys draw, also with no region or window bounds", () => {
    const ime = (area: Attrs) =>
      node(
        {
          "class": "android.widget.FrameLayout",
          "package": "com.google.android.inputmethod.latin",
          "bounds": "[0,63][1080,2400]",
          "window-type": "2",
          ...area,
        },
        ...["q", "w", "e"].map((k, i) =>
          node({
            "class": "android.widget.FrameLayout",
            "package": "com.google.android.inputmethod.latin",
            "content-desc": k,
            "clickable": "true",
            "bounds": `[${i * 360},1700][${(i + 1) * 360},2400]`,
          })
        )
      );
    const app = appWindow(
      button("Above", "[0,1400][1080,1600]"),
      // Under the keys: Android writes the view hidden from the user.
      button("Under", "[0,1800][1080,2000]", { "visible-to-user": "false" })
    );
    const areas: Attrs[] = [
      { "window-bounds": "[0,1700][1080,2400]", "window-region": "[0,1700][1080,2400]" },
      { "window-bounds": "[0,1700][1080,2400]" },
      {},
    ];
    for (const area of areas) {
      const cut = covers(dump(ime(area), app));
      expect(cut.Above).toBeUndefined();
      expect(cut.Under).toBe("the keyboard");
      expect(cut.q).toBeUndefined();
    }
  });

  it("names no keyboard on a popup the dump lists above the input method, which takes the tap", () => {
    const ime = node(
      {
        "class": "android.widget.FrameLayout",
        "package": "com.google.android.inputmethod.latin",
        "bounds": "[0,1700][1080,2400]",
        "window-type": "2",
        "window-bounds": "[0,1700][1080,2400]",
        "window-region": "[0,1700][1080,2400]",
      },
      ...["q", "w", "e"].map((k, i) =>
        node({
          "class": "android.widget.FrameLayout",
          "package": "com.google.android.inputmethod.latin",
          "content-desc": k,
          "clickable": "true",
          "bounds": `[${i * 360},1700][${(i + 1) * 360},2400]`,
        })
      )
    );
    // A non-focusable PopupWindow of the app (suggestions under a field).
    const popup = node(
      {
        "class": "android.widget.FrameLayout",
        "bounds": "[0,1750][540,2050]",
        "window-type": "1",
        "window-bounds": "[0,1750][540,2050]",
        "window-region": "[0,1750][540,2050]",
      },
      button("Pick", "[0,1800][540,2000]")
    );
    const app = appWindow(button("Under", "[540,1800][1080,2000]"));
    const cut = covers(dump(popup, ime, app));
    expect(cut.Pick).toBeUndefined();
    expect(cut.Under).toBe("the keyboard");
  });

  it("puts the sibling drawn last on top by drawing-order, against the dump's order", () => {
    const pair = (first: string, second: string) =>
      dump(
        appWindow(
          button("Front", "[0,300][1080,700]", { "drawing-order": first }),
          button("Back", "[0,300][1080,700]", { "drawing-order": second })
        )
      );
    // Drawn 2 then 1: "Front" is drawn last although it is first in the dump.
    expect(covers(pair("2", "1"))).toMatchObject({ Front: undefined, Back: 'Button "Front"' });
    // A mix: the order is not known, so neither covers the other.
    expect(covers(pair("0", "1"))).toMatchObject({ Front: undefined, Back: undefined });
  });

  it("takes the dump's order of virtual nodes as drawn only from Compose and web hosts", () => {
    // As the API 36 dumps list them: a real host view, then its virtual nodes,
    // each with drawing-order 0. "Top card" is drawn over "Low btn" and sits
    // higher, so Flutter lists it first (reading order); Compose lists in draw
    // order, so there the card listed first is drawn first. (Nodes of one web
    // view never cover each other: the web view does its own hit test.)
    const onHost = (hostClass: string) =>
      dump(
        appWindow(
          node(
            { "class": hostClass, "bounds": "[0,0][1080,2400]", "drawing-order": "1" },
            node(
              { "class": "android.view.View", "bounds": "[0,0][1080,2400]", "drawing-order": "0" },
              button("Top card", "[158,677][683,992]", { "drawing-order": "0" }),
              button("Low btn", "[53,808][893,1333]", { "drawing-order": "0" })
            )
          )
        )
      );
    expect(covers(onHost("android.widget.FrameLayout"))).toMatchObject({
      "Top card": undefined,
      "Low btn": undefined,
    });
    expect(covers(onHost("androidx.compose.ui.platform.ComposeView"))).toMatchObject({
      "Top card": 'Button "Low btn"',
      "Low btn": undefined,
    });
    // A real view inside a Compose host (an AndroidView) is a host of its own.
    const nested = dump(
      appWindow(
        node(
          {
            "class": "androidx.compose.ui.platform.ComposeView",
            "bounds": "[0,0][1080,2400]",
            "drawing-order": "1",
          },
          node(
            {
              "class": "android.widget.FrameLayout",
              "bounds": "[0,0][1080,2400]",
              "drawing-order": "1",
            },
            button("Top card", "[158,677][683,992]", { "drawing-order": "0" }),
            button("Low btn", "[53,808][893,1333]", { "drawing-order": "0" })
          )
        )
      )
    );
    expect(covers(nested)["Top card"]).toBeUndefined();
  });

  it("marks no sibling by another when the dump has no drawing-order (API 23)", () => {
    // The dump lists such children by position: the close button drawn over
    // the card's corner comes first, as if the card were drawn over it.
    const xml = withoutOrder(() =>
      dump(
        appWindow(
          node({
            "class": "android.widget.ImageButton",
            "content-desc": "Close",
            "clickable": "true",
            "bounds": "[0,560][120,680]",
          }),
          node({
            "class": "android.widget.FrameLayout",
            "resource-id": "card",
            "clickable": "true",
            "bounds": "[0,600][1080,1400]",
          })
        )
      )
    );
    expect(covers(xml)).toMatchObject({ Close: undefined, card: undefined });
  });

  it("finds the receiver drawn last also among many views (grid index)", () => {
    const rows = Array.from({ length: 300 }, (_, i) =>
      button(`Row ${i}`, `[0,${i * 8}][1080,${i * 8 + 8}]`)
    );
    const xml = dump(
      appWindow(
        node({ class: "android.widget.LinearLayout", bounds: "[0,0][1080,2400]" }, ...rows),
        node({
          "class": "android.widget.FrameLayout",
          "resource-id": "bar",
          "clickable": "true",
          "bounds": "[0,2000][1080,2400]",
        })
      )
    );
    const c = covers(xml);
    expect(c["Row 10"]).toBeUndefined();
    expect(c["Row 260"]).toBe("FrameLayout id=bar");
  });

  it("uses an application window's root bounds when it has no region (API 28 and 29)", () => {
    // `window-bounds` moved up and left by the surface insets; the root is true.
    const dialog = node(
      {
        "class": "android.widget.FrameLayout",
        "bounds": "[100,763][700,1163]",
        "window-type": "1",
        "window-bounds": "[16,679][616,1079]",
      },
      button("Float", "[142,805][658,1121]")
    );
    const app = node(
      {
        "class": "android.widget.FrameLayout",
        "bounds": "[0,0][1080,2400]",
        "window-type": "1",
        "window-bounds": "[0,0][1080,2400]",
      },
      button("Above", "[0,600][1080,740]"),
      button("Corner", "[620,1100][700,1160]")
    );
    expect(covers(dump(dialog, app))).toMatchObject({
      Above: undefined,
      Corner: "a window of com.acme.app",
    });
  });

  it("takes no cover from a clickable view the user does not see", () => {
    const drawer = button("Drawer item", "[0,0][1080,2400]", { "visible-to-user": "false" });
    expect(covers(dump(appWindow(...BASE_BUTTONS, drawer)))["Base 0"]).toBeUndefined();
  });

  it("takes no cover from a node of the same web view, and one from a native bar over it", () => {
    const web = node(
      {
        "class": "android.webkit.WebView",
        "bounds": "[0,0][1080,2400]",
        "drawing-order": "1",
      },
      node(
        { "class": "android.view.View", "bounds": "[0,0][1080,2400]", "drawing-order": "0" },
        node({
          "class": "android.view.View",
          "text": "Row",
          "clickable": "true",
          "drawing-order": "0",
          "bounds": "[0,400][1080,600]",
        }),
        node({
          "class": "android.view.View",
          "text": "Under bar",
          "clickable": "true",
          "drawing-order": "0",
          "bounds": "[0,2200][1080,2300]",
        }),
        node({
          "class": "android.view.View",
          "text": "Popover",
          "clickable": "true",
          "drawing-order": "0",
          "bounds": "[0,300][1080,700]",
        })
      )
    );
    const bar = node({
      "class": "android.widget.FrameLayout",
      "resource-id": "com.acme.app:id/bottom_bar",
      "clickable": "true",
      "bounds": "[0,2150][1080,2400]",
      "drawing-order": "2",
    });
    expect(covers(dump(appWindow(web, bar)))).toMatchObject({
      "Row": undefined,
      "Under bar": "FrameLayout id=com.acme.app:id/bottom_bar",
    });
  });

  it("marks nothing in a dump of a helper older than 0.5.0", () => {
    // No window-bounds, region or drawing-order. The heads-up root is full
    // screen, so with it as a touch area each app leaf would be covered.
    const headsUp = node(
      {
        "class": "android.widget.FrameLayout",
        "package": "com.android.systemui",
        "bounds": "[0,0][1080,2400]",
        "window-type": "3",
      },
      node({
        class: "android.widget.FrameLayout",
        package: "com.android.systemui",
        bounds: "[40,0][1040,600]",
      })
    );
    const ime = node(
      {
        "class": "android.widget.FrameLayout",
        "package": "com.google.android.inputmethod.latin",
        "bounds": "[0,63][1080,2400]",
        "window-type": "2",
      },
      node({
        "class": "android.widget.FrameLayout",
        "package": "com.google.android.inputmethod.latin",
        "content-desc": "q",
        "clickable": "true",
        "bounds": "[0,2000][1080,2400]",
      })
    );
    const app = node(
      { "class": "android.widget.FrameLayout", "bounds": "[0,0][1080,2400]", "window-type": "1" },
      ...BASE_BUTTONS
    );
    expect(Object.values(covers(dump(headsUp, ime, app))).filter(Boolean)).toEqual([]);
  });
});

describe("the hit data of an Android read", () => {
  const device = resolveDevice("emulator-5554");
  const registry = (calls: unknown[]) =>
    ({
      resolveService: async () => ({
        getHierarchy: async (opts: unknown) => {
          calls.push(opts);
          return {
            xml: dump(appWindow(...BASE_BUTTONS)),
            captureMode: "windows",
            truncated: false,
          };
        },
        getScreenSize: async () => ({ width: W, height: H, rotation: 0 }),
      }),
    }) as unknown as Registry;

  it("is asked for by the runner read", async () => {
    const calls: unknown[] = [];
    const data = await queryAndroidFullHierarchy(registry(calls), device);
    expect(calls).toEqual([expect.objectContaining({ hitData: true })]);
    expect(data.tree.children.length).toBe(3);
  });
});
